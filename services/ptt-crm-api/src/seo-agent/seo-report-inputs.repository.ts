import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';

export interface ManualInputRow {
  id: string;
  customer_id: string;
  period: string;
  input_type: string;
  value_json: unknown;
  file_name: string | null;
  note: string;
  entered_by: string;
  entered_at: string;
  updated_by: string;
  updated_at: string;
  approval_status: string;
  approved_by: string | null;
  approved_at: string | null;
}

export interface SourceStatusRow {
  customer_id: string;
  period: string;
  source: string;
  status: string;
  reason: string;
  updated_at: string;
}

@Injectable()
export class SeoReportInputsRepository implements OnModuleDestroy {
  private pool: Pool | null = null;
  private owned = false;

  constructor(private readonly config: AppConfigService) {}

  useQueryExecutor(executor: { query: Pool['query'] }): void {
    this.pool = executor as Pool;
    this.owned = false;
  }

  private get db(): Pool {
    if (!this.pool) {
      this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 });
      this.owned = true;
    }
    return this.pool;
  }

  onModuleDestroy(): void {
    if (this.owned) void this.pool?.end();
    this.pool = null;
    this.owned = false;
  }

  async listManualInputs(filter: { customerId?: string; period?: string; inputType?: string }): Promise<ManualInputRow[]> {
    const values: unknown[] = [];
    const where: string[] = [];
    if (filter.customerId) {
      values.push(filter.customerId);
      where.push(`customer_id = $${values.length}::bigint`);
    }
    if (filter.period) {
      values.push(filter.period);
      where.push(`period = $${values.length}`);
    }
    if (filter.inputType) {
      values.push(filter.inputType);
      where.push(`input_type = $${values.length}`);
    }
    const sql = `SELECT id::text, customer_id::text, period, input_type, value_json, file_name, note,
                        entered_by, entered_at, updated_by, updated_at, approval_status, approved_by, approved_at
                   FROM seo_report_manual_inputs
                  ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                  ORDER BY period DESC, entered_at DESC`;
    const result = await this.db.query(sql, values);
    return result.rows.map((row) => this.mapManual(row));
  }

  async getManualInput(id: string): Promise<ManualInputRow | null> {
    const result = await this.db.query(
      `SELECT id::text, customer_id::text, period, input_type, value_json, file_name, note,
              entered_by, entered_at, updated_by, updated_at, approval_status, approved_by, approved_at
         FROM seo_report_manual_inputs WHERE id = $1::uuid`,
      [id],
    );
    return result.rows[0] ? this.mapManual(result.rows[0]) : null;
  }

  async insertManualInput(input: {
    customerId: string;
    period: string;
    inputType: string;
    valueJson: unknown;
    fileName: string | null;
    note: string;
    actor: string;
  }): Promise<ManualInputRow> {
    const result = await this.db.query(
      `INSERT INTO seo_report_manual_inputs
         (customer_id, period, input_type, value_json, file_name, note, entered_by, updated_by)
       VALUES ($1::bigint, $2, $3, $4::jsonb, $5, $6, $7, $7)
       RETURNING id::text, customer_id::text, period, input_type, value_json, file_name, note,
                 entered_by, entered_at, updated_by, updated_at, approval_status, approved_by, approved_at`,
      [input.customerId, input.period, input.inputType, JSON.stringify(input.valueJson ?? {}), input.fileName, input.note, input.actor],
    );
    return this.mapManual(result.rows[0]);
  }

  async updateManualInput(id: string, input: { valueJson: unknown; fileName: string | null; note: string; actor: string }): Promise<ManualInputRow | null> {
    const result = await this.db.query(
      `UPDATE seo_report_manual_inputs
          SET value_json = $2::jsonb,
              file_name = $3,
              note = $4,
              updated_by = $5,
              updated_at = NOW(),
              approval_status = 'pending',
              approved_by = NULL,
              approved_at = NULL
        WHERE id = $1::uuid
        RETURNING id::text, customer_id::text, period, input_type, value_json, file_name, note,
                  entered_by, entered_at, updated_by, updated_at, approval_status, approved_by, approved_at`,
      [id, JSON.stringify(input.valueJson ?? {}), input.fileName, input.note, input.actor],
    );
    return result.rows[0] ? this.mapManual(result.rows[0]) : null;
  }

  async decideManualInput(id: string, status: 'approved' | 'rejected', actor: string): Promise<ManualInputRow | null> {
    const result = await this.db.query(
      `UPDATE seo_report_manual_inputs
          SET approval_status = $2,
              approved_by = $3,
              approved_at = NOW(),
              updated_by = $3,
              updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING id::text, customer_id::text, period, input_type, value_json, file_name, note,
                  entered_by, entered_at, updated_by, updated_at, approval_status, approved_by, approved_at`,
      [id, status, actor],
    );
    return result.rows[0] ? this.mapManual(result.rows[0]) : null;
  }

  async listSourceStatus(customerId: string, period: string): Promise<SourceStatusRow[]> {
    const result = await this.db.query(
      `SELECT customer_id::text, period, source, status, reason, updated_at
         FROM seo_report_source_status
        WHERE customer_id = $1::bigint AND period = $2
        ORDER BY source`,
      [customerId, period],
    );
    return result.rows.map((row) => ({
      customer_id: String(row.customer_id),
      period: String(row.period),
      source: String(row.source),
      status: String(row.status),
      reason: String(row.reason ?? ''),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    }));
  }

  async upsertSourceStatus(input: { customerId: string; period: string; source: string; status: string; reason: string }): Promise<SourceStatusRow> {
    const result = await this.db.query(
      `INSERT INTO seo_report_source_status (customer_id, period, source, status, reason, updated_at)
       VALUES ($1::bigint, $2, $3, $4, $5, NOW())
       ON CONFLICT (customer_id, period, source) DO UPDATE
         SET status = EXCLUDED.status, reason = EXCLUDED.reason, updated_at = NOW()
       RETURNING customer_id::text, period, source, status, reason, updated_at`,
      [input.customerId, input.period, input.source, input.status, input.reason],
    );
    const row = result.rows[0];
    return {
      customer_id: String(row.customer_id),
      period: String(row.period),
      source: String(row.source),
      status: String(row.status),
      reason: String(row.reason ?? ''),
      updated_at: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapManual(row: Record<string, unknown>): ManualInputRow {
    return {
      id: String(row.id),
      customer_id: String(row.customer_id),
      period: String(row.period),
      input_type: String(row.input_type),
      value_json: row.value_json ?? {},
      file_name: row.file_name == null ? null : String(row.file_name),
      note: String(row.note ?? ''),
      entered_by: String(row.entered_by),
      entered_at: new Date(String(row.entered_at)).toISOString(),
      updated_by: String(row.updated_by),
      updated_at: new Date(String(row.updated_at)).toISOString(),
      approval_status: String(row.approval_status),
      approved_by: row.approved_by == null ? null : String(row.approved_by),
      approved_at: row.approved_at == null ? null : new Date(String(row.approved_at)).toISOString(),
    };
  }
}
