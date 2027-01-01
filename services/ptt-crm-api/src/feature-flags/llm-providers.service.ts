import { BadRequestException, ForbiddenException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { MetaPrincipal, MetaPrincipalService } from '../meta-agent/meta-principal.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';

const TASKS = ['content_caption', 'content_reels', 'content_variants'] as const;
const PROVIDERS = ['anthropic', 'openai', 'gemini', 'xai'] as const;
const KEYS: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  xai: 'XAI_API_KEY',
};

export type LlmSelectionWrite = {
  task_name?: string;
  provider?: string;
  model?: string;
  fallback_enabled?: boolean;
  fallback_providers?: string[];
  reason?: string;
  typed_confirmation?: string;
};

@Injectable()
export class LlmProvidersService implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly principals: MetaPrincipalService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  private async access(staff: StaffJwtPayload | undefined): Promise<{ principal: MetaPrincipal; canWrite: boolean }> {
    const principal = await this.principals.resolve(staff);
    const me = staff ? await this.staffAuth.me(staff) : { caps: [] as Array<{ section: string; action: string }> };
    const ceoConfigure = this.staffAuth.hasCap(me.caps ?? [], 'ceo_command', 'configure');
    const canWrite = principal.roles.includes('admin_tenant') && ceoConfigure;
    const canRead =
      principal.roles.includes('admin_tenant') || principal.caps.has('meta_agent_settings:view') || canWrite;
    if (!canRead) throw new ForbiddenException({ error: 'feature_flags_forbidden' });
    return { principal, canWrite };
  }

  private async withTenant<T>(tenantId: string, fn: (client: { query: Pool['query'] }) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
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
  }

  async list(staff: StaffJwtPayload | undefined): Promise<Record<string, unknown>> {
    const { principal, canWrite } = await this.access(staff);
    const data = await this.withTenant(principal.tenantId, async (client) => {
      const prices = await client.query(
        `SELECT DISTINCT ON (provider, model) provider, model, input_usd_per_million, output_usd_per_million, effective_on
         FROM llm_model_prices
         WHERE effective_on <= CURRENT_DATE
         ORDER BY provider, model, effective_on DESC`,
      );
      const rows = await client.query(
        `SELECT scope, task_name, provider, model, fallback_enabled, fallback_providers, last_reason, updated_at
         FROM llm_provider_selections
         WHERE tenant_id = $1::uuid
         ORDER BY scope, task_name NULLS FIRST`,
        [principal.tenantId],
      );
      return { models: prices.rows, selections: rows.rows };
    });
    const keys: Record<string, boolean> = {};
    for (const provider of PROVIDERS) keys[provider] = Boolean((process.env[KEYS[provider]] ?? '').trim());
    const defaultTenant = (process.env.PTT_META_AGENT_DEFAULT_TENANT_ID ?? '').trim();
    const writable = canWrite && Boolean(defaultTenant) && defaultTenant === principal.tenantId;
    return { ...data, keys, can_write: writable, tasks: TASKS };
  }

  async write(staff: StaffJwtPayload | undefined, body: LlmSelectionWrite): Promise<Record<string, unknown>> {
    const { principal, canWrite } = await this.access(staff);
    if (!canWrite) throw new ForbiddenException({ error: 'feature_flags_write_forbidden' });
    const defaultTenant = (process.env.PTT_META_AGENT_DEFAULT_TENANT_ID ?? '').trim();
    if (!defaultTenant || defaultTenant !== principal.tenantId) {
      throw new ForbiddenException({ error: 'feature_flags_default_tenant_required' });
    }
    const task = String(body.task_name ?? '').trim();
    if (!TASKS.includes(task as (typeof TASKS)[number])) throw new BadRequestException({ error: 'task_invalid' });
    const provider = String(body.provider ?? '').trim();
    const model = String(body.model ?? '').trim();
    if (!PROVIDERS.includes(provider as (typeof PROVIDERS)[number])) throw new BadRequestException({ error: 'provider_invalid' });
    const reason = String(body.reason ?? '').trim();
    if (reason.length < 5) throw new BadRequestException({ error: 'reason_required' });
    if (String(body.typed_confirmation ?? '') !== task) throw new BadRequestException({ error: 'typed_confirmation_required' });
    const fallback: string[] = [];
    if (Array.isArray(body.fallback_providers)) {
      for (const item of body.fallback_providers) {
        const name = String(item);
        if (PROVIDERS.includes(name as (typeof PROVIDERS)[number]) && name !== provider && !fallback.includes(name)) {
          fallback.push(name);
        }
      }
    }
    const fallbackEnabled = body.fallback_enabled === true;
    await this.withTenant(principal.tenantId, async (client) => {
      const priced = await client.query(
        `SELECT 1 FROM llm_model_prices
         WHERE provider = $1 AND model = $2 AND effective_on <= CURRENT_DATE
         LIMIT 1`,
        [provider, model],
      );
      if (!priced.rowCount) throw new BadRequestException({ error: 'model_price_missing' });
      const previous = await client.query(
        `SELECT provider, model, fallback_enabled, fallback_providers
         FROM llm_provider_selections
         WHERE tenant_id = $1::uuid AND scope = 'tenant' AND task_name = $2`,
        [principal.tenantId, task],
      );
      await client.query(
        `INSERT INTO llm_provider_selections
           (tenant_id, scope, task_name, provider, model, fallback_enabled, fallback_providers, updated_by, last_reason)
         VALUES ($1::uuid, 'tenant', $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, scope, COALESCE(task_name, ''))
         DO UPDATE SET provider = EXCLUDED.provider, model = EXCLUDED.model,
           fallback_enabled = EXCLUDED.fallback_enabled, fallback_providers = EXCLUDED.fallback_providers,
           updated_by = EXCLUDED.updated_by, updated_at = now(), last_reason = EXCLUDED.last_reason`,
        [principal.tenantId, task, provider, model, fallbackEnabled, fallback, staff?.sub ?? 'staff', reason],
      );
      await client.query(
        `INSERT INTO llm_provider_audit_log
           (tenant_id, task_name, action, old_state, new_state, actor_user_id, actor_email, reason, typed_confirmation)
         VALUES ($1::uuid, $2, 'selection_update', $3::jsonb, $4::jsonb, $5, $6, $7, $8)`,
        [
          principal.tenantId,
          task,
          JSON.stringify(previous.rows[0] ?? {}),
          JSON.stringify({ provider, model, fallback_enabled: fallbackEnabled, fallback_providers: fallback }),
          staff?.sub ?? 'staff',
          staff?.email ?? null,
          reason,
          task,
        ],
      );
    });
    return { ok: true };
  }
}
