import { readFileSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { SeoReportFullRepository } from './seo-report-full.repository';
import { SeoReportFullService } from './seo-report-full.service';
import { FullReportSnapshot, SnapshotVersionRow } from './seo-report-full.types';

/**
 * Needs a throwaway local Postgres database whose name contains "test".
 * Approved snapshots cannot be deleted, so each test uses fresh customer ids.
 */
const DB_URL = (process.env.SEO_REPORT_GD4_TEST_DATABASE_URL ?? '').trim();
function isSafe(value: string): boolean {
  try {
    const url = new URL(value);
    return ['127.0.0.1', 'localhost'].includes(url.hostname)
      && url.port !== '' && !['5432', '5433'].includes(url.port)
      && /test/i.test(url.pathname);
  } catch {
    return false;
  }
}

const SQL = join(__dirname, '../../../../deploy/sql');
const OPEN = { restricted: false, allowedClientIds: [] as string[] };
const PERIOD = '2026-12';
const NOW = new Date('2027-01-01T08:00:00+07:00');
const TIMEOUT = 8000;

(isSafe(DB_URL) ? describe : describe.skip)('full report on Postgres with a two-connection pool', () => {
  jest.setTimeout(TIMEOUT);
  const previous = process.env.SEO_REPORT_FULL_ENABLED;
  let admin: Pool;
  let repo: SeoReportFullRepository;
  let service: SeoReportFullService;
  let nextId = 900_000_000 + Math.floor(Math.random() * 90_000_000);
  let beforeSnapshot: (() => Promise<void>) | null = null;

  async function customer(): Promise<string> {
    nextId += 1;
    await admin.query('INSERT INTO crm_customers (id, name) VALUES ($1, $2)', [nextId, 'Khách giả']);
    return String(nextId);
  }

  async function close(id: string): Promise<SnapshotVersionRow> {
    const result = await service.closeSnapshot(id, PERIOD, OPEN, 'seo@example.test', NOW);
    if (!('snapshot' in result)) throw new Error('snapshot not closed');
    return result.snapshot;
  }

  async function pending(id: string): Promise<SnapshotVersionRow> {
    const row = await close(id);
    return service.submit(id, PERIOD, row.version, OPEN, 'seo@example.test');
  }

  const approve = (row: SnapshotVersionRow) => service.approve(row.customerId, PERIOD, row.version, OPEN, 'ceo@example.test', 'ceo');
  const approveInRepo = (row: SnapshotVersionRow, patch: { customerId?: string; period?: string } = {}) => repo.approveVersion({
    id: row.id, customerId: row.customerId, period: PERIOD, actor: 'ceo@example.test', approvedAt: NOW.toISOString(), ...patch,
  });
  const statuses = async (id: string) => (await repo.listVersions(id, PERIOD)).reverse().map((row) => row.status);

  /** Holds callers until `count` of them have arrived, so they really race. */
  function barrier(count: number): () => Promise<void> {
    let arrived = 0;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    return async () => {
      arrived += 1;
      if (arrived >= count) open();
      await gate;
    };
  }

  async function withTrigger(table: string, event: string, body: string, run: () => Promise<void>) {
    await admin.query(`CREATE OR REPLACE FUNCTION gd4_test_hook() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END; $$`);
    await admin.query(`CREATE TRIGGER zz_gd4_test_hook BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION gd4_test_hook()`);
    try {
      await run();
    } finally {
      await admin.query(`DROP TRIGGER zz_gd4_test_hook ON ${table}`);
      await admin.query('DROP FUNCTION gd4_test_hook()');
    }
  }

  beforeAll(async () => {
    process.env.SEO_REPORT_FULL_ENABLED = '1';
    admin = new Pool({ connectionString: DB_URL, max: 2 });
    await admin.query(`CREATE TABLE IF NOT EXISTS crm_customers (id BIGINT PRIMARY KEY, name TEXT)`);
    for (const step of ['a', 'b', 'c', 'd', 'e']) await admin.query(readFileSync(join(SQL, `seo-report-gd4${step}.sql`), 'utf8'));
    repo = new SeoReportFullRepository({ databaseUrl: DB_URL } as AppConfigService);
    const none = {} as never;
    service = new SeoReportFullService(
      repo, { customerSites: async () => ({ name: 'Khách giả', sites: [] }) } as never,
      none, none, none, none, none, none, none, none, none, none, none, none,
    );
    const build = service.buildSnapshot.bind(service);
    service.buildSnapshot = async (...args): Promise<FullReportSnapshot> => {
      const data = await build(...args);
      if (beforeSnapshot) await beforeSnapshot();
      return data;
    };
  });

  afterEach(() => {
    beforeSnapshot = null;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.SEO_REPORT_FULL_ENABLED;
    else process.env.SEO_REPORT_FULL_ENABLED = previous;
    await admin?.end();
    await repo?.onModuleDestroy();
  });

  it('keeps the repository pool at two connections', async () => {
    await repo.tablesReady();
    expect((repo as unknown as { pool: Pool }).pool.options.max).toBe(2);
  });

  it('creates one draft when two schedule runs race on the same customer and period', async () => {
    const id = await customer();
    jest.spyOn(repo, 'listSeoCustomers').mockResolvedValue([id]);
    beforeSnapshot = barrier(2);
    const runs = await Promise.all([service.scheduleDrafts(NOW), service.scheduleDrafts(NOW)]);
    expect(runs.map((run) => run.created).sort()).toEqual([0, 1]);
    expect(runs.map((run) => run.skipped).sort()).toEqual([0, 1]);
    expect(await statuses(id)).toEqual(['draft']);
  });

  it('finishes concurrent closes for different customers', async () => {
    const ids = [await customer(), await customer(), await customer(), await customer()];
    beforeSnapshot = barrier(ids.length);
    const rows = await Promise.all(ids.map(close));
    expect(rows.map((row) => row.version)).toEqual([1, 1, 1, 1]);
    for (const row of rows) expect(await repo.listReconciliation(row.id)).toHaveLength(16);
  });

  it('finishes concurrent closes for the same customer', async () => {
    const id = await customer();
    beforeSnapshot = barrier(3);
    const rows = await Promise.all([close(id), close(id), close(id)]);
    expect(rows.map((row) => row.version).sort()).toEqual([1, 2, 3]);
  });

  it('turns a real unique violation into 409 on close and skipped on schedule', async () => {
    const id = await customer();
    await withTrigger('seo_report_period_snapshots', 'INSERT', `RAISE unique_violation;`, async () => {
      await expect(close(id)).rejects.toMatchObject({ status: 409, response: { error: 'report_version_conflict' } });
      jest.spyOn(repo, 'listSeoCustomers').mockResolvedValue([id]);
      await expect(service.scheduleDrafts(NOW)).resolves.toMatchObject({ created: 0, skipped: 1 });
    });
    expect(await statuses(id)).toEqual([]);
  });

  it('rolls back the snapshot when a reconciliation row fails to insert', async () => {
    const id = await customer();
    await withTrigger('seo_report_reconciliation_results', 'INSERT', `IF NEW.rule_code = 'CL9' THEN RAISE EXCEPTION 'hook failed'; END IF; RETURN NEW;`, async () => {
      await expect(close(id)).rejects.toThrow('hook failed');
    });
    expect(await statuses(id)).toEqual([]);
    expect((await close(id)).version).toBe(1);
  });

  it('supersedes the old approved version when the new one is approved', async () => {
    const id = await customer();
    await approve(await pending(id));
    await expect(approve(await pending(id))).resolves.toMatchObject({ version: 2, status: 'approved' });
    expect(await statuses(id)).toEqual(['superseded', 'approved']);
  });

  it('keeps the approved version when the target was rejected meanwhile', async () => {
    const id = await customer();
    await approve(await pending(id));
    const target = await pending(id);
    beforeSnapshot = async () => {
      beforeSnapshot = null;
      await service.reject(id, PERIOD, target.version, OPEN, 'mkl@example.test', 'mkl', 'sai số');
    };
    await expect(approve(target)).rejects.toMatchObject({ status: 409, response: { error: 'invalid_report_status' } });
    expect(await statuses(id)).toEqual(['approved', 'rejected']);
  });

  it('approves only once when the same version is approved twice at the same time', async () => {
    const id = await customer();
    await approve(await pending(id));
    const target = await pending(id);
    beforeSnapshot = barrier(2);
    const results = await Promise.allSettled([approve(target), approve(target)]);
    expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((row) => row.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(await statuses(id)).toEqual(['superseded', 'approved']);
  });

  it('refuses a target from another customer or period', async () => {
    const id = await customer();
    await approve(await pending(id));
    const other = await pending(await customer());
    await expect(approveInRepo(other, { customerId: id })).rejects.toMatchObject({ status: 409 });
    await expect(approveInRepo(other, { period: '2026-11' })).rejects.toMatchObject({ status: 409 });
    expect(await statuses(id)).toEqual(['approved']);
    expect(await statuses(other.customerId)).toEqual(['pending_approval']);
  });

  it('rolls back the supersede when approving the new version updates no row', async () => {
    const id = await customer();
    await approve(await pending(id));
    const target = await pending(id);
    await withTrigger('seo_report_period_snapshots', 'UPDATE', `IF NEW.status = 'approved' THEN RETURN NULL; END IF; RETURN NEW;`, async () => {
      await expect(approve(target)).rejects.toMatchObject({ status: 409 });
    });
    expect(await statuses(id)).toEqual(['approved', 'pending_approval']);
  });

  it('rechecks reconciliation inside the approval transaction', async () => {
    const id = await customer();
    await approve(await pending(id));
    const target = await pending(id);
    await admin.query(`UPDATE seo_report_reconciliation_results SET passed = FALSE WHERE snapshot_id = $1 AND rule_code = 'CL8'`, [target.id]);
    await expect(approveInRepo(target)).rejects.toMatchObject({ status: 409, response: { error: 'reconciliation_blocked' } });
    await admin.query(`DELETE FROM seo_report_reconciliation_results WHERE snapshot_id = $1 AND rule_code = 'CL8'`, [target.id]);
    await expect(approveInRepo(target)).rejects.toMatchObject({ status: 409, response: { error: 'reconciliation_incomplete' } });
    expect(await statuses(id)).toEqual(['approved', 'pending_approval']);
  });
});
