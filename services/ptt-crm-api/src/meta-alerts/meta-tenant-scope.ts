import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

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

/**
 * The tenant lives in the async context of ONE request, never in a module variable.
 * Two requests running at the same time each see their own tenant.
 * No store means no tenant, and every caller treats that as a denial.
 */
interface TenantStore {
  tenantId: string | null;
}

const tenantStorage = new AsyncLocalStorage<TenantStore>();

function cleanTenant(tenantId: string | null | undefined): string | null {
  return tenantId && tenantId.trim() ? tenantId.trim() : null;
}

/** Run `fn` with the tenant of the authenticated session. Production code uses this. */
export function runWithMetaTenant<T>(tenantId: string | null, fn: () => T): T {
  return tenantStorage.run({ tenantId: cleanTenant(tenantId) }, fn);
}

export function getMetaTenantSession(): string | null {
  return tenantStorage.getStore()?.tenantId ?? null;
}

export function readMetaTenantScope(env: NodeJS.ProcessEnv = process.env): MetaTenantScope {
  const enabled = TRUTHY.has((env.PTT_META_AGENT_TENANT_RLS_ENABLED ?? '').trim().toLowerCase());
  return { enabled, tenantId: enabled ? getMetaTenantSession() : null };
}

export interface MetaTenantQueryOptions {
  /**
   * Set app.tenant_id even with the RLS flag off. Tables on the strict GĐ3 policy (S2-4: meta_recommendations)
   * show no row to a non-superuser session without it. app.meta_tenant_rls still follows the flag.
   */
  alwaysTenant?: boolean;
}

/**
 * Flag off uses pool.query unchanged (unless `alwaysTenant`).
 * Flag on opens one transaction and SET LOCAL so RLS sees this session only
 * for that query, then the setting ends at COMMIT.
 */
export async function queryWithMetaTenant<T extends QueryResultRow = QueryResultRow>(
  pool: Pool,
  text: string,
  values: unknown[] = [],
  options: MetaTenantQueryOptions = {},
): Promise<QueryResult<T>> {
  const scope = readMetaTenantScope();
  if (!scope.enabled && !options.alwaysTenant) {
    return pool.query(text, values);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (scope.enabled) await client.query("SELECT set_config('app.meta_tenant_rls', 'on', true)");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [getMetaTenantSession() ?? '']);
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

/**
 * Several statements in one transaction for one tenant. The tenant GUCs are set
 * only when the RLS flag is on (app.tenant_id always with `alwaysTenant`);
 * the caller's SQL still carries tenant_id either way.
 */
export async function withMetaTenantTransaction<T>(
  pool: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
  options: MetaTenantQueryOptions = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const enabled = readMetaTenantScope().enabled;
    if (enabled) await client.query("SELECT set_config('app.meta_tenant_rls', 'on', true)");
    if (enabled || options.alwaysTenant) {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }
    const result = await fn(client);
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

/** Append a tenant predicate. Flag off leaves clauses and values unchanged. */
export function pushMetaTenant(clauses: string[], values: unknown[], column: string): void {
  const clause = metaTenantClause(readMetaTenantScope(), column, values.length + 1);
  if (!clause.text) return;
  clauses.push(clause.text);
  values.push(...clause.values);
}

/** SQL fragment for a query that is not built from a clause list. Empty when the flag is off. */
export function metaTenantSql(column: string, index: number, values: unknown[]): { sql: string; index: number } {
  const clause = metaTenantClause(readMetaTenantScope(), column, index);
  if (!clause.text) return { sql: '', index };
  values.push(...clause.values);
  return { sql: ` AND ${clause.text}`, index: clause.nextIndex };
}
