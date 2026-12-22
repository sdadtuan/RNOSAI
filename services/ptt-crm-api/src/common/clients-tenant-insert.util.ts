import { getMetaTenantSession } from '../meta-alerts/meta-tenant-scope';

/**
 * clients.tenant_id is NOT NULL since the 2026-12-15 Meta tenant migration
 * (docs/specs/2026-12-15-meta-agent-tenant-notnull.sql), which has no column default.
 * Every INSERT INTO clients must therefore supply tenant_id when the column exists.
 */
export interface SqlQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows?: unknown[]; rowCount?: number | null }>;
}

export interface ClientsTenantInsert {
  /** Appended to the INSERT column list, e.g. ", tenant_id" (empty when the column is absent). */
  columns: string;
  /** Appended to the VALUES list (empty when the column is absent). */
  values: string;
  params: unknown[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidOrNull(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim();
  return UUID_RE.test(text) ? text : null;
}

/** Session tenant (Meta tenant context) first, then the configured platform tenant. */
export function resolveClientInsertTenantId(env: NodeJS.ProcessEnv = process.env): string | null {
  return uuidOrNull(getMetaTenantSession()) ?? uuidOrNull(env.PTT_META_AGENT_DEFAULT_TENANT_ID);
}

async function clientsHasTenantIdColumn(db: SqlQueryable): Promise<boolean> {
  try {
    const result = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'clients' AND column_name = 'tenant_id'
        LIMIT 1`,
    );
    return (result.rowCount ?? result.rows?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Builds the optional tenant_id column/value for an INSERT INTO clients.
 * Falls back to the platform tenant row named 'PTT' when neither the session nor
 * PTT_META_AGENT_DEFAULT_TENANT_ID gives a tenant. Databases without the column keep the old INSERT.
 */
export async function clientsTenantInsert(
  db: SqlQueryable,
  nextParamIndex: number,
): Promise<ClientsTenantInsert> {
  if (!(await clientsHasTenantIdColumn(db))) return { columns: '', values: '', params: [] };
  return {
    columns: ', tenant_id',
    values: `, COALESCE($${nextParamIndex}::uuid, (SELECT id FROM tenants WHERE name = 'PTT' ORDER BY created_at ASC LIMIT 1))`,
    params: [resolveClientInsertTenantId()],
  };
}
