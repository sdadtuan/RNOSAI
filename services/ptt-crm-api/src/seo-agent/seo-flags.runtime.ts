import { Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { installSeoFlagOverlay, removeSeoFlagOverlay, resolveSeoFlag, seoFlagTenant, SeoEffectiveFlag, SeoFlagOverlay } from './seo-flag-overlay';

export const SEO_FLAG_TTL_MS = 30_000;
const REFRESH_MS = 15_000;
const ERROR_RETRY_MS = 5_000;

export type SeoFlagStore = 'ready' | 'no_tenant' | 'no_table' | 'error';

export async function withSeoFlagTenant<T>(pool: Pool, tenantId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function seoFlagStoreReady(client: { query: PoolClient['query'] }): Promise<boolean> {
  const found = await client.query(
    `SELECT to_regclass('public.feature_flag_states') IS NOT NULL AND to_regclass('public.feature_flag_audit_log') IS NOT NULL AS ok`,
  );
  return found.rows[0]?.ok === true;
}

/** Same row choice as ptt_meta.feature_flag_runtime.pg_flag_reader. */
export const SEO_FLAG_ROWS_SQL = `SELECT DISTINCT ON (flag_name) flag_name, enabled, updated_by, updated_at, last_reason
    FROM feature_flag_states
   WHERE tenant_id = $1::uuid AND flag_name LIKE 'SEO\\_%'
   ORDER BY flag_name, CASE scope WHEN 'tenant' THEN 0 ELSE 1 END`;

/** Keeps SEO flags in memory for synchronous readers in the API and the worker. */
@Injectable()
export class SeoFlagsRuntimeService implements OnModuleInit, OnModuleDestroy, SeoFlagOverlay {
  private readonly logger = new Logger(SeoFlagsRuntimeService.name);
  private pool: Pool | null = null;
  private timer: NodeJS.Timeout | null = null;
  private loading: Promise<void> | null = null;
  private state: { at: number; store: SeoFlagStore; rows: Map<string, boolean> } | null = null;

  constructor(private readonly config: AppConfigService) {}

  async onModuleInit(): Promise<void> {
    installSeoFlagOverlay(this);
    if (!seoFlagTenant()) return;
    await this.refresh();
    this.timer = setInterval(() => void this.reload(), REFRESH_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    removeSeoFlagOverlay(this);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    void this.pool?.end();
    this.pool = null;
  }

  get db(): Pool {
    if (!this.pool) {
      this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 3, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
      this.pool.on('error', () => this.logger.warn('SEO flag connection error'));
    }
    return this.pool;
  }

  effective(name: string): SeoEffectiveFlag {
    if (!seoFlagTenant()) return resolveSeoFlag(process.env[name], null);
    const state = this.state;
    const age = state ? Date.now() - state.at : Infinity;
    if (age > REFRESH_MS) void this.refresh();
    if (!state || age > SEO_FLAG_TTL_MS || state.store === 'error') return resolveSeoFlag(process.env[name], null, true);
    return resolveSeoFlag(process.env[name], state.rows.get(name));
  }

  refresh(): Promise<void> {
    const state = this.state;
    if (state && Date.now() - state.at < (state.store === 'error' ? ERROR_RETRY_MS : REFRESH_MS)) return Promise.resolve();
    return this.reload();
  }

  /** Drops any read that started before a write. */
  async invalidate(): Promise<void> {
    if (this.loading) await this.loading;
    await this.reload();
  }

  private reload(): Promise<void> {
    if (!this.loading) this.loading = this.load().finally(() => { this.loading = null; });
    return this.loading;
  }

  private async load(): Promise<void> {
    const tenant = seoFlagTenant();
    const rows = new Map<string, boolean>();
    let store: SeoFlagStore = 'no_tenant';
    if (tenant) {
      try {
        store = await withSeoFlagTenant(this.db, tenant, async (client) => {
          if (!(await seoFlagStoreReady(client))) return 'no_table' as const;
          const found = await client.query(SEO_FLAG_ROWS_SQL, [tenant]);
          for (const row of found.rows) rows.set(String(row.flag_name), row.enabled === true);
          return 'ready' as const;
        });
      } catch (error) {
        rows.clear();
        store = 'error';
        this.logger.warn(`SEO flags unavailable (${(error as { code?: string }).code ?? 'error'})`);
      }
    }
    this.state = { at: Date.now(), store, rows };
  }
}

@Module({ providers: [SeoFlagsRuntimeService], exports: [SeoFlagsRuntimeService] })
export class SeoFlagsRuntimeModule {}
