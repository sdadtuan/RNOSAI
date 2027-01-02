import { readGscServiceAccount } from '../seo-agent/seo-gsc';
import { envValue, providerConfigured, SEO_ENV_KEYS } from '../seo-agent/seo-providers';
import { SEO_FLAGS, SeoFlagDef, SeoRequirement } from './seo-flag-catalog';

export type SeoCheckStatus = 'pass' | 'fail' | 'unknown' | 'no_data';

export interface SeoWorkflowCoverage { customer_id: string; customer_name: string | null; active: number; total: number }

export interface SeoCheck {
  id: string;
  label: string;
  status: SeoCheckStatus;
  ok: boolean;
  blocking: boolean;
  reason: string;
  customers?: SeoWorkflowCoverage[];
}

type SiteRow = { site_id: string; customer_id: string; customer_name: string | null; codes: string[] };

/** null means the lookup failed. */
export interface SeoPrereqFacts {
  tables: Map<string, Set<string>> | null;
  triggers: Set<string> | null;
  nodeChecks: string[] | null;
  statusChecks: string[] | null;
  sites: SiteRow[] | null;
  ga4Tokens: number | null;
  ga4LastRun: { status: string; at: string | null } | 'none' | null;
}

export type SeoQuery = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, any>> }>;

const qualified = (table: string) => (table.includes('.') ? table : `public.${table}`);

function catalogTables(): string[] {
  const names = new Set<string>(['public.automation_workflow_nodes']);
  for (const flag of SEO_FLAGS) for (const item of flag.requirements) if ('table' in item) names.add(qualified(item.table));
  return [...names];
}

async function attempt<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

const checkDefs = async (query: SeoQuery, table: string, column: string) =>
  (await query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = to_regclass($1) AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE $2`,
    [table, `%${column}%`],
  )).rows.map((row) => String(row.def));

/** Read-only lookups. Credentials never leave the database. */
export async function loadSeoPrereqFacts(query: SeoQuery): Promise<SeoPrereqFacts> {
  const [tables, triggers, nodeChecks, statusChecks, sites, ga4Tokens, ga4LastRun] = await Promise.all([
    attempt(async () => {
      const found = await query(
        `SELECT t.name, COALESCE(array_agg(a.attname::text) FILTER (WHERE a.attname IS NOT NULL), '{}') AS columns
           FROM unnest($1::text[]) AS t(name)
           JOIN pg_class c ON c.oid = to_regclass(t.name) AND c.relkind IN ('r', 'p')
           LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          GROUP BY t.name`,
        [catalogTables()],
      );
      return new Map(found.rows.map((row) => [String(row.name), new Set<string>(row.columns)]));
    }),
    attempt(async () => {
      const found = await query(
        `SELECT n.nspname || '.' || c.relname || ':' || t.tgname AS id
           FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgname = 'seo_report_snapshot_guard_trg'`,
      );
      return new Set(found.rows.map((row) => String(row.id)));
    }),
    attempt(() => checkDefs(query, 'public.automation_workflow_nodes', 'node_type')),
    attempt(() => checkDefs(query, 'public.seo_report_source_status', 'status')),
    attempt(async () => {
      const found = await query(
        `SELECT s.id::text AS site_id, s.customer_id::text AS customer_id, c.name AS customer_name,
                COALESCE(array_agg(DISTINCT w.definition_json->>'template_code') FILTER (WHERE w.id IS NOT NULL), '{}') AS codes
           FROM seo_agent_sites s
           LEFT JOIN crm_customers c ON c.id = s.customer_id
           LEFT JOIN automation_workflows w
             ON w.status = 'active'
            AND COALESCE(w.definition_json->>'seo_agent', '') IN ('true', 't')
            AND w.definition_json->>'site_id' = s.id::text
            AND w.definition_json->>'template_code' IS NOT NULL
          WHERE s.active IS TRUE AND s.customer_id IS NOT NULL
          GROUP BY s.id, s.customer_id, c.name
          ORDER BY s.customer_id`,
      );
      return found.rows as SiteRow[];
    }),
    attempt(async () => {
      const found = await query(
        `SELECT count(*)::int AS n FROM seo_aeo.seo_client_settings
          WHERE COALESCE(integrations_json->'ga4'->>'refresh_token_encrypted', '') <> ''
            AND COALESCE(integrations_json->'ga4'->>'status', '') NOT IN ('revoked', 'disconnected')`,
      );
      return Number(found.rows[0].n);
    }),
    attempt(async () => {
      const found = await query(
        `SELECT status, COALESCE(finished_at, started_at)::text AS at FROM seo_aeo.seo_sync_runs
          WHERE source = 'ga4_oauth' ORDER BY started_at DESC NULLS LAST LIMIT 1`,
      );
      const row = found.rows[0];
      return row ? { status: String(row.status), at: row.at ? String(row.at) : null } : ('none' as const);
    }),
  ]);
  return { tables, triggers, nodeChecks, statusChecks, sites, ga4Tokens, ga4LastRun };
}

function check(id: string, label: string, blocking: boolean, status: SeoCheckStatus, reason: string): SeoCheck {
  return { id, label, status, ok: status === 'pass', blocking, reason };
}

const unknown = (id: string, label: string, blocking: boolean) => check(id, label, blocking, 'unknown', 'Không kiểm được: truy vấn kiểm tra thất bại.');
const has = (defs: string[], value: string) => defs.some((def) => def.includes(`'${value}'`));

const CREDENTIALS = {
  gsc: SEO_ENV_KEYS.gscServiceAccount,
  pagespeed: SEO_ENV_KEYS.pagespeed,
  dataforseo: `${SEO_ENV_KEYS.dataforseoLogin} và ${SEO_ENV_KEYS.dataforseoPassword}`,
};

/** Same fallback order as ptt_seo.connectors.ga4_oauth._client_config. */
const firstSet = (env: NodeJS.ProcessEnv, keys: string[]) => (keys.map((key) => env[key] ?? '').find(Boolean) ?? '').trim() !== '';

function evaluate(item: SeoRequirement, facts: SeoPrereqFacts, env: NodeJS.ProcessEnv, isOn: (flag: string) => boolean): SeoCheck {
  switch (item.kind) {
    case 'table': {
      const id = `table:${item.table}`;
      const label = `Bảng ${item.table} (${item.migration})`;
      if (!facts.tables) return unknown(id, label, true);
      return facts.tables.has(qualified(item.table))
        ? check(id, label, true, 'pass', 'Đã có bảng.')
        : check(id, label, true, 'fail', `Thiếu bảng. Cần áp deploy/sql/seo-report-${item.migration}.sql.`);
    }
    case 'columns': {
      const id = `columns:${item.table}`;
      const label = `Cột ${item.columns.length > 3 ? `${item.columns.length} cột` : item.columns.join(', ')} của ${item.table} (${item.migration})`;
      if (!facts.tables) return unknown(id, label, true);
      const present = facts.tables.get(qualified(item.table));
      const missing = item.columns.filter((column) => !present?.has(column));
      return missing.length
        ? check(id, label, true, 'fail', `Thiếu cột ${missing.join(', ')}. Cần áp deploy/sql/seo-report-${item.migration}.sql.`)
        : check(id, label, true, 'pass', `Đã có đủ ${item.columns.length} cột.`);
    }
    case 'trigger': {
      const id = `trigger:${item.trigger}`;
      const label = `Trigger ${item.trigger} (${item.migration})`;
      if (!facts.triggers) return unknown(id, label, true);
      return facts.triggers.has(`${qualified(item.table)}:${item.trigger}`)
        ? check(id, label, true, 'pass', `Trigger đang hoạt động trên ${item.table}.`)
        : check(id, label, true, 'fail', `Thiếu trigger trên ${item.table}. Cần áp deploy/sql/seo-report-${item.migration}.sql.`);
    }
    case 'source_status': {
      const id = 'check:source_status';
      const label = `CHECK trạng thái nguồn có 'vượt ngân sách' (${item.migration})`;
      if (!facts.statusChecks) return unknown(id, label, true);
      return has(facts.statusChecks, 'vượt ngân sách')
        ? check(id, label, true, 'pass', 'CHECK cho phép ghi trạng thái vượt ngân sách.')
        : check(id, label, true, 'fail', `CHECK chưa cho phép 'vượt ngân sách'. Cần áp deploy/sql/seo-report-${item.migration}.sql.`);
    }
    case 'node_types': {
      const id = 'node_types';
      const label = item.nodeTypes.length === 1 ? `Node type ${item.nodeTypes[0]}` : 'Đủ node type của seo-report-node-types.sql';
      if (!facts.nodeChecks) return unknown(id, label, true);
      if (!facts.nodeChecks.length) return check(id, label, true, 'fail', 'Không thấy CHECK node_type trên automation_workflow_nodes.');
      const missing = item.nodeTypes.filter((type) => !has(facts.nodeChecks!, type));
      return missing.length
        ? check(id, label, true, 'fail', `CHECK node_type thiếu ${missing.join(', ')}. Cần áp deploy/sql/seo-report-node-types.sql.`)
        : check(id, label, true, 'pass', 'CHECK node_type đã cho phép.');
    }
    case 'credential': {
      const id = `credential:${item.provider}`;
      const label = CREDENTIALS[item.provider];
      const present = item.provider === 'gsc' ? readGscServiceAccount(env) != null : providerConfigured(env, item.provider);
      if (present) return check(id, label, false, 'pass', 'Đã cấu hình trên API.');
      const invalid = item.provider === 'gsc' && envValue(env, SEO_ENV_KEYS.gscServiceAccount) !== '';
      return check(id, label, false, 'fail', `${invalid ? 'Giá trị không đúng định dạng service account.' : 'Chưa cấu hình trên API.'} ${item.hint}`);
    }
    case 'ga4_token': {
      const id = 'ga4_token';
      const label = 'Refresh token GA4';
      if (envValue(env, 'PTT_GA4_REFRESH_TOKEN')) return check(id, label, false, 'pass', 'Có PTT_GA4_REFRESH_TOKEN trên API.');
      if (facts.ga4Tokens == null) return unknown(id, label, false);
      return facts.ga4Tokens > 0
        ? check(id, label, false, 'pass', `${facts.ga4Tokens} khách hàng đã kết nối GA4.`)
        : check(id, label, false, 'fail', 'Chưa có khách hàng kết nối GA4 và chưa có PTT_GA4_REFRESH_TOKEN.');
    }
    case 'ga4_client': {
      const ok = firstSet(env, ['PTT_GA4_OAUTH_CLIENT_ID', 'PTT_GSC_OAUTH_CLIENT_ID', 'PTT_GOOGLE_ADS_CLIENT_ID'])
        && firstSet(env, ['PTT_GA4_OAUTH_CLIENT_SECRET', 'PTT_GSC_OAUTH_CLIENT_SECRET', 'PTT_GOOGLE_ADS_CLIENT_SECRET']);
      return check('ga4_client', 'OAuth client id và secret cho GA4', false, ok ? 'pass' : 'fail',
        ok ? 'Đã cấu hình trên API.' : 'Chưa thấy PTT_GA4_OAUTH_CLIENT_ID/SECRET (hoặc biến thay thế GSC, Google Ads) trên API.');
    }
    case 'ga4_sync': {
      const raw = envValue(env, 'PTT_GA4_SYNC_ENABLED').toLowerCase();
      if (!raw) return check('ga4_sync', 'PTT_GA4_SYNC_ENABLED', false, 'unknown', 'Không kiểm được: API không có biến này, tiến trình cron Python có thể đặt riêng.');
      const on = ['1', 'true', 'yes', 'on'].includes(raw);
      return check('ga4_sync', 'PTT_GA4_SYNC_ENABLED', false, on ? 'pass' : 'fail', on ? 'Đang bật.' : 'Đang tắt nên job đồng bộ GA4 hằng ngày bị bỏ qua.');
    }
    case 'ga4_job': {
      const label = 'Job đồng bộ GA4';
      const run = facts.ga4LastRun;
      if (!run) return unknown('ga4_job', label, false);
      if (run === 'none') return check('ga4_job', label, false, 'no_data', 'Chưa có lần đồng bộ GA4 nào.');
      return check('ga4_job', label, false, run.status === 'done' ? 'pass' : 'fail', `Lần chạy gần nhất: ${run.status}${run.at ? ` lúc ${run.at}` : ''}.`);
    }
    case 'draft_cron':
      return check('draft_cron', 'Cron tạo bản nháp', false, 'unknown', 'Chỉ để tham khảo: API không xem được lịch cron. Theo tài liệu GĐ4, cron chưa được tạo.');
    case 'flag': {
      const on = isOn(item.flag);
      return check(`flag:${item.flag}`, `Cờ ${item.flag}`, false, on ? 'pass' : 'fail', on ? 'Đang bật.' : `Đang tắt. ${item.hint}`);
    }
    case 'workflow': {
      const id = `workflow:${item.code}`;
      const label = `Workflow ${item.code} đang hoạt động`;
      if (!facts.sites) return unknown(id, label, false);
      if (!facts.sites.length) return check(id, label, false, 'no_data', 'Chưa có site SEO nào đang hoạt động.');
      const byCustomer = new Map<string, SeoWorkflowCoverage>();
      for (const site of facts.sites) {
        const row = byCustomer.get(site.customer_id) ?? { customer_id: site.customer_id, customer_name: site.customer_name, active: 0, total: 0 };
        row.total += 1;
        if (site.codes.includes(item.code)) row.active += 1;
        byCustomer.set(site.customer_id, row);
      }
      const customers = [...byCustomer.values()];
      const active = customers.reduce((sum, row) => sum + row.active, 0);
      return { ...check(id, label, false, active > 0 ? 'pass' : 'fail', `${active}/${facts.sites.length} site có ${item.code} ở trạng thái active.`), customers };
    }
  }
}

export function evaluateSeoPrereqs(flag: SeoFlagDef, facts: SeoPrereqFacts, env: NodeJS.ProcessEnv, isOn: (flag: string) => boolean): SeoCheck[] {
  return flag.requirements.map((item) => evaluate(item, facts, env, isOn));
}

export function failedBlockers(checks: SeoCheck[]): SeoCheck[] {
  return checks.filter((item) => item.blocking && !item.ok);
}
