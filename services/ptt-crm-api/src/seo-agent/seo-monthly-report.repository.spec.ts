import { SeoMonthlyReportRepository, SqlExecutor, narrativeRef, parseNarrativeVersion } from './seo-monthly-report.repository';
import { simulatedSections } from './seo-monthly-report.fixtures';

interface Row { id: string; customer_id: string; status: string; external_ref: string; client_id: string | null; payload_json: Record<string, unknown>; created_at: string; proposal_type: string }

/** A tiny stand-in for the two tables the narrative code writes, including the unique external_ref index. */
function fakeDb() {
  const items: Row[] = [];
  const events: Array<{ itemId: string; action: string; actor: string | null }> = [];
  const log: string[] = [];
  let seq = 0;
  const exec: SqlExecutor = {
    async query(text: string, values: unknown[] = []) {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') { log.push(sql); return { rows: [] }; }
      if (sql.includes('pg_advisory_xact_lock')) { log.push(`lock:${values[0]}`); return { rows: [] }; }
      if (sql.startsWith('SELECT id::text, status, external_ref')) {
        const like = String(values[1]).replace('%', '');
        return { rows: items.filter((r) => r.customer_id === values[0] && r.external_ref.startsWith(like)).map((r) => ({ ...r })).reverse() };
      }
      if (sql.startsWith('INSERT INTO seo_agent_items')) {
        const ref = String(values[7]);
        if (items.some((r) => r.external_ref === ref)) throw Object.assign(new Error('duplicate'), { code: '23505' });
        const row: Row = {
          id: `item-${++seq}`, customer_id: String(values[0]), client_id: (values[1] as string | null), status: 'pending', external_ref: ref,
          payload_json: JSON.parse(String(values[4])), created_at: new Date(2026, 11, 1, 0, 0, seq).toISOString(), proposal_type: 'report_narrative',
        };
        items.push(row);
        return { rows: [{ id: row.id }] };
      }
      if (sql.startsWith('INSERT INTO seo_agent_item_events')) {
        events.push({ itemId: String(values[0]), action: sql.includes("'edited'") ? 'edited' : 'created', actor: (values[1] as string | null) });
        return { rows: [] };
      }
      if (sql.startsWith('UPDATE seo_agent_items')) {
        const row = items.find((r) => r.id === values[0]);
        if (!row || row.status !== 'pending') return { rows: [] };
        row.payload_json = { ...row.payload_json, sections: JSON.parse(String(values[1])), snapshot_hash: values[5] };
        return { rows: [{ id: row.id }] };
      }
      throw new Error(`unexpected sql: ${sql.slice(0, 80)}`);
    },
  };
  return { exec, items, events, log };
}

function repo(db: ReturnType<typeof fakeDb>): SeoMonthlyReportRepository {
  const r = new SeoMonthlyReportRepository({ databaseUrl: 'postgres://unused' } as never);
  r.useQueryExecutor(db.exec);
  return r;
}

const draft = (over: Record<string, unknown> = {}) => ({
  customerId: '5', clientId: 'c1', month: '2026-11', title: 't', summary: 's', payload: { snapshot_hash: 'h1' }, evidence: {},
  expiresAt: new Date(Date.now() + 1000), actor: 'staff@ptt.vn', ...over,
});

describe('narrative external_ref', () => {
  it('has the form report_narrative:<customer>:<YYYY-MM>:v<n>', () => {
    expect(narrativeRef('5', '2026-11', 3)).toBe('report_narrative:5:2026-11:v3');
    expect(parseNarrativeVersion('report_narrative:5:2026-11:v12')).toBe(12);
    expect(parseNarrativeVersion('other')).toBeNull();
  });
});

describe('one pending draft per customer per month', () => {
  it('creates v1, then returns the same pending draft without inserting again', async () => {
    const db = fakeDb();
    const r = repo(db);
    const first = await r.insertDraft(draft());
    expect(first).toEqual({ created: true, id: 'item-1', version: 1 });
    expect(db.items[0].external_ref).toBe('report_narrative:5:2026-11:v1');
    const second = await r.insertDraft(draft());
    expect(second).toEqual({ created: false, id: 'item-1', version: 1 });
    expect(db.items).toHaveLength(1);
    expect(db.log).toContain('lock:report_narrative|5|2026-11');
    expect(db.log.filter((l) => l === 'COMMIT')).toHaveLength(2);
  });

  it('bumps the version once the previous draft is decided, and keeps months and customers apart', async () => {
    const db = fakeDb();
    const r = repo(db);
    await r.insertDraft(draft());
    db.items[0].status = 'rejected';
    expect(await r.insertDraft(draft())).toEqual({ created: true, id: 'item-2', version: 2 });
    db.items[1].status = 'approved';
    expect(await r.insertDraft(draft())).toMatchObject({ created: true, version: 3 });
    expect(await r.insertDraft(draft({ month: '2026-10' }))).toMatchObject({ created: true, version: 1 });
    expect(await r.insertDraft(draft({ customerId: '6' }))).toMatchObject({ created: true, version: 1 });
    expect(db.items.map((i) => i.external_ref)).toEqual([
      'report_narrative:5:2026-11:v1', 'report_narrative:5:2026-11:v2', 'report_narrative:5:2026-11:v3',
      'report_narrative:5:2026-10:v1', 'report_narrative:6:2026-11:v1',
    ]);
    expect(db.items.filter((i) => i.customer_id === '5' && i.external_ref.includes('2026-11') && i.status === 'pending')).toHaveLength(1);
  });

  it('rolls back when the insert fails', async () => {
    const db = fakeDb();
    const failing: SqlExecutor = { query: async (text, values) => { if (text.includes('INSERT INTO seo_agent_items')) throw new Error('boom'); return db.exec.query(text, values); } };
    const r = new SeoMonthlyReportRepository({ databaseUrl: 'x' } as never);
    r.useQueryExecutor(failing);
    await expect(r.insertDraft(draft())).rejects.toThrow('boom');
    expect(db.log).toContain('ROLLBACK');
    expect(db.items).toHaveLength(0);
  });
});

describe('editing a draft', () => {
  it('works only while the item is pending', async () => {
    const db = fakeDb();
    const r = repo(db);
    await r.insertDraft(draft());
    const input = { sections: simulatedSections(), unverifiedNumbers: [], snapshotHash: 'h2', summary: 's', actor: 'staff@ptt.vn', actorUserId: 'u1' };
    expect(await r.updateDraft('item-1', input)).toBe(true);
    expect(db.items[0].payload_json.snapshot_hash).toBe('h2');
    expect(db.events.some((e) => e.action === 'edited')).toBe(true);
    db.items[0].status = 'approved';
    expect(await r.updateDraft('item-1', input)).toBe(false);
    db.items[0].status = 'rejected';
    expect(await r.updateDraft('item-1', input)).toBe(false);
    expect(await r.updateDraft('missing', input)).toBe(false);
  });
});
