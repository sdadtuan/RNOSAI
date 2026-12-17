import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { readP13Sql, withP13SchemaLock } from '../p13-sql';
import type { ParsedLibraryWorkbook } from './catalog-library-xlsx';
import { LIBRARY_GROUP_ORDER, quoteRolePositionCode } from './catalog-library-xlsx';

export type LibraryImportSummary = {
  dry_run: boolean;
  file_sha256: string;
  roles: { upserted: number; unchanged: number };
  config: { updated: boolean };
  groups: { upserted: number; deactivated: number };
  services: { upserted: number; deactivated: number };
  tasks: { created: number; updated: number; unchanged: number; deactivated: number };
  active_groups: number;
  active_tasks: number;
  roles_count: number;
};

export type LibraryImportOptions = {
  dryRun: boolean;
  fileName: string;
  fileSha256: string;
  actor: string;
  libraryVersion: string;
};

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export async function ensureLibrarySchema(pool: Pool): Promise<void> {
  await withP13SchemaLock(pool, readP13Sql('2026-11-23-p13-pricing-library.sql'));
}

export async function applyPricingLibraryImport(
  pool: Pool,
  parsed: ParsedLibraryWorkbook,
  opts: LibraryImportOptions,
): Promise<LibraryImportSummary> {
  await ensureLibrarySchema(pool);
  const client = await pool.connect();
  const seenCodes = new Set(parsed.tasks.map((t) => t.code));
  const summary: LibraryImportSummary = {
    dry_run: opts.dryRun,
    file_sha256: opts.fileSha256,
    roles: { upserted: 0, unchanged: 0 },
    config: { updated: false },
    groups: { upserted: 0, deactivated: 0 },
    services: { upserted: 0, deactivated: 0 },
    tasks: { created: 0, updated: 0, unchanged: 0, deactivated: 0 },
    active_groups: 0,
    active_tasks: 0,
    roles_count: 0,
  };
  try {
    await client.query('BEGIN');
    summary.roles = await upsertRoles(client, parsed, opts.actor);
    summary.config = await upsertConfig(client, parsed, opts);
    const groupNames = { ...parsed.group_names };
    for (const prefix of LIBRARY_GROUP_ORDER) {
      if (!groupNames[prefix]) groupNames[prefix] = prefix;
    }
    summary.groups = await upsertGroups(client, groupNames);
    summary.services = await upsertServices(client, groupNames, opts);
    summary.tasks = await upsertTasks(client, parsed, opts.actor);
    summary.groups.deactivated += await deactivateMissingGroups(client, new Set(LIBRARY_GROUP_ORDER));
    summary.services.deactivated += await deactivateMissingServices(client, new Set(LIBRARY_GROUP_ORDER));
    summary.tasks.deactivated += await deactivateMissingTasks(client, seenCodes);
    await recordImport(client, opts, parsed, summary);
    if (opts.dryRun) await client.query('ROLLBACK');
    else await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  const counts = await pool.query<{ active_groups: string; active_tasks: string; roles_count: string }>(
    `SELECT (SELECT COUNT(*)::text FROM crm_service_groups WHERE is_active) AS active_groups,
            (SELECT COUNT(*)::text FROM crm_service_items WHERE is_active) AS active_tasks,
            (SELECT COUNT(*)::text FROM crm_quote_roles) AS roles_count`,
  );
  summary.active_groups = Number(counts.rows[0]?.active_groups ?? 0);
  summary.active_tasks = Number(counts.rows[0]?.active_tasks ?? 0);
  summary.roles_count = Number(counts.rows[0]?.roles_count ?? 0);
  return summary;
}

async function upsertRoles(
  client: PoolClient,
  parsed: ParsedLibraryWorkbook,
  actor: string,
): Promise<LibraryImportSummary['roles']> {
  const bucket = { upserted: 0, unchanged: 0 };
  for (const role of parsed.roles) {
    const position_code = quoteRolePositionCode(role.role_id);
    const existing = await client.query(
      `SELECT role_id, name, productive_hours::text, reference_hourly::text, applied_hourly::text, staff_status
         FROM crm_quote_roles WHERE role_id = $1`,
      [role.role_id],
    );
    const row = existing.rows[0] as Record<string, unknown> | undefined;
    const same =
      row &&
      String(row.name) === role.name &&
      Number(row.productive_hours) === role.productive_hours &&
      String(row.reference_hourly ?? '') === String(role.reference_hourly ?? '') &&
      String(row.applied_hourly ?? '') === String(role.applied_hourly ?? '') &&
      String(row.staff_status ?? '') === String(role.staff_status ?? '');
    if (same) {
      bucket.unchanged += 1;
      continue;
    }
    await client.query(
      `INSERT INTO crm_quote_roles
         (role_id, name, productive_hours, reference_hourly, applied_hourly, staff_status, position_code, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (role_id) DO UPDATE SET
         name = EXCLUDED.name,
         productive_hours = EXCLUDED.productive_hours,
         reference_hourly = EXCLUDED.reference_hourly,
         applied_hourly = EXCLUDED.applied_hourly,
         staff_status = EXCLUDED.staff_status,
         position_code = EXCLUDED.position_code,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [
        role.role_id,
        role.name,
        role.productive_hours,
        role.reference_hourly,
        role.applied_hourly,
        role.staff_status,
        position_code,
        actor,
      ],
    );
    bucket.upserted += 1;
  }
  return bucket;
}

async function upsertConfig(client: PoolClient, parsed: ParsedLibraryWorkbook, opts: LibraryImportOptions) {
  const existing = await client.query<{
    management_fee_pct: string;
    target_margin_pct: string;
    default_productive_hours: string;
    library_version: string | null;
  }>(
    `SELECT management_fee_pct::text, target_margin_pct::text, default_productive_hours::text, library_version
       FROM crm_quote_pricing_config WHERE id = 1`,
  );
  const row = existing.rows[0];
  const same =
    row &&
    Number(row.management_fee_pct) === Number(parsed.config.management_fee_pct) &&
    Number(row.target_margin_pct) === Number(parsed.config.target_margin_pct) &&
    Number(row.default_productive_hours) === 140 &&
    String(row.library_version ?? '') === String(opts.libraryVersion);
  if (same) return { updated: false };
  await client.query(
    `UPDATE crm_quote_pricing_config
        SET management_fee_pct = $1,
            target_margin_pct = $2,
            default_productive_hours = 140,
            library_version = $3,
            updated_by = $4,
            updated_at = NOW()
      WHERE id = 1`,
    [parsed.config.management_fee_pct, parsed.config.target_margin_pct, opts.libraryVersion, opts.actor],
  );
  return { updated: true };
}

async function upsertGroups(
  client: PoolClient,
  groupNames: Record<string, string>,
): Promise<LibraryImportSummary['groups']> {
  let upserted = 0;
  for (let index = 0; index < LIBRARY_GROUP_ORDER.length; index++) {
    const code = LIBRARY_GROUP_ORDER[index];
    const name = groupNames[code] ?? code;
    const result = await client.query(
      `INSERT INTO crm_service_groups (code, name, sort_order, is_active, updated_at)
       VALUES ($1,$2,$3,TRUE,NOW())
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name,
         sort_order = EXCLUDED.sort_order,
         is_active = TRUE,
         updated_at = NOW()`,
      [code, name, index + 1],
    );
    if ((result.rowCount ?? 0) > 0) upserted += 1;
  }
  return { upserted, deactivated: 0 };
}

async function upsertServices(
  client: PoolClient,
  groupNames: Record<string, string>,
  opts: LibraryImportOptions,
): Promise<LibraryImportSummary['services']> {
  let upserted = 0;
  for (let index = 0; index < LIBRARY_GROUP_ORDER.length; index++) {
    const code = LIBRARY_GROUP_ORDER[index];
    const name = groupNames[code] ?? code;
    await client.query(
      `INSERT INTO crm_services
         (code, group_id, name, sort_order, billing_model, catalog_version, is_active, updated_by, updated_at)
       SELECT $1, g.id, $2, $3, 'project', $4, TRUE, $5, NOW()
         FROM crm_service_groups g WHERE g.code = $6
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name,
         group_id = (SELECT id FROM crm_service_groups WHERE code = $6),
         sort_order = EXCLUDED.sort_order,
         catalog_version = EXCLUDED.catalog_version,
         is_active = TRUE,
         updated_at = NOW()`,
      [code, name, index + 1, opts.libraryVersion, opts.actor, code],
    );
    upserted += 1;
  }
  return { upserted, deactivated: 0 };
}

async function upsertTasks(
  client: PoolClient,
  parsed: ParsedLibraryWorkbook,
  actor: string,
): Promise<LibraryImportSummary['tasks']> {
  const bucket = { created: 0, updated: 0, unchanged: 0, deactivated: 0 };
  for (const task of parsed.tasks) {
    const existing = await client.query(
      `SELECT code, task, est_hours::text AS est_hours, quote_role_id, default_hourly_rate::text
         FROM crm_service_items WHERE code = $1`,
      [task.code],
    );
    const roleId = task.role_id ?? '';
    const hourly = task.hourly_rate;
    const same =
      existing.rows[0] &&
      String(existing.rows[0].task) === task.task_title &&
      Number(existing.rows[0].est_hours) === task.hours &&
      String(existing.rows[0].quote_role_id ?? '') === roleId &&
      String(existing.rows[0].default_hourly_rate ?? '') === String(hourly ?? '');
    if (same) {
      bucket.unchanged += 1;
      continue;
    }
    if (existing.rows[0]) {
      await client.query(
        `UPDATE crm_service_items i SET
           service_id = s.id,
           phase_code = $2,
           seq_in_phase = $3,
           sort_order = $4,
           task = $5,
           subtask = NULL,
           standard = $6,
           main_role_code = $7,
           deliverable = $8,
           task_description = $6,
           quote_role_id = NULLIF($9,''),
           est_hours = $10,
           est_hours_is_assumption = FALSE,
           est_hours_source = 'seed',
           unit = 'times',
           default_qty = 1,
           billable = TRUE,
           client_only = FALSE,
           is_active = TRUE,
           default_hourly_rate = $11,
           default_labor_cost = $12,
           default_management_fee = $13,
           default_sell_price = $14,
           updated_by = $15,
           updated_at = NOW()
         FROM crm_services s
        WHERE i.code = $1 AND s.code = $16`,
        [
          task.code,
          task.phase_code,
          task.seq_in_phase,
          task.sort_order,
          task.task_title,
          task.task_description,
          roleId || 'unassigned',
          task.deliverable,
          roleId,
          task.hours,
          hourly,
          task.labor_cost,
          task.management_fee,
          task.sell_price,
          actor,
          task.group_prefix,
        ],
      );
      bucket.updated += 1;
    } else {
      await client.query(
        `INSERT INTO crm_service_items
           (code, service_id, phase_code, seq_in_phase, sort_order, task, standard, main_role_code,
            deliverable, task_description, quote_role_id, min_level, est_hours, est_hours_is_assumption,
            est_hours_source, unit, default_qty, billable, client_only, is_active,
            default_hourly_rate, default_labor_cost, default_management_fee, default_sell_price,
            created_by, updated_by)
         SELECT $1, s.id, $2, $3, $4, $5, $6, $7, $8, $6, NULLIF($9,''), 'standard', $10, FALSE, 'seed', 'times', 1, TRUE, FALSE, TRUE,
                $11, $12, $13, $14, $15, $15
           FROM crm_services s WHERE s.code = $16`,
        [
          task.code,
          task.phase_code,
          task.seq_in_phase,
          task.sort_order,
          task.task_title,
          task.task_description,
          roleId || 'unassigned',
          task.deliverable,
          roleId,
          task.hours,
          hourly,
          task.labor_cost,
          task.management_fee,
          task.sell_price,
          actor,
          task.group_prefix,
        ],
      );
      bucket.created += 1;
    }
  }
  return bucket;
}

async function deactivateMissingGroups(client: PoolClient, keep: Set<string>): Promise<number> {
  const result = await client.query(
    `UPDATE crm_service_groups SET is_active = FALSE, updated_at = NOW()
      WHERE is_active AND NOT (code = ANY($1::text[]))`,
    [[...keep]],
  );
  return result.rowCount ?? 0;
}

async function deactivateMissingServices(client: PoolClient, keep: Set<string>): Promise<number> {
  const result = await client.query(
    `UPDATE crm_services SET is_active = FALSE, updated_at = NOW()
      WHERE is_active AND NOT (code = ANY($1::text[]))`,
    [[...keep]],
  );
  return result.rowCount ?? 0;
}

async function deactivateMissingTasks(client: PoolClient, keep: Set<string>): Promise<number> {
  const result = await client.query(
    `UPDATE crm_service_items SET is_active = FALSE, updated_at = NOW()
      WHERE is_active AND NOT (code = ANY($1::text[]))`,
    [[...keep]],
  );
  return result.rowCount ?? 0;
}

async function recordImport(
  client: PoolClient,
  opts: LibraryImportOptions,
  parsed: ParsedLibraryWorkbook,
  summary: LibraryImportSummary,
): Promise<void> {
  await client.query(
    `INSERT INTO crm_catalog_imports
       (file_name, file_sha256, schema_version, catalog_version, mode, summary_json, run_by)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
    [
      opts.fileName,
      opts.fileSha256,
      'pricing-library-xlsx',
      opts.libraryVersion,
      opts.dryRun ? 'dry_run' : 'apply',
      JSON.stringify({ ...summary, tasks_in_file: parsed.tasks.length, roles_in_file: parsed.roles.length }),
      opts.actor,
    ],
  );
}