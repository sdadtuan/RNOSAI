import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AsyncLocalStorage } from 'async_hooks';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { envFlagDecision, installFlagOverlay, type FlagSource } from './feature-flag-overlay';

const TTL_MS = 30_000;

type CacheRow = { at: number; enabled: boolean | null; error: boolean };

@Injectable()
export class FeatureFlagsRuntimeService implements OnModuleInit, OnModuleDestroy {
  private pool: Pool | null = null;
  private readonly cache = new Map<string, CacheRow>();
  private readonly primedAt = new Map<string, number>();
  private readonly als = new AsyncLocalStorage<{ tenantId: string }>();

  constructor(private readonly config: AppConfigService) {}

  onModuleInit(): void {
    installFlagOverlay({ enabled: (name) => this.effectiveSync(name).enabled });
  }

  onModuleDestroy(): void {
    installFlagOverlay(null);
    void this.pool?.end();
    this.pool = null;
  }

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  runWithTenant<T>(tenantId: string, fn: () => T): T {
    return this.als.run({ tenantId }, fn);
  }

  currentTenant(): string | null {
    return this.als.getStore()?.tenantId ?? null;
  }

  enterTenant(tenantId: string): void {
    this.als.enterWith({ tenantId });
  }

  invalidate(tenantId?: string): void {
    if (!tenantId) {
      this.cache.clear();
      this.primedAt.clear();
      return;
    }
    this.primedAt.delete(tenantId);
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${tenantId}:`)) this.cache.delete(key);
    }
  }

  async tenantForClient(clientId: string): Promise<string> {
    const found = await this.db.query(`SELECT tenant_id::text AS tenant_id FROM clients WHERE id = $1::uuid`, [clientId]);
    return String((found.rows[0] as { tenant_id?: string } | undefined)?.tenant_id ?? '');
  }

  effectiveSync(name: string, env: NodeJS.ProcessEnv = process.env): { enabled: boolean; source: FlagSource } {
    const decision = envFlagDecision(env[name]);
    if (decision === 'locked_off') return { enabled: false, source: 'env_locked_off' };
    if (decision === 'on') return { enabled: true, source: 'env_override' };
    const tenantId = this.currentTenant();
    if (!tenantId) return { enabled: false, source: 'default_off' };
    const hit = this.cache.get(`${tenantId}:${name}`);
    if (!hit || Date.now() - hit.at > TTL_MS || hit.error || hit.enabled === null) {
      return { enabled: false, source: 'default_off' };
    }
    return { enabled: hit.enabled, source: 'db' };
  }

  async primeTenant(tenantId: string): Promise<void> {
    const primed = this.primedAt.get(tenantId);
    if (primed && Date.now() - primed <= TTL_MS) return;
    try {
      const client = await this.db.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        const exists = await client.query(`SELECT to_regclass('public.feature_flag_states') IS NOT NULL AS ok`);
        if (!exists.rows[0]?.ok) {
          await client.query('ROLLBACK');
          this.replaceTenantFlags(tenantId, []);
          return;
        }
        const rows = await client.query(
          `SELECT DISTINCT ON (flag_name) flag_name, enabled
             FROM feature_flag_states
            WHERE tenant_id = $1::uuid
            ORDER BY flag_name, CASE scope WHEN 'tenant' THEN 0 ELSE 1 END`,
          [tenantId],
        );
        await client.query('COMMIT');
        this.replaceTenantFlags(tenantId, rows.rows as Array<{ flag_name: string; enabled: boolean }>);
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw error;
      } finally {
        client.release();
      }
    } catch {
      this.invalidate(tenantId);
    }
  }

  private replaceTenantFlags(tenantId: string, rows: Array<{ flag_name: string; enabled: boolean }>): void {
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${tenantId}:`)) this.cache.delete(key);
    }
    const now = Date.now();
    for (const row of rows) {
      this.cache.set(`${tenantId}:${row.flag_name}`, { at: now, enabled: Boolean(row.enabled), error: false });
    }
    this.primedAt.set(tenantId, now);
  }
}
