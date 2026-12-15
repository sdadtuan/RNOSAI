/**
 * Application-layer tenant filter for Meta queries.
 * The tenant id comes from the session, never from a request parameter.
 * Flag off: no extra SQL, so existing queries stay the same.
 * Flag on and no session tenant: FALSE, so the query matches nothing.
 */
export interface MetaTenantScope {
  enabled: boolean;
  tenantId: string | null;
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

let sessionTenantId: string | null = null;

export function setMetaTenantSession(tenantId: string | null): void {
  sessionTenantId = tenantId && tenantId.trim() ? tenantId.trim() : null;
}

export function getMetaTenantSession(): string | null {
  return sessionTenantId;
}

export function readMetaTenantScope(env: NodeJS.ProcessEnv = process.env): MetaTenantScope {
  const enabled = TRUTHY.has((env.PTT_META_AGENT_TENANT_RLS_ENABLED ?? '').trim().toLowerCase());
  return { enabled, tenantId: enabled ? sessionTenantId : null };
}

import type { Pool, QueryResult, QueryResultRow } from 'pg';

/**
 * Flag off uses pool.query unchanged.
 * Flag on opens one transaction and SET LOCAL so RLS sees this session only
 * for that query, then the setting ends at COMMIT.
 */
export async function queryWithMetaTenant<T extends QueryResultRow = QueryResultRow>(
  pool: Pool,
  text: string,
  values: unknown[] = [],
): Promise<QueryResult<T>> {
  const scope = readMetaTenantScope();
  if (!scope.enabled) {
    return pool.query(text, values);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.meta_tenant_rls', 'on', true)");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [scope.tenantId ?? '']);
    const result = await client.query(text, values);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* the transaction may already be closed */
    }
    throw err;
  } finally {
    client.release();
  }
}

export function metaTenantClause(
  scope: MetaTenantScope,
  column: string,
  index: number,
): { text: string; values: unknown[]; nextIndex: number } {
  if (!scope.enabled) {
    return { text: '', values: [], nextIndex: index };
  }
  if (!scope.tenantId) {
    return { text: 'FALSE', values: [], nextIndex: index };
  }
  return {
    text: `${column} = $${index}::uuid`,
    values: [scope.tenantId],
    nextIndex: index + 1,
  };
}
