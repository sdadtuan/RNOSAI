import { ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { AppConfigService } from '../../config/app-config.service';
import { canViewCatalogLibraryPricing } from './catalog-library-access';
import {
  applyPricingLibraryImport,
  ensureLibrarySchema,
  sha256Buffer,
  type LibraryImportOptions,
} from './catalog-library-import';
import { resolveTaskPricing } from './catalog-library-formula';
import { stripCatalogLibraryList, stripCatalogLibraryMoney } from './catalog-library-serialize';
import { parsePricingLibraryWorkbook } from './catalog-library-xlsx';

export type LibraryItemPatch = {
  est_hours?: number;
  quote_role_id?: string;
  override_hourly_rate?: number | null;
  override_labor_cost?: number | null;
  override_management_fee?: number | null;
  override_sell_price?: number | null;
  override_margin_pct?: number | null;
  override_management_fee_pct?: number | null;
};

export type LibraryRolePatch = {
  applied_hourly?: number | null;
  reference_hourly?: number | null;
  productive_hours?: number | null;
};

export type LibraryConfigPatch = {
  management_fee_pct?: number;
  target_margin_pct?: number;
  default_productive_hours?: number;
};

@Injectable()
export class P13CatalogLibraryService {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  private db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  async listItems(query: { q?: string; group?: string }, canViewMoney: boolean) {
    const pool = this.db();
    await ensureLibrarySchema(pool);
    const params: unknown[] = [];
    const clauses = ['i.is_active', 's.is_active'];
    if (query.group) {
      params.push(String(query.group).toUpperCase());
      clauses.push(`s.code = $${params.length}`);
    }
    if (query.q) {
      params.push(`%${query.q.trim()}%`);
      clauses.push(`(i.code ILIKE $${params.length} OR i.task ILIKE $${params.length})`);
    }
    const rows = await pool.query(
      `SELECT i.code, i.task, i.task_description, i.deliverable, i.quote_role_id,
              r.name AS role_name, s.code AS service_code, g.code AS group_code, g.name AS group_name,
              i.est_hours::text AS est_hours,
              i.default_hourly_rate::text, i.default_labor_cost::text, i.default_management_fee::text, i.default_sell_price::text,
              i.override_hourly_rate::text, i.override_labor_cost::text, i.override_management_fee::text, i.override_sell_price::text,
              i.override_margin_pct::text, i.override_management_fee_pct::text,
              c.management_fee_pct::text AS config_management_fee_pct,
              c.target_margin_pct::text AS config_target_margin_pct,
              COALESCE(r.applied_hourly, 0)::text AS role_applied_hourly
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id
         JOIN crm_service_groups g ON g.id = s.group_id
         LEFT JOIN crm_quote_roles r ON r.role_id = i.quote_role_id
         CROSS JOIN crm_quote_pricing_config c
        WHERE ${clauses.join(' AND ')}
        ORDER BY g.sort_order, i.sort_order, i.code
        LIMIT 500`,
      params,
    );
    const items = rows.rows.map((row) => enrichItem(row as Record<string, unknown>));
    return { items: stripCatalogLibraryList(items, canViewMoney) };
  }

  async listRoles(canViewMoney: boolean) {
    const pool = this.db();
    await ensureLibrarySchema(pool);
    const rows = await pool.query(
      `SELECT role_id, name, productive_hours::text, reference_hourly::text, applied_hourly::text,
              staff_status, position_code
         FROM crm_quote_roles ORDER BY role_id`,
    );
    return { roles: stripCatalogLibraryList(rows.rows as Record<string, unknown>[], canViewMoney) };
  }

  async getConfig(canViewMoney: boolean) {
    const pool = this.db();
    await ensureLibrarySchema(pool);
    const row = await pool.query(
      `SELECT management_fee_pct::text, target_margin_pct::text, default_productive_hours::text,
              library_version, updated_at
         FROM crm_quote_pricing_config WHERE id = 1`,
    );
    const config = (row.rows[0] as Record<string, unknown>) ?? {};
    return { config: stripCatalogLibraryMoney(config, canViewMoney) };
  }

  async patchItem(code: string, body: LibraryItemPatch, actor: string, canEditMoney: boolean) {
    this.assertMoneyEdit(body, canEditMoney);
    const pool = this.db();
    await ensureLibrarySchema(pool);
    const existing = await pool.query(
      `SELECT code, est_hours::text AS est_hours, quote_role_id,
              default_hourly_rate::text, default_labor_cost::text, default_management_fee::text, default_sell_price::text,
              override_hourly_rate::text, override_labor_cost::text, override_management_fee::text, override_sell_price::text,
              override_margin_pct::text, override_management_fee_pct::text
         FROM crm_service_items WHERE code = $1 AND is_active`,
      [code],
    );
    if (!existing.rows[0]) throw new NotFoundException({ error: 'item_not_found' });
    const row = existing.rows[0] as Record<string, unknown>;
    const est_hours = body.est_hours ?? Number(row.est_hours);
    if (!Number.isFinite(est_hours) || est_hours < 0) {
      throw new UnprocessableEntityException({ error: 'invalid_hours' });
    }
    const quote_role_id = body.quote_role_id ?? String(row.quote_role_id ?? '');
    const overrides = {
      override_hourly_rate: body.override_hourly_rate ?? row.override_hourly_rate,
      override_labor_cost: body.override_labor_cost ?? row.override_labor_cost,
      override_management_fee: body.override_management_fee ?? row.override_management_fee,
      override_sell_price: body.override_sell_price ?? row.override_sell_price,
      override_margin_pct: body.override_margin_pct ?? row.override_margin_pct,
      override_management_fee_pct: body.override_management_fee_pct ?? row.override_management_fee_pct,
    };
    await pool.query(
      `UPDATE crm_service_items SET
         est_hours = $2,
         quote_role_id = NULLIF($3,''),
         main_role_code = COALESCE(NULLIF($3,''), main_role_code),
         est_hours_source = 'edited',
         override_hourly_rate = $4,
         override_labor_cost = $5,
         override_management_fee = $6,
         override_sell_price = $7,
         override_margin_pct = $8,
         override_management_fee_pct = $9,
         updated_by = $10,
         updated_at = NOW()
       WHERE code = $1`,
      [
        code,
        est_hours,
        quote_role_id,
        overrides.override_hourly_rate,
        overrides.override_labor_cost,
        overrides.override_management_fee,
        overrides.override_sell_price,
        overrides.override_margin_pct,
        overrides.override_management_fee_pct,
        actor,
      ],
    );
    return { ok: true, code };
  }

  async patchRole(roleId: string, body: LibraryRolePatch, actor: string, canEditMoney: boolean) {
    if (!canEditMoney) throw new ForbiddenException({ error: 'pricing_forbidden' });
    const pool = this.db();
    await ensureLibrarySchema(pool);
    const result = await pool.query(
      `UPDATE crm_quote_roles SET
         applied_hourly = COALESCE($2, applied_hourly),
         reference_hourly = COALESCE($3, reference_hourly),
         productive_hours = COALESCE($4, productive_hours),
         updated_by = $5,
         updated_at = NOW()
       WHERE role_id = $1
       RETURNING role_id`,
      [roleId, body.applied_hourly, body.reference_hourly, body.productive_hours, actor],
    );
    if (!result.rows[0]) throw new NotFoundException({ error: 'role_not_found' });
    return { ok: true, role_id: roleId };
  }

  async patchConfig(body: LibraryConfigPatch, actor: string, canEditMoney: boolean) {
    if (!canEditMoney) throw new ForbiddenException({ error: 'pricing_forbidden' });
    const pool = this.db();
    await ensureLibrarySchema(pool);
    await pool.query(
      `UPDATE crm_quote_pricing_config SET
         management_fee_pct = COALESCE($1, management_fee_pct),
         target_margin_pct = COALESCE($2, target_margin_pct),
         default_productive_hours = COALESCE($3, default_productive_hours),
         updated_by = $4,
         updated_at = NOW()
       WHERE id = 1`,
      [body.management_fee_pct, body.target_margin_pct, body.default_productive_hours, actor],
    );
    return { ok: true };
  }

  async importFromPath(filePath: string, opts: Omit<LibraryImportOptions, 'fileSha256'> & { dryRun: boolean }) {
    const resolved = resolveImportPath(filePath);
    const buf = readFileSync(resolved);
    const parsed = await parsePricingLibraryWorkbook(buf);
    const fileSha256 = sha256Buffer(buf);
    return applyPricingLibraryImport(this.db(), parsed, { ...opts, fileSha256 });
  }

  assertCanViewMoney(positionCode: string | null | undefined): boolean {
    return canViewCatalogLibraryPricing(positionCode);
  }

  private assertMoneyEdit(body: LibraryItemPatch, canEditMoney: boolean) {
    const moneyKeys: (keyof LibraryItemPatch)[] = [
      'override_hourly_rate',
      'override_labor_cost',
      'override_management_fee',
      'override_sell_price',
      'override_margin_pct',
      'override_management_fee_pct',
    ];
    const touchesMoney = moneyKeys.some((key) => body[key] !== undefined);
    if (touchesMoney && !canEditMoney) throw new ForbiddenException({ error: 'pricing_forbidden' });
  }
}

function resolveImportPath(fileArg: string): string {
  const candidates = [
    resolve(process.cwd(), fileArg),
    resolve(process.cwd(), '../..', fileArg),
    resolve(__dirname, '../../../../../', fileArg),
  ];
  const hit = candidates.find((path) => existsSync(path));
  if (!hit) throw new NotFoundException({ error: 'file_not_found', path: fileArg });
  return hit;
}

function enrichItem(row: Record<string, unknown>) {
  const config = {
    management_fee_pct: String(row.config_management_fee_pct ?? '0.08'),
    target_margin_pct: String(row.config_target_margin_pct ?? '0.40'),
  };
  const resolved = resolveTaskPricing(
    String(row.est_hours ?? '0'),
    String(row.role_applied_hourly ?? row.default_hourly_rate ?? '0'),
    {
      hourly_rate: row.default_hourly_rate ? String(row.default_hourly_rate) : undefined,
      labor_cost: row.default_labor_cost ? String(row.default_labor_cost) : undefined,
      management_fee: row.default_management_fee ? String(row.default_management_fee) : undefined,
      sell_price: row.default_sell_price ? String(row.default_sell_price) : undefined,
    },
    {
      override_hourly_rate: row.override_hourly_rate ? String(row.override_hourly_rate) : null,
      override_labor_cost: row.override_labor_cost ? String(row.override_labor_cost) : null,
      override_management_fee: row.override_management_fee ? String(row.override_management_fee) : null,
      override_sell_price: row.override_sell_price ? String(row.override_sell_price) : null,
      override_margin_pct: row.override_margin_pct ? String(row.override_margin_pct) : null,
      override_management_fee_pct: row.override_management_fee_pct ? String(row.override_management_fee_pct) : null,
    },
    config,
  );
  return { ...row, resolved_pricing: resolved, pricing_mode: resolved.pricing_mode };
}