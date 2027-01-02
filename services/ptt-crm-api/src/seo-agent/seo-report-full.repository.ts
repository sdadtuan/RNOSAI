import { ConflictException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { FullReportSnapshot, SnapshotVersionRow } from './seo-report-full.types';

const TABLES = [
  'seo_report_periods',
  'seo_report_period_snapshots',
  'seo_report_reconciliation_results',
  'seo_content_acceptance_checks',
] as const;

@Injectable()
export class SeoReportFullRepository implements OnModuleDestroy {
  private pool: Pool | null = null;
  /** Set only on the scoped instance handed to a `withPeriodLock` callback. */
  private txClient: PoolClient | null = null;

  constructor(private readonly config: AppConfigService) {}

  private connectionPool(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 });
    return this.pool;
  }

  private db(): Pool | PoolClient {
    return this.txClient ?? this.connectionPool();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool) await this.pool.end();
    this.pool = null;
  }

  async tablesReady(): Promise<boolean> {
    for (const table of TABLES) {
      const result = await this.db().query(`SELECT to_regclass($1) AS name`, [`public.${table}`]);
      if (!result.rows[0]?.name) return false;
    }
    return true;
  }

  async tableReady(table: string): Promise<boolean> {
    const result = await this.db().query(`SELECT to_regclass($1) AS name`, [`public.${table}`]);
    return Boolean(result.rows[0]?.name);
  }

  async ensurePeriod(input: {
    customerId: string;
    period: string;
    periodStart: string;
    periodEnd: string;
  }): Promise<void> {
    await this.db().query(
      `INSERT INTO seo_report_periods (customer_id, period, period_kind, period_start, period_end, timezone, status)
       VALUES ($1::bigint, $2, 'month', $3::date, $4::date, 'Asia/Saigon', 'open')
       ON CONFLICT (customer_id, period) DO NOTHING`,
      [input.customerId, input.period, input.periodStart, input.periodEnd],
    );
  }

  async nextVersion(customerId: string, period: string): Promise<number> {
    const result = await this.db().query(
      `SELECT COALESCE(MAX(version), 0) + 1 AS version
         FROM seo_report_period_snapshots
        WHERE customer_id = $1::bigint AND period = $2`,
      [customerId, period],
    );
    return Number(result.rows[0]?.version ?? 1);
  }

  async insertSnapshot(input: {
    customerId: string;
    period: string;
    version: number;
    data: FullReportSnapshot;
    dataHash: string;
    createdBy: string;
  }): Promise<SnapshotVersionRow> {
    const result = await this.db().query(
      `INSERT INTO seo_report_period_snapshots
         (customer_id, period, version, schema_version, data_json, data_hash, status, created_by)
       VALUES ($1::bigint, $2, $3, $4, $5::jsonb, $6, 'draft', $7)
       RETURNING *`,
      [input.customerId, input.period, input.version, input.data.schemaVersion, JSON.stringify(input.data), input.dataHash, input.createdBy],
    );
    return mapSnapshot(result.rows[0]);
  }

  async listVersions(customerId: string, period: string): Promise<SnapshotVersionRow[]> {
    const result = await this.db().query(
      `SELECT * FROM seo_report_period_snapshots
        WHERE customer_id = $1::bigint AND period = $2
        ORDER BY version DESC`,
      [customerId, period],
    );
    return result.rows.map(mapSnapshot);
  }

  async getVersion(customerId: string, period: string, version: number): Promise<SnapshotVersionRow | null> {
    const result = await this.db().query(
      `SELECT * FROM seo_report_period_snapshots
        WHERE customer_id = $1::bigint AND period = $2 AND version = $3`,
      [customerId, period, version],
    );
    return result.rows[0] ? mapSnapshot(result.rows[0]) : null;
  }

  async latest(customerId: string, period: string): Promise<SnapshotVersionRow | null> {
    const rows = await this.listVersions(customerId, period);
    return rows[0] ?? null;
  }

  async currentApproved(customerId: string, period: string): Promise<SnapshotVersionRow | null> {
    const result = await this.db().query(
      `SELECT * FROM seo_report_period_snapshots
        WHERE customer_id = $1::bigint AND period = $2 AND status = 'approved'
        ORDER BY version DESC LIMIT 1`,
      [customerId, period],
    );
    return result.rows[0] ? mapSnapshot(result.rows[0]) : null;
  }

  async hasAnyVersion(customerId: string, period: string): Promise<boolean> {
    const result = await this.db().query(
      `SELECT 1 FROM seo_report_period_snapshots WHERE customer_id = $1::bigint AND period = $2 LIMIT 1`,
      [customerId, period],
    );
    return result.rows.length > 0;
  }

  async updateStatus(id: string, patch: Record<string, unknown>, expectedStatus: string): Promise<SnapshotVersionRow | null> {
    const allowed = [
      'status', 'submitted_by', 'submitted_at', 'approved_by', 'approved_at',
      'rejected_by', 'rejected_at', 'reject_reason', 'withdrawn_by', 'withdrawn_at', 'withdraw_reason',
    ];
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const key of allowed) {
      if (!(key in patch)) continue;
      values.push(patch[key]);
      sets.push(`${key} = $${values.length}`);
    }
    values.push(id);
    values.push(expectedStatus);
    const result = await this.db().query(
      `UPDATE seo_report_period_snapshots SET ${sets.join(', ')}
        WHERE id = $${values.length - 1}::uuid AND status = $${values.length}
        RETURNING *`,
      values,
    );
    return result.rows[0] ? mapSnapshot(result.rows[0]) : null;
  }

  /**
   * Runs `fn` in one transaction that holds the (customer, period) lock.
   * The callback must use only the scoped repository it receives: the pool has two
   * connections, so asking it for another one while holding this one can deadlock.
   */
  async withPeriodLock<T>(customerId: string, period: string, fn: (tx: SeoReportFullRepository) => Promise<T>): Promise<T> {
    return this.withTransaction(async (client) => {
      await lockPeriod(client, customerId, period);
      const scoped = new SeoReportFullRepository(this.config);
      scoped.txClient = client;
      try {
        return await fn(scoped);
      } finally {
        scoped.txClient = null;
      }
    });
  }

  async closeWithReconciliation(input: {
    customerId: string;
    period: string;
    data: FullReportSnapshot;
    dataHash: string;
    createdBy: string;
    checks: Array<{ ruleCode: string; level: 'block' | 'warn'; passed: boolean; message: string; details: unknown }>;
  }): Promise<SnapshotVersionRow> {
    return this.withTransaction(async (client) => {
      const versionResult = await client.query(
        `SELECT COALESCE(MAX(version), 0) + 1 AS version
           FROM seo_report_period_snapshots
          WHERE customer_id = $1::bigint AND period = $2`,
        [input.customerId, input.period],
      );
      const version = Number(versionResult.rows[0]?.version ?? 1);
      const inserted = await client.query(
        `INSERT INTO seo_report_period_snapshots
           (customer_id, period, version, schema_version, data_json, data_hash, status, created_by)
         VALUES ($1::bigint, $2, $3, $4, $5::jsonb, $6, 'draft', $7)
         RETURNING *`,
        [input.customerId, input.period, version, input.data.schemaVersion, JSON.stringify(input.data), input.dataHash, input.createdBy],
      );
      const saved = mapSnapshot(inserted.rows[0]);
      for (const row of input.checks) {
        await client.query(
          `INSERT INTO seo_report_reconciliation_results
             (snapshot_id, rule_code, level, passed, message, details_json)
           VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb)`,
          [saved.id, row.ruleCode, row.level, row.passed, row.message, JSON.stringify(row.details ?? {})],
        );
      }
      return saved;
    });
  }

  async approveVersion(input: {
    id: string;
    customerId: string;
    period: string;
    actor: string;
    approvedAt: string;
  }): Promise<SnapshotVersionRow | null> {
    return this.withTransaction(async (client) => {
      const conflict = () => new ConflictException({ error: 'invalid_report_status', expected: 'pending_approval' });
      await lockPeriod(client, input.customerId, input.period);
      const locked = await client.query(
        `SELECT id::text, status FROM seo_report_period_snapshots
          WHERE customer_id = $1::bigint AND period = $2
          ORDER BY version
          FOR UPDATE`,
        [input.customerId, input.period],
      );
      const target = locked.rows.find((row) => row.id === input.id);
      if (!target || target.status !== 'pending_approval') throw conflict();
      const checks = await client.query(
        `SELECT level, passed FROM seo_report_reconciliation_results
          WHERE snapshot_id = $1::uuid
          FOR SHARE`,
        [input.id],
      );
      if (checks.rows.length !== 16) throw new ConflictException({ error: 'reconciliation_incomplete' });
      if (checks.rows.some((row) => row.level === 'block' && row.passed !== true)) {
        throw new ConflictException({ error: 'reconciliation_blocked' });
      }
      const current = locked.rows.find((row) => row.status === 'approved');
      if (current) {
        await client.query(
          `UPDATE seo_report_period_snapshots
              SET status = 'superseded', withdrawn_by = $2, withdrawn_at = $3, withdraw_reason = 'có bản duyệt mới'
            WHERE id = $1::uuid AND status = 'approved'`,
          [current.id, input.actor, input.approvedAt],
        );
      }
      const approved = await client.query(
        `UPDATE seo_report_period_snapshots
            SET status = 'approved', approved_by = $2, approved_at = $3
          WHERE id = $1::uuid AND customer_id = $4::bigint AND period = $5 AND status = 'pending_approval'
          RETURNING *`,
        [input.id, input.actor, input.approvedAt, input.customerId, input.period],
      );
      // Throwing rolls back the supersede above.
      if (!approved.rows[0]) throw conflict();
      return mapSnapshot(approved.rows[0]);
    });
  }

  async replaceReconciliation(snapshotId: string, rows: Array<{
    ruleCode: string;
    level: 'block' | 'warn';
    passed: boolean;
    message: string;
    details: unknown;
  }>): Promise<void> {
    await this.withTransaction(async (client) => {
      await client.query(`DELETE FROM seo_report_reconciliation_results WHERE snapshot_id = $1::uuid`, [snapshotId]);
      for (const row of rows) {
        await client.query(
          `INSERT INTO seo_report_reconciliation_results
             (snapshot_id, rule_code, level, passed, message, details_json)
           VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb)`,
          [snapshotId, row.ruleCode, row.level, row.passed, row.message, JSON.stringify(row.details ?? {})],
        );
      }
    });
  }

  async listReconciliation(snapshotId: string) {
    const result = await this.db().query(
      `SELECT rule_code, level, passed, message, details_json, checked_at::text
         FROM seo_report_reconciliation_results
        WHERE snapshot_id = $1::uuid
        ORDER BY rule_code`,
      [snapshotId],
    );
    return result.rows.map((row) => ({
      ruleCode: String(row.rule_code),
      level: String(row.level) as 'block' | 'warn',
      passed: row.passed === true,
      message: String(row.message),
      details: row.details_json,
      checkedAt: String(row.checked_at),
    }));
  }

  async listAcceptance(customerId: string, period: string, approvedOnly: boolean) {
    if (!(await this.tableReady('seo_content_acceptance_checks'))) return [];
    const result = await this.db().query(
      `SELECT id::text, url, check_item, passed, note, checked_by, checked_at::text, approval_status, approved_by, approved_at::text
         FROM seo_content_acceptance_checks
        WHERE customer_id = $1::bigint AND period = $2
          AND ($3::boolean IS FALSE OR approval_status = 'approved')
        ORDER BY url, check_item`,
      [customerId, period, approvedOnly],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      url: String(row.url),
      checkItem: String(row.check_item),
      passed: row.passed === true,
      note: String(row.note ?? ''),
      checkedBy: String(row.checked_by),
      checkedAt: String(row.checked_at),
      approvalStatus: String(row.approval_status),
      approvedBy: row.approved_by == null ? null : String(row.approved_by),
      approvedAt: row.approved_at == null ? null : String(row.approved_at),
    }));
  }

  async upsertAcceptance(input: {
    customerId: string;
    period: string;
    url: string;
    checkItem: string;
    passed: boolean;
    note: string;
    checkedBy: string;
  }) {
    const result = await this.db().query(
      `INSERT INTO seo_content_acceptance_checks
         (customer_id, period, url, check_item, passed, note, checked_by, checked_at, approval_status)
       VALUES ($1::bigint, $2, $3, $4, $5, $6, $7, NOW(), 'pending')
       ON CONFLICT (customer_id, period, url, check_item) DO UPDATE
         SET passed = EXCLUDED.passed,
             note = EXCLUDED.note,
             checked_by = EXCLUDED.checked_by,
             checked_at = NOW(),
             approval_status = 'pending',
             approved_by = NULL,
             approved_at = NULL
       RETURNING id::text`,
      [input.customerId, input.period, input.url, input.checkItem, input.passed, input.note, input.checkedBy],
    );
    return String(result.rows[0].id);
  }

  async listAcceptanceById(id: string): Promise<{ customerId: string; approvalStatus: string } | null> {
    if (!(await this.tableReady('seo_content_acceptance_checks'))) return null;
    const result = await this.db().query(
      `SELECT customer_id::text, approval_status FROM seo_content_acceptance_checks WHERE id = $1::uuid`,
      [id],
    );
    if (!result.rows[0]) return null;
    return { customerId: String(result.rows[0].customer_id), approvalStatus: String(result.rows[0].approval_status) };
  }

  async decideAcceptance(id: string, status: 'approved' | 'rejected', actor: string) {
    await this.db().query(
      `UPDATE seo_content_acceptance_checks
          SET approval_status = $2, approved_by = $3, approved_at = NOW()
        WHERE id = $1::uuid`,
      [id, status, actor],
    );
  }

  async listSeoCustomers(): Promise<string[]> {
    const result = await this.db().query(
      `SELECT DISTINCT customer_id::text AS id
         FROM seo_agent_sites
        WHERE active IS TRUE AND customer_id IS NOT NULL
        ORDER BY 1`,
    );
    return result.rows.map((row) => String(row.id));
  }

  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (this.txClient) return fn(this.txClient);
    const client = await this.connectionPool().connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
      throw err;
    } finally {
      client.release(broken);
    }
  }
}

/** Released by Postgres when the transaction ends. */
async function lockPeriod(client: PoolClient, customerId: string, period: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [customerId, period]);
}

function mapSnapshot(row: Record<string, unknown>): SnapshotVersionRow {
  return {
    id: String(row.id),
    customerId: String(row.customer_id),
    period: String(row.period),
    version: Number(row.version),
    schemaVersion: Number(row.schema_version),
    data: row.data_json as FullReportSnapshot,
    dataHash: String(row.data_hash),
    status: String(row.status) as SnapshotVersionRow['status'],
    createdBy: String(row.created_by),
    createdAt: new Date(row.created_at as string).toISOString(),
    submittedBy: row.submitted_by == null ? null : String(row.submitted_by),
    submittedAt: row.submitted_at == null ? null : new Date(row.submitted_at as string).toISOString(),
    approvedBy: row.approved_by == null ? null : String(row.approved_by),
    approvedAt: row.approved_at == null ? null : new Date(row.approved_at as string).toISOString(),
    rejectedBy: row.rejected_by == null ? null : String(row.rejected_by),
    rejectedAt: row.rejected_at == null ? null : new Date(row.rejected_at as string).toISOString(),
    rejectReason: row.reject_reason == null ? null : String(row.reject_reason),
    withdrawnBy: row.withdrawn_by == null ? null : String(row.withdrawn_by),
    withdrawnAt: row.withdrawn_at == null ? null : new Date(row.withdrawn_at as string).toISOString(),
    withdrawReason: row.withdraw_reason == null ? null : String(row.withdraw_reason),
  };
}
