import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfigService } from '../config/app-config.service';
import { AI_ORCH_DDL } from './ai-orchestrator.ddl';
import { optionalPromoteStep } from '../leads-contract/contract-promote-pg.util';
import { upsertImplProjectOnContractApprove } from '../leads-contract/impl-project-pg.util';
import { seedPostOnboardLifecycleTasks } from '../leads-contract/lifecycle-tasks-seed-pg.util';
import { ensureOfficialMarketingPlanOnApprove } from '../marketing-plans/stamp-official-marketing-plan-gate.pg.util';
import { DEFAULT_AI_ORCH_SETTINGS, normalizeAiMode, normalizeStageModes } from './ai-mode.util';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_ORCH_MODEL,
  normalizeModelName,
  normalizeProvider,
  normalizeStageProviders,
} from './ai-provider.util';
import { calcPayable } from '../proposals/quote-money.util';
import { normalizeFailover, normalizeHealth, type FailoverEntry, type ProviderHealthMap } from './ai-failover.util';
import { decryptAccessToken, encryptAccessToken, vaultConfigured } from '../agency/token-vault.util';
import type { QuoteCatalogItem } from './ai-standard-chain.util';
import {
  AI_LEGACY_STEP_KEYS,
  AI_STEP_KEYS,
  AI_STEP_STAGE,
  type AiDealOverride,
  type AiMode,
  type AiOrchSettings,
  type AiRunEventRow,
  type AiRunRow,
  type AiRunStatus,
  type AiStepKey,
  type AiStepRow,
  type AiStepStatus,
} from './ai-orchestrator.types';

function iso(v: unknown): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function obj(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
    } catch {
      return {};
    }
  }
  return {};
}

function strArr(v: unknown, fallback: string[]): string[] {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : null;
  if (!Array.isArray(arr)) return fallback;
  const out = arr.map((x) => String(x ?? '').trim()).filter(Boolean);
  return out.length ? out : fallback;
}

function mapRun(r: Record<string, unknown>): AiRunRow {
  return {
    id: Number(r.id),
    lead_id: Number(r.lead_id),
    status: String(r.status) as AiRunStatus,
    current_step: (r.current_step ? String(r.current_step) : null) as AiStepKey | null,
    approval_policy: String(r.approval_policy ?? 'ceo_only'),
    modes_json: obj(r.modes_json) as Record<string, AiMode>,
    context_json: obj(r.context_json),
    handoff_code: (r.handoff_code as string) ?? null,
    handoff_reason: (r.handoff_reason as string) ?? null,
    ceo_decision: (r.ceo_decision as string) ?? null,
    ceo_decision_by: (r.ceo_decision_by as string) ?? null,
    ceo_decision_at: iso(r.ceo_decision_at),
    ceo_decision_notes: (r.ceo_decision_notes as string) ?? null,
    final_decision: (r.final_decision as string) ?? null,
    final_decision_by: (r.final_decision_by as string) ?? null,
    final_decision_at: iso(r.final_decision_at),
    final_decision_notes: (r.final_decision_notes as string) ?? null,
    created_by: String(r.created_by ?? ''),
    created_at: iso(r.created_at) ?? '',
    updated_at: iso(r.updated_at) ?? '',
    completed_at: iso(r.completed_at),
  };
}

function mapStep(r: Record<string, unknown>): AiStepRow {
  return {
    id: Number(r.id),
    run_id: Number(r.run_id),
    step_key: String(r.step_key) as AiStepKey,
    stage: (r.stage ? String(r.stage) : null) as AiStepRow['stage'],
    mode: normalizeAiMode(r.mode),
    status: String(r.status) as AiStepStatus,
    output_json: obj(r.output_json),
    handoff_code: (r.handoff_code as string) ?? null,
    handoff_reason: (r.handoff_reason as string) ?? null,
    error_text: (r.error_text as string) ?? null,
    attempts: Number(r.attempts ?? 0),
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    updated_at: iso(r.updated_at) ?? '',
  };
}

@Injectable()
export class AiOrchestratorRepository implements OnModuleDestroy {
  private pool: Pool | null = null;
  private schemaReady: Promise<void> | null = null;

  constructor(private readonly config: AppConfigService) {}

  private get db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 4 });
    return this.pool;
  }

  onModuleDestroy(): void {
    void this.pool?.end();
    this.pool = null;
  }

  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.db.query(AI_ORCH_DDL).then(() => undefined);
      this.schemaReady.catch(() => {
        this.schemaReady = null;
      });
    }
    await this.schemaReady;
  }

  // ---------- settings ----------
  async getSettings(): Promise<AiOrchSettings> {
    await this.ensureSchema();
    const r = await this.db.query('SELECT * FROM crm_ai_orch_settings WHERE id = 1');
    const row = r.rows[0] as Record<string, unknown> | undefined;
    if (!row) return { ...DEFAULT_AI_ORCH_SETTINGS };
    return {
      global_mode: normalizeAiMode(row.global_mode) ?? 'manual',
      stage_modes: normalizeStageModes(row.stage_modes_json),
      value_threshold_vnd: Number(row.value_threshold_vnd ?? DEFAULT_AI_ORCH_SETTINGS.value_threshold_vnd),
      trigger_statuses: strArr(row.trigger_statuses_json, DEFAULT_AI_ORCH_SETTINGS.trigger_statuses),
      final_reviewer_positions: strArr(row.final_reviewer_positions_json, DEFAULT_AI_ORCH_SETTINGS.final_reviewer_positions),
      llm_provider: normalizeProvider(row.llm_provider) ?? 'openai',
      stage_providers: normalizeStageProviders(row.stage_providers_json),
      openai_model: normalizeModelName(row.openai_model, DEFAULT_OPENAI_ORCH_MODEL),
      gemini_model: normalizeModelName(row.gemini_model, DEFAULT_GEMINI_MODEL),
      gemini_fallback_openai: row.gemini_fallback_openai === true,
      custom_base_url: String(row.custom_base_url ?? ''),
      custom_model: String(row.custom_model ?? ''),
      custom_fallback_openai: row.custom_fallback_openai === true,
      provider_failover: normalizeFailover(row.provider_failover_json),
      updated_by: String(row.updated_by ?? ''),
      updated_at: iso(row.updated_at),
    };
  }

  async saveSettings(s: Omit<AiOrchSettings, 'updated_at'>): Promise<AiOrchSettings> {
    await this.ensureSchema();
    await this.db.query(
      `INSERT INTO crm_ai_orch_settings (id, global_mode, stage_modes_json, value_threshold_vnd, trigger_statuses_json, final_reviewer_positions_json, updated_by, updated_at,
         llm_provider, stage_providers_json, openai_model, gemini_model, gemini_fallback_openai,
         custom_base_url, custom_model, custom_fallback_openai)
       VALUES (1, $1, $2, $3, $4, $5, $6, NOW(), $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (id) DO UPDATE SET global_mode = EXCLUDED.global_mode, stage_modes_json = EXCLUDED.stage_modes_json,
         value_threshold_vnd = EXCLUDED.value_threshold_vnd, trigger_statuses_json = EXCLUDED.trigger_statuses_json,
         final_reviewer_positions_json = EXCLUDED.final_reviewer_positions_json, updated_by = EXCLUDED.updated_by, updated_at = NOW(),
         llm_provider = EXCLUDED.llm_provider, stage_providers_json = EXCLUDED.stage_providers_json, openai_model = EXCLUDED.openai_model,
         gemini_model = EXCLUDED.gemini_model, gemini_fallback_openai = EXCLUDED.gemini_fallback_openai,
         custom_base_url = EXCLUDED.custom_base_url, custom_model = EXCLUDED.custom_model,
         custom_fallback_openai = EXCLUDED.custom_fallback_openai`,
      [
        s.global_mode,
        JSON.stringify(s.stage_modes ?? {}),
        Math.max(0, Math.round(Number(s.value_threshold_vnd) || 0)),
        JSON.stringify(s.trigger_statuses),
        JSON.stringify(s.final_reviewer_positions),
        s.updated_by,
        s.llm_provider ?? 'openai',
        JSON.stringify(s.stage_providers ?? {}),
        normalizeModelName(s.openai_model, DEFAULT_OPENAI_ORCH_MODEL),
        normalizeModelName(s.gemini_model, DEFAULT_GEMINI_MODEL),
        s.gemini_fallback_openai === true,
        String(s.custom_base_url ?? '').slice(0, 300),
        String(s.custom_model ?? '').slice(0, 120),
        s.custom_fallback_openai === true,
      ],
    );
    return this.getSettings();
  }

  // ---------- Gemini key (encrypted with the repo token vault, AES-256-GCM, PTT_TOKEN_VAULT_KEY) ----------
  vaultAvailable(): boolean {
    return vaultConfigured();
  }

  async geminiKeyMeta(): Promise<{ db_present: boolean; last4: string; updated_by: string; updated_at: string | null }> {
    await this.ensureSchema();
    const r = await this.db.query(
      'SELECT (gemini_api_key_enc IS NOT NULL) AS present, gemini_key_last4, gemini_key_updated_by, gemini_key_updated_at FROM crm_ai_orch_settings WHERE id = 1',
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    return {
      db_present: row?.present === true,
      last4: String(row?.gemini_key_last4 ?? ''),
      updated_by: String(row?.gemini_key_updated_by ?? ''),
      updated_at: iso(row?.gemini_key_updated_at),
    };
  }

  /** Decrypted Gemini key: DB first, then GEMINI_API_KEY env. Never expose via API. */
  async getGeminiKey(): Promise<{ key: string | null; source: 'db' | 'env' | null }> {
    await this.ensureSchema();
    const r = await this.db.query('SELECT gemini_api_key_enc FROM crm_ai_orch_settings WHERE id = 1');
    const blob = r.rows[0]?.gemini_api_key_enc as Buffer | null | undefined;
    if (blob && blob.length) {
      const key = decryptAccessToken(Buffer.isBuffer(blob) ? blob : Buffer.from(blob as unknown as Uint8Array));
      if (key) return { key, source: 'db' };
    }
    const env = (process.env.GEMINI_API_KEY ?? '').trim();
    return env ? { key: env, source: 'env' } : { key: null, source: null };
  }

  async setGeminiKey(plain: string, actor: string): Promise<void> {
    await this.ensureSchema();
    const enc = encryptAccessToken(plain);
    await this.db.query(
      `INSERT INTO crm_ai_orch_settings (id, gemini_api_key_enc, gemini_key_last4, gemini_key_updated_by, gemini_key_updated_at)
       VALUES (1, $1, $2, $3, NOW())
       ON CONFLICT (id) DO UPDATE SET gemini_api_key_enc = EXCLUDED.gemini_api_key_enc, gemini_key_last4 = EXCLUDED.gemini_key_last4,
         gemini_key_updated_by = EXCLUDED.gemini_key_updated_by, gemini_key_updated_at = NOW()`,
      [enc, plain.trim().slice(-4), actor],
    );
  }

  async clearGeminiKey(actor: string): Promise<void> {
    await this.ensureSchema();
    await this.db.query(
      `UPDATE crm_ai_orch_settings SET gemini_api_key_enc = NULL, gemini_key_last4 = '', gemini_key_updated_by = $1, gemini_key_updated_at = NOW() WHERE id = 1`,
      [actor],
    );
  }

  // ---------- "AI khác" key (encrypted with the repo token vault) ----------
  async customKeyMeta(): Promise<{ db_present: boolean; last4: string; updated_by: string; updated_at: string | null }> {
    await this.ensureSchema();
    const r = await this.db.query(
      'SELECT (custom_api_key_enc IS NOT NULL) AS present, custom_key_last4, custom_key_updated_by, custom_key_updated_at FROM crm_ai_orch_settings WHERE id = 1',
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    return {
      db_present: row?.present === true,
      last4: String(row?.custom_key_last4 ?? ''),
      updated_by: String(row?.custom_key_updated_by ?? ''),
      updated_at: iso(row?.custom_key_updated_at),
    };
  }

  /** Decrypted "AI khác" key. Never expose via API. */
  async getCustomKey(): Promise<string | null> {
    await this.ensureSchema();
    const r = await this.db.query('SELECT custom_api_key_enc FROM crm_ai_orch_settings WHERE id = 1');
    const blob = r.rows[0]?.custom_api_key_enc as Buffer | null | undefined;
    if (blob && blob.length) {
      return decryptAccessToken(Buffer.isBuffer(blob) ? blob : Buffer.from(blob as unknown as Uint8Array)) || null;
    }
    return null;
  }

  async setCustomKey(plain: string, actor: string): Promise<void> {
    await this.ensureSchema();
    const enc = encryptAccessToken(plain);
    await this.db.query(
      `INSERT INTO crm_ai_orch_settings (id, custom_api_key_enc, custom_key_last4, custom_key_updated_by, custom_key_updated_at)
       VALUES (1, $1, $2, $3, NOW())
       ON CONFLICT (id) DO UPDATE SET custom_api_key_enc = EXCLUDED.custom_api_key_enc, custom_key_last4 = EXCLUDED.custom_key_last4,
         custom_key_updated_by = EXCLUDED.custom_key_updated_by, custom_key_updated_at = NOW()`,
      [enc, plain.trim().slice(-4), actor],
    );
  }

  async clearCustomKey(actor: string): Promise<void> {
    await this.ensureSchema();
    await this.db.query(
      "UPDATE crm_ai_orch_settings SET custom_api_key_enc = NULL, custom_key_last4 = '', custom_key_updated_by = $1, custom_key_updated_at = NOW() WHERE id = 1",
      [actor],
    );
  }

  // ---------- deal override ----------
  async getDealOverride(leadId: number): Promise<AiDealOverride | null> {
    await this.ensureSchema();
    const r = await this.db.query('SELECT * FROM crm_ai_orch_deal_overrides WHERE lead_id = $1', [leadId]);
    const row = r.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      lead_id: Number(row.lead_id),
      mode: normalizeAiMode(row.mode),
      stage_modes: normalizeStageModes(row.stage_modes_json),
      updated_by: String(row.updated_by ?? ''),
      updated_at: iso(row.updated_at),
    };
  }

  async saveDealOverride(o: Omit<AiDealOverride, 'updated_at'>): Promise<AiDealOverride | null> {
    await this.ensureSchema();
    const empty = !o.mode && !Object.keys(o.stage_modes ?? {}).length;
    if (empty) {
      await this.db.query('DELETE FROM crm_ai_orch_deal_overrides WHERE lead_id = $1', [o.lead_id]);
      return null;
    }
    await this.db.query(
      `INSERT INTO crm_ai_orch_deal_overrides (lead_id, mode, stage_modes_json, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (lead_id) DO UPDATE SET mode = EXCLUDED.mode, stage_modes_json = EXCLUDED.stage_modes_json,
         updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [o.lead_id, o.mode, JSON.stringify(o.stage_modes ?? {}), o.updated_by],
    );
    return this.getDealOverride(o.lead_id);
  }

  // ---------- runs ----------
  async createRun(input: {
    leadId: number;
    policy: string;
    modes: Record<string, AiMode>;
    createdBy: string;
    context?: Record<string, unknown>;
  }): Promise<AiRunRow | null> {
    await this.ensureSchema();
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const ins = await client.query(
        `INSERT INTO crm_ai_orch_runs (lead_id, status, current_step, approval_policy, modes_json, context_json, created_by)
         VALUES ($1, 'running', 'brief', $2, $3, $4, $5)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [input.leadId, input.policy, JSON.stringify(input.modes), JSON.stringify(input.context ?? {}), input.createdBy],
      );
      const row = ins.rows[0] as Record<string, unknown> | undefined;
      if (!row) {
        await client.query('ROLLBACK');
        return null;
      }
      const runId = Number(row.id);
      let seq = 0;
      for (const key of AI_STEP_KEYS) {
        seq += 1;
        await client.query(
          `INSERT INTO crm_ai_orch_steps (run_id, step_key, seq, stage, mode, status) VALUES ($1, $2, $3, $4, $5, 'pending')`,
          [runId, key, seq, AI_STEP_STAGE[key], input.modes[key] ?? null],
        );
      }
      await client.query('COMMIT');
      return mapRun(row);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async getRun(runId: number): Promise<AiRunRow | null> {
    await this.ensureSchema();
    const r = await this.db.query('SELECT * FROM crm_ai_orch_runs WHERE id = $1', [runId]);
    return r.rows[0] ? mapRun(r.rows[0]) : null;
  }

  async getLatestRunForLead(leadId: number): Promise<AiRunRow | null> {
    await this.ensureSchema();
    const r = await this.db.query('SELECT * FROM crm_ai_orch_runs WHERE lead_id = $1 ORDER BY id DESC LIMIT 1', [leadId]);
    return r.rows[0] ? mapRun(r.rows[0]) : null;
  }

  async getActiveRunForLead(leadId: number): Promise<AiRunRow | null> {
    await this.ensureSchema();
    const r = await this.db.query(
      `SELECT * FROM crm_ai_orch_runs WHERE lead_id = $1 AND status NOT IN ('completed','cancelled') ORDER BY id DESC LIMIT 1`,
      [leadId],
    );
    return r.rows[0] ? mapRun(r.rows[0]) : null;
  }

  async listRuns(opts: { statuses?: string[]; limit?: number }): Promise<Array<AiRunRow & { lead_name: string }>> {
    await this.ensureSchema();
    const params: unknown[] = [];
    let where = '';
    if (opts.statuses?.length) {
      params.push(opts.statuses);
      where = 'WHERE r.status = ANY($1)';
    }
    params.push(Math.min(200, Math.max(1, opts.limit ?? 50)));
    const r = await this.db.query(
      `SELECT r.*, COALESCE(l.full_name, '') AS lead_name
         FROM crm_ai_orch_runs r
         LEFT JOIN crm_leads l ON l.sqlite_lead_id = r.lead_id
         ${where}
        ORDER BY r.updated_at DESC
        LIMIT $${params.length}`,
      params,
    );
    return r.rows.map((row: Record<string, unknown>) => ({ ...mapRun(row), lead_name: String(row.lead_name ?? '') }));
  }

  async patchRun(
    runId: number,
    patch: Partial<{
      status: AiRunStatus;
      current_step: AiStepKey | null;
      handoff_code: string | null;
      handoff_reason: string | null;
      ceo_decision: string | null;
      ceo_decision_by: string | null;
      ceo_decision_notes: string | null;
      final_decision: string | null;
      final_decision_by: string | null;
      final_decision_notes: string | null;
      next_tick_at: Date;
      completed: boolean;
    }>,
    contextMerge?: Record<string, unknown>,
  ): Promise<AiRunRow | null> {
    const sets: string[] = ['updated_at = NOW()'];
    const params: unknown[] = [];
    const add = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    for (const k of ['status', 'current_step', 'handoff_code', 'handoff_reason', 'ceo_decision', 'ceo_decision_by', 'ceo_decision_notes', 'final_decision', 'final_decision_by', 'final_decision_notes', 'next_tick_at'] as const) {
      if (k in patch) add(k, (patch as Record<string, unknown>)[k]);
    }
    if ('ceo_decision' in patch) sets.push('ceo_decision_at = NOW()');
    if ('final_decision' in patch) sets.push('final_decision_at = NOW()');
    if (patch.completed) sets.push('completed_at = NOW()');
    if (contextMerge && Object.keys(contextMerge).length) {
      params.push(JSON.stringify(contextMerge));
      sets.push(`context_json = context_json || $${params.length}::jsonb`);
    }
    params.push(runId);
    const r = await this.db.query(
      `UPDATE crm_ai_orch_runs SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    return r.rows[0] ? mapRun(r.rows[0]) : null;
  }

  /** Claim runnable runs (status=running, due) with a short lease so parallel workers never double-process. */
  async claimDueRuns(limit: number, leaseSeconds: number): Promise<number[]> {
    await this.ensureSchema();
    const r = await this.db.query(
      `UPDATE crm_ai_orch_runs SET lease_until = NOW() + ($2 || ' seconds')::interval
        WHERE id IN (
          SELECT id FROM crm_ai_orch_runs
           WHERE status = 'running' AND next_tick_at <= NOW()
             AND (lease_until IS NULL OR lease_until < NOW())
           ORDER BY next_tick_at
           LIMIT $1
           FOR UPDATE SKIP LOCKED)
        RETURNING id`,
      [limit, String(leaseSeconds)],
    );
    return r.rows.map((x: { id: string | number }) => Number(x.id));
  }

  async releaseLease(runId: number): Promise<void> {
    await this.db.query('UPDATE crm_ai_orch_runs SET lease_until = NULL WHERE id = $1', [runId]);
  }

  // ---------- steps ----------
  async listSteps(runId: number): Promise<AiStepRow[]> {
    const r = await this.db.query('SELECT * FROM crm_ai_orch_steps WHERE run_id = $1 ORDER BY seq', [runId]);
    return r.rows.map(mapStep);
  }

  async getStep(runId: number, key: AiStepKey): Promise<AiStepRow | null> {
    const r = await this.db.query('SELECT * FROM crm_ai_orch_steps WHERE run_id = $1 AND step_key = $2', [runId, key]);
    return r.rows[0] ? mapStep(r.rows[0]) : null;
  }

  async patchStep(
    runId: number,
    key: AiStepKey,
    patch: Partial<{
      status: AiStepStatus;
      output: Record<string, unknown>;
      handoff_code: string | null;
      handoff_reason: string | null;
      error_text: string | null;
      incAttempt: boolean;
      started: boolean;
      finished: boolean;
    }>,
  ): Promise<void> {
    const sets: string[] = ['updated_at = NOW()'];
    const params: unknown[] = [];
    const add = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    if (patch.status) add('status', patch.status);
    if ('handoff_code' in patch) add('handoff_code', patch.handoff_code);
    if ('handoff_reason' in patch) add('handoff_reason', patch.handoff_reason);
    if ('error_text' in patch) add('error_text', patch.error_text);
    if (patch.output) {
      params.push(JSON.stringify(patch.output));
      sets.push(`output_json = output_json || $${params.length}::jsonb`);
    }
    if (patch.incAttempt) sets.push('attempts = attempts + 1');
    if (patch.started) sets.push('started_at = COALESCE(started_at, NOW())');
    if (patch.finished) sets.push('finished_at = NOW()');
    params.push(runId, key);
    await this.db.query(
      `UPDATE crm_ai_orch_steps SET ${sets.join(', ')} WHERE run_id = $${params.length - 1} AND step_key = $${params.length}`,
      params,
    );
  }

  // ---------- events ----------
  async addEvent(runId: number, kind: string, actor: string, message: string, data: Record<string, unknown> = {}): Promise<void> {
    await this.db
      .query('INSERT INTO crm_ai_orch_events (run_id, kind, actor, message, data_json) VALUES ($1, $2, $3, $4, $5)', [
        runId,
        kind,
        actor,
        message.slice(0, 4000),
        JSON.stringify(data),
      ])
      .catch(() => undefined);
  }

  async listEvents(runId: number, limit = 100): Promise<AiRunEventRow[]> {
    const r = await this.db.query('SELECT * FROM crm_ai_orch_events WHERE run_id = $1 ORDER BY id DESC LIMIT $2', [runId, limit]);
    return r.rows.map((row: Record<string, unknown>) => ({
      id: Number(row.id),
      run_id: Number(row.run_id),
      kind: String(row.kind),
      actor: String(row.actor ?? ''),
      message: String(row.message ?? ''),
      data_json: obj(row.data_json),
      created_at: iso(row.created_at) ?? '',
    }));
  }

  // ---------- CRM context reads (read-only) ----------
  async loadLeadContext(leadId: number): Promise<{ lead: Record<string, unknown> | null; presales: Record<string, unknown> | null }> {
    const l = await this.db.query('SELECT * FROM crm_leads WHERE sqlite_lead_id = $1 LIMIT 1', [leadId]);
    let presales: Record<string, unknown> | null = null;
    try {
      const p = await this.db.query('SELECT * FROM crm_lead_presales WHERE lead_id = $1 ORDER BY id DESC LIMIT 1', [leadId]);
      presales = (p.rows[0] as Record<string, unknown>) ?? null;
    } catch {
      presales = null;
    }
    return { lead: (l.rows[0] as Record<string, unknown>) ?? null, presales };
  }

  /** Raw sources for the AI Triển khai project context (lead, presales quote sheet, latest AI run brief/solution, official plan). */
  async loadImplProjectContextSource(leadId: number): Promise<{
    lead: Record<string, unknown> | null;
    presales: Record<string, unknown> | null;
    runContext: Record<string, unknown> | null;
    plan: Record<string, unknown> | null;
  }> {
    const safe = async (sql: string, params: unknown[]) => {
      try {
        const r = await this.db.query(sql, params);
        return (r.rows[0] as Record<string, unknown>) ?? null;
      } catch {
        return null;
      }
    };
    const lead = await safe('SELECT full_name, company_name, need, meta_json FROM crm_leads WHERE sqlite_lead_id = $1 LIMIT 1', [leadId]);
    const presales = await safe('SELECT id, quote_sheet, draft_marketing_plan_id FROM crm_lead_presales WHERE lead_id = $1 ORDER BY id DESC LIMIT 1', [leadId]);
    const run = await safe('SELECT context_json FROM crm_ai_orch_runs WHERE lead_id = $1 ORDER BY id DESC LIMIT 1', [leadId]);
    const plan = await safe(
      "SELECT id, name, objectives, north_star, mp_sections_json, strategy_framework_json, budget_planned_vnd FROM crm_marketing_plans WHERE lead_id = $1 ORDER BY CASE WHEN plan_kind = 'official' THEN 0 ELSE 1 END, id DESC LIMIT 1",
      [leadId],
    );
    const runCtx = run?.context_json;
    return {
      lead,
      presales,
      runContext: runCtx && typeof runCtx === 'object' ? (runCtx as Record<string, unknown>) : typeof runCtx === 'string' ? (JSON.parse(runCtx) as Record<string, unknown>) : null,
      plan,
    };
  }
  async ensureOfficialMarketingPlan(leadId: number, name: string): Promise<number | null> {
    const found = await this.db.query(
      `SELECT id FROM crm_marketing_plans WHERE lead_id = $1 AND plan_kind = 'official' ORDER BY id DESC LIMIT 1`,
      [leadId],
    );
    if (found.rows[0]) return Number(found.rows[0].id);
    const ins = await this.db.query(
      `INSERT INTO crm_marketing_plans (name, plan_kind, lead_id) VALUES ($1, 'official', $2)
       ON CONFLICT DO NOTHING RETURNING id`,
      [name.slice(0, 400), leadId],
    );
    if (ins.rows[0]) return Number(ins.rows[0].id);
    const again = await this.db.query(
      `SELECT id FROM crm_marketing_plans WHERE lead_id = $1 AND plan_kind = 'official' ORDER BY id DESC LIMIT 1`,
      [leadId],
    );
    return again.rows[0] ? Number(again.rows[0].id) : null;
  }

  async marketingPlanWorkflowStatus(planId: number): Promise<string | null> {
    const r = await this.db.query('SELECT mp_workflow_status FROM crm_marketing_plans WHERE id = $1', [planId]);
    return r.rows[0] ? String(r.rows[0].mp_workflow_status ?? 'draft') : null;
  }

  async contentItemStatuses(lifecycleId: number, itemIds: number[]): Promise<Record<number, string>> {
    if (!itemIds.length) return {};
    const r = await this.db.query(
      'SELECT id, status FROM cmkt_content_items WHERE lifecycle_id = $1 AND id = ANY($2)',
      [lifecycleId, itemIds],
    );
    const out: Record<number, string> = {};
    for (const row of r.rows as Array<{ id: number | string; status: string }>) out[Number(row.id)] = String(row.status);
    return out;
  }

  async withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect();
    try {
      return await fn(c);
    } finally {
      c.release();
    }
  }

  // ---------- Sales Discovery brief (submitted by Sales) ----------
  /** Latest Sales Discovery brief saved for the lead (answers_json.discovery_brief), plus session status. */
  async loadSalesDiscoveryBrief(leadId: number): Promise<{ brief: Record<string, unknown>; status: string; completed: boolean } | null> {
    try {
      const r = await this.db.query(
        "SELECT answers_json, status FROM crm_lead_intake_sessions WHERE lead_id = $1 AND answers_json ? 'discovery_brief' ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1",
        [leadId],
      );
      const row = r.rows[0] as { answers_json?: unknown; status?: string } | undefined;
      if (!row) return null;
      const answers = typeof row.answers_json === 'string' ? JSON.parse(row.answers_json) : row.answers_json;
      const brief = answers && typeof answers === 'object' ? (answers as Record<string, unknown>).discovery_brief : null;
      if (!brief || typeof brief !== 'object') return null;
      const status = String(row.status ?? '');
      return { brief: brief as Record<string, unknown>, status, completed: status === 'completed' };
    } catch {
      return null;
    }
  }

  /** Replace a step output entirely (used to clear retry markers). */
  async setStepOutput(runId: number, key: AiStepKey, output: Record<string, unknown>): Promise<void> {
    await this.db.query('UPDATE crm_ai_orch_steps SET output_json = $3::jsonb, updated_at = NOW() WHERE run_id = $1 AND step_key = $2', [
      runId,
      key,
      JSON.stringify(output ?? {}),
    ]);
  }

  /** Refresh the per-step mode snapshot of a run. */
  async setRunModes(runId: number, modes: Record<string, AiMode>): Promise<void> {
    await this.db.query('UPDATE crm_ai_orch_runs SET modes_json = $2::jsonb, updated_at = NOW() WHERE id = $1', [runId, JSON.stringify(modes)]);
  }

  // ---------- provider failover + health ----------
  async saveFailover(list: FailoverEntry[]): Promise<void> {
    await this.ensureSchema();
    await this.db.query(
      'INSERT INTO crm_ai_orch_settings (id, provider_failover_json) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET provider_failover_json = EXCLUDED.provider_failover_json, updated_at = NOW()',
      [JSON.stringify(list)],
    );
  }

  async getProviderHealth(): Promise<ProviderHealthMap> {
    await this.ensureSchema();
    const r = await this.db.query('SELECT provider_health_json FROM crm_ai_orch_settings WHERE id = 1');
    return normalizeHealth(r.rows[0]?.provider_health_json);
  }

  async saveProviderHealth(h: ProviderHealthMap): Promise<void> {
    await this.ensureSchema();
    await this.db.query(
      'INSERT INTO crm_ai_orch_settings (id, provider_health_json) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET provider_health_json = EXCLUDED.provider_health_json',
      [JSON.stringify(h ?? {})],
    );
  }

  // ---------- price-list lookup for AI draft quotes (read-only) ----------
  async listLibraryGroups(): Promise<Array<{ code: string; name: string }>> {
    const r = await this.db.query('SELECT upper(trim(code)) AS code, name FROM crm_service_groups WHERE is_active');
    return r.rows.map((x: Record<string, unknown>) => ({ code: String(x.code), name: String(x.name ?? x.code) }));
  }

  async findLibraryItemsByIds(ids: number[]): Promise<Array<{ id: number; code: string; task: string; unit: string; default_qty: number; group_code: string }>> {
    if (!ids.length) return [];
    const r = await this.db.query(
      `SELECT i.id, upper(trim(i.code)) AS code, i.task, i.unit, i.default_qty, i.phase_code, COALESCE(i.override_sell_price, i.default_sell_price) AS sell_price, upper(trim(g.code)) AS group_code
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id AND s.is_active
         JOIN crm_service_groups g ON g.id = s.group_id AND g.is_active
        WHERE i.is_active AND i.id = ANY($1::bigint[])`,
      [ids],
    );
    return r.rows.map((x: Record<string, unknown>) => ({ id: Number(x.id), code: String(x.code), task: String(x.task ?? ''), unit: String(x.unit ?? ''), default_qty: Number(x.default_qty ?? 1) || 1, phase_code: String(x.phase_code ?? ''), sell_price: Number(x.sell_price ?? 0) || 0, group_code: String(x.group_code) }));
  }

  async findLibraryItemsByCodes(codes: string[]): Promise<Array<{ id: number; code: string; task: string; unit: string; default_qty: number; group_code: string }>> {
    if (!codes.length) return [];
    const r = await this.db.query(
      `SELECT i.id, upper(trim(i.code)) AS code, i.task, i.unit, i.default_qty, i.phase_code, COALESCE(i.override_sell_price, i.default_sell_price) AS sell_price, upper(trim(g.code)) AS group_code
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id AND s.is_active
         JOIN crm_service_groups g ON g.id = s.group_id AND g.is_active
        WHERE i.is_active AND upper(trim(i.code)) = ANY($1::text[])`,
      [codes],
    );
    return r.rows.map((x: Record<string, unknown>) => ({ id: Number(x.id), code: String(x.code), task: String(x.task ?? ''), unit: String(x.unit ?? ''), default_qty: Number(x.default_qty ?? 1) || 1, phase_code: String(x.phase_code ?? ''), sell_price: Number(x.sell_price ?? 0) || 0, group_code: String(x.group_code) }));
  }

  /** Active, priced items from OTHER groups whose task/subtask/deliverable matches any keyword (short related list for the quote AI). */
  async listRelatedLibraryItems(keywords: string[], excludeGroups: string[], limit = 6): Promise<Array<{ id: number; code: string; task: string; unit: string; default_qty: number; phase_code: string; sell_price: number; group_code: string }>> {
    if (!keywords.length) return [];
    const pats = keywords.map((k) => '%' + k.toLowerCase() + '%');
    const res = await this.db.query(
      "SELECT i.id, upper(trim(i.code)) AS code, i.task, i.unit, i.default_qty, i.phase_code, COALESCE(i.override_sell_price, i.default_sell_price) AS sell_price, upper(trim(g.code)) AS group_code FROM crm_service_items i JOIN crm_services s ON s.id = i.service_id AND s.is_active JOIN crm_service_groups g ON g.id = s.group_id AND g.is_active WHERE i.is_active AND COALESCE(i.override_sell_price, i.default_sell_price) > 0 AND NOT (upper(trim(g.code)) = ANY($2::text[])) AND lower(concat_ws(' ', i.task, i.subtask, i.deliverable)) LIKE ANY($1::text[]) ORDER BY CASE WHEN upper(trim(g.code)) = 'CS' THEN 0 ELSE 1 END, g.code, i.sort_order, i.code LIMIT $3",
      [pats, excludeGroups.map((g) => g.toUpperCase()), limit],
    );
    return res.rows.map((x: Record<string, unknown>) => ({ id: Number(x.id), code: String(x.code), task: String(x.task ?? ''), unit: String(x.unit ?? ''), default_qty: Number(x.default_qty ?? 1) || 1, phase_code: String(x.phase_code ?? ''), sell_price: Number(x.sell_price ?? 0) || 0, group_code: String(x.group_code) }));
  }

  async listLibraryItemsByGroup(group: string): Promise<Array<{ id: number; code: string; task: string; unit: string; default_qty: number; group_code: string }>> {
    const r = await this.db.query(
      `SELECT i.id, upper(trim(i.code)) AS code, i.task, i.unit, i.default_qty, i.phase_code, COALESCE(i.override_sell_price, i.default_sell_price) AS sell_price, upper(trim(g.code)) AS group_code
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id AND s.is_active
         JOIN crm_service_groups g ON g.id = s.group_id AND g.is_active
        WHERE i.is_active AND upper(trim(g.code)) = $1
        ORDER BY i.sort_order, i.code`,
      [group.toUpperCase()],
    );
    return r.rows.map((x: Record<string, unknown>) => ({ id: Number(x.id), code: String(x.code), task: String(x.task ?? ''), unit: String(x.unit ?? ''), default_qty: Number(x.default_qty ?? 1) || 1, phase_code: String(x.phase_code ?? ''), sell_price: Number(x.sell_price ?? 0) || 0, group_code: String(x.group_code) }));
  }

  /**
   * Recompute quote totals from its lines with the CRM quote-money formula (calcPayable) and store them on the
   * working version + proposal header. Used because putLines does not refresh totals and the builder's
   * recalculate() refuses drafts whose header is incomplete.
   */
  async recalcQuoteHeaderTotal(proposalId: number): Promise<Record<string, unknown> | null> {
    const p = await this.db.query('SELECT current_version_id FROM crm_proposals WHERE id = $1', [proposalId]);
    if (!p.rows[0]) return null;
    const vid = p.rows[0].current_version_id ? String(p.rows[0].current_version_id) : null;
    const lines = await this.db.query(
      `SELECT item_type, final_price_vnd, media_amount_vnd, client_visible FROM crm_quote_line_item WHERE proposal_id = $1`,
      [proposalId],
    );
    let vatBps = 800;
    try {
      const st = await this.db.query('SELECT vat_bps FROM crm_quote_settings LIMIT 1');
      if (st.rows[0] && st.rows[0].vat_bps != null) vatBps = Number(st.rows[0].vat_bps);
    } catch {
      vatBps = 800;
    }
    let fee = 0n;
    let media = 0n;
    let pass = 0n;
    const big = (v: unknown) => {
      const n = Math.round(Number(v ?? 0));
      return BigInt(Number.isFinite(n) ? n : 0);
    };
    for (const l of lines.rows as Array<Record<string, unknown>>) {
      if (l.client_visible === false) continue;
      const t = String(l.item_type ?? 'fee');
      if (t === 'media') media += big(l.media_amount_vnd || l.final_price_vnd);
      else if (t === 'pass_through') pass += big(l.final_price_vnd);
      else fee += big(l.final_price_vnd);
    }
    const money = calcPayable({ feeVnd: fee + pass, mediaVnd: media, discountVnd: 0n, vatBps });
    if (vid) {
      await this.db.query(
        'UPDATE crm_quote_versions SET fee_vnd = $1, media_vnd = $2, discount_vnd = 0, tax_vnd = $3, payable_vnd = $4 WHERE id::text = $5',
        [(fee + pass).toString(), media.toString(), money.taxVnd.toString(), money.payableVnd.toString(), vid],
      );
    }
    await this.db.query(
      `UPDATE crm_proposals SET total_vnd = $1, fee_subtotal = $2, fee_after_discount = $2, fee_vat = $3, fee_total = $1,
              fee_vnd = $2, grand_total = $1, updated_at = NOW() WHERE id = $4`,
      [money.payableVnd.toString(), (fee + pass + media).toString(), money.taxVnd.toString(), proposalId],
    );
    return {
      proposal_id: proposalId,
      lines_total_vnd: Number(fee + pass + media),
      vat_vnd: Number(money.taxVnd),
      header_total_vnd: Number(money.payableVnd),
      vat_bps: vatBps,
    };
  }

  // ---------- standard chain (Giao AI = Giao AM flow) ----------
  /** The AI staff row for a persona plus its staff_users id (identity used to call the CRM services). */
  async getAiStaff(persona: string): Promise<{ staff_id: number; name: string; email: string; position_id: number; user_id: string | null } | null> {
    try {
      const r = await this.db.query(
        `SELECT s.id, s.name, s.email, COALESCE(u.position_id, s.position_id) AS position_id, u.id AS user_id
           FROM crm_staff s
           LEFT JOIN staff_users u ON lower(trim(u.email)) = lower(trim(s.email)) AND u.active IS TRUE
          WHERE s.active IS TRUE AND COALESCE(s.is_ai_agent, FALSE) IS TRUE AND s.agent_persona = $1
          ORDER BY s.id
          LIMIT 1`,
        [persona],
      );
      const x = r.rows[0] as Record<string, unknown> | undefined;
      if (!x) return null;
      return {
        staff_id: Number(x.id),
        name: String(x.name ?? ''),
        email: String(x.email ?? ''),
        position_id: Number(x.position_id ?? 0),
        user_id: x.user_id ? String(x.user_id) : null,
      };
    } catch {
      return null;
    }
  }

  async staffName(staffId: number | null | undefined): Promise<string> {
    if (!staffId) return '';
    const r = await this.db.query('SELECT name FROM crm_staff WHERE id = $1 LIMIT 1', [staffId]).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    return String(r.rows[0]?.name ?? '').trim();
  }

  /** Put the new step list on an old run; old CEO-package steps become skipped. Re-runnable. */
  async ensureStandardSteps(runId: number): Promise<boolean> {
    const r = await this.db.query('SELECT step_key, seq FROM crm_ai_orch_steps WHERE run_id = $1', [runId]);
    const rows = r.rows as Array<{ step_key: string; seq: number }>;
    const have = new Set(rows.map((x) => String(x.step_key)));
    const legacy = new Set<string>(AI_LEGACY_STEP_KEYS);
    const needs =
      AI_STEP_KEYS.some((k, i) => !have.has(k) || Number(rows.find((x) => x.step_key === k)?.seq) !== i + 1) ||
      rows.some((x) => legacy.has(String(x.step_key)) && Number(x.seq) < 1000);
    if (!needs) return false;
    let seq = 0;
    for (const key of AI_STEP_KEYS) {
      seq += 1;
      await this.db.query(
        `INSERT INTO crm_ai_orch_steps (run_id, step_key, seq, stage, status) VALUES ($1, $2, $3, $4, 'pending')
         ON CONFLICT (run_id, step_key) DO UPDATE SET seq = EXCLUDED.seq, stage = EXCLUDED.stage`,
        [runId, key, seq, AI_STEP_STAGE[key]],
      );
    }
    await this.db.query(
      `UPDATE crm_ai_orch_steps
          SET seq = 1000 + seq,
              status = CASE WHEN status IN ('done', 'skipped') THEN status ELSE 'skipped' END,
              handoff_code = CASE WHEN status IN ('done', 'skipped') THEN handoff_code ELSE NULL END,
              handoff_reason = CASE WHEN status IN ('done', 'skipped') THEN handoff_reason ELSE 'Bước cũ (gói CEO) đã bỏ — AI đi theo luồng chuẩn của CRM.' END,
              updated_at = NOW()
        WHERE run_id = $1 AND step_key = ANY($2::text[]) AND seq < 1000`,
      [runId, [...AI_LEGACY_STEP_KEYS]],
    );
    await this.db.query(
      `UPDATE crm_ai_orch_runs
          SET approval_policy = 'standard_chain',
              status = CASE WHEN status IN ('waiting_ceo', 'waiting_final_review') THEN 'running' ELSE status END,
              next_tick_at = CASE WHEN status IN ('waiting_ceo', 'waiting_final_review') THEN NOW() ELSE next_tick_at END,
              updated_at = NOW()
        WHERE id = $1`,
      [runId],
    );
    return true;
  }

  /** Upgrade every open run to the standard chain (called once at startup). */
  async upgradeOpenRuns(): Promise<number> {
    await this.ensureSchema();
    const r = await this.db.query(`SELECT id FROM crm_ai_orch_runs WHERE status NOT IN ('completed', 'cancelled')`);
    let n = 0;
    for (const row of r.rows as Array<{ id: number }>) {
      if (await this.ensureStandardSteps(Number(row.id))) n += 1;
    }
    return n;
  }

  /**
   * Sales chose "Giao AI": the still-unclaimed Solution case (auto-assigned by the pool) goes to the AI AM.
   * Only touches a case nobody has claimed yet (handoff_status = 'pending').
   */
  async assignUnclaimedSolutionToAi(presalesId: number, aiStaffId: number): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE crm_lead_presales SET solution_owner_staff_id = $2, updated_at = NOW()
        WHERE id = $1 AND handoff_status = 'pending' RETURNING id`,
      [presalesId, aiStaffId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** The human AM pressed "Giao AI làm tiếp": the claimed case moves to the AI AM. */
  async handOverClaimedSolutionToAi(presalesId: number, aiStaffId: number): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE crm_lead_presales SET solution_owner_staff_id = $2, updated_at = NOW()
        WHERE id = $1 AND handoff_status = 'with_solution' RETURNING id`,
      [presalesId, aiStaffId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Quote-sheet catalog rows (crm_service_items with a quote role) for exact item codes. */
  async quoteCatalogItemsByCodes(codes: string[]): Promise<QuoteCatalogItem[]> {
    const list = [...new Set(codes.map((c) => String(c ?? '').trim().toUpperCase()).filter(Boolean))];
    if (!list.length) return [];
    const r = await this.db.query(
      `SELECT i.code, upper(trim(s.code)) AS service_code, i.est_hours, i.default_qty, COALESCE(i.unit, '') AS unit,
              i.billable, i.client_only, COALESCE(NULLIF(i.quote_role_id, ''), i.main_role_code, '') AS role_code
         FROM crm_service_items i
         JOIN crm_services s ON s.id = i.service_id
        WHERE i.is_active AND s.is_active AND i.quote_role_id IS NOT NULL
          AND upper(trim(i.code)) = ANY($1::text[])`,
      [list],
    );
    return (r.rows as Array<Record<string, unknown>>).map((x) => ({
      code: String(x.code ?? ''),
      service_code: String(x.service_code ?? ''),
      est_hours: Number(x.est_hours ?? 0) || 0,
      default_qty: Math.max(1, Number(x.default_qty ?? 1) || 1),
      unit: String(x.unit ?? ''),
      billable: Boolean(x.billable),
      client_only: Boolean(x.client_only),
      role_code: String(x.role_code ?? ''),
    }));
  }

  /**
   * For a "Giao AI" project whose leader slot has not been accepted by any human yet, redirect the pending
   * invitation to the AI Marketing Leader so it can call the normal acceptImplProjectLeader endpoint.
   * Never steals a project that a human leader already accepted.
   */
  async inviteAiLeaderIfUnassigned(
    leadId: number,
    aiLeaderStaffId: number,
  ): Promise<{ status: 'no_project' | 'already_assigned' | 'invited'; leader_id?: number }> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const projRes = await client.query(
        `SELECT id, marketing_leader_id FROM crm_impl_projects WHERE lead_id = $1 FOR UPDATE`,
        [leadId],
      );
      const proj = projRes.rows[0] as Record<string, unknown> | undefined;
      if (!proj) {
        await client.query('ROLLBACK');
        return { status: 'no_project' };
      }
      const existingLeader = proj.marketing_leader_id != null ? Number(proj.marketing_leader_id) : null;
      if (existingLeader && existingLeader > 0) {
        await client.query('COMMIT');
        return { status: 'already_assigned', leader_id: existingLeader };
      }
      const projectId = Number(proj.id);
      const now = new Date();
      const ts = now.toISOString();
      const expires = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
      await client.query(
        `UPDATE crm_impl_project_invites SET status = 'cancelled', responded_at = $2::timestamptz
          WHERE project_id = $1 AND status = 'pending'`,
        [projectId, ts],
      );
      const roundRes = await client.query(
        `SELECT COALESCE(MAX(round_order), 0) + 1 AS n FROM crm_impl_project_invites WHERE project_id = $1`,
        [projectId],
      );
      const roundOrder = Number(roundRes.rows[0]?.n ?? 1) || 1;
      const invRes = await client.query(
        `INSERT INTO crm_impl_project_invites
           (project_id, staff_id, round_order, status, invited_at, expires_at, created_at)
         VALUES ($1, $2, $3, 'pending', $4::timestamptz, $5::timestamptz, $4::timestamptz)
         RETURNING id`,
        [projectId, aiLeaderStaffId, roundOrder, ts, expires],
      );
      const inviteId = Number(invRes.rows[0].id);
      await client.query(
        `UPDATE crm_impl_projects
            SET current_invite_id = $2, status = 'CHO_TRIEN_KHAI', updated_at = $3::timestamptz
          WHERE id = $1`,
        [projectId, inviteId, ts],
      );
      await client.query('COMMIT');
      return { status: 'invited' };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Latest official Marketing Plan created for a lead (when contract was approved). */
  async getOfficialMarketingPlanForLead(
    leadId: number,
  ): Promise<{ id: number; mp_workflow_status: string; mp_return_notes: string } | null> {
    const r = await this.db.query(
      `SELECT id, COALESCE(mp_workflow_status, 'draft') AS mp_workflow_status, COALESCE(mp_return_notes, '') AS mp_return_notes
         FROM crm_marketing_plans
        WHERE lead_id = $1 AND plan_kind = 'official'
        ORDER BY id DESC LIMIT 1`,
      [leadId],
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      mp_workflow_status: String(row.mp_workflow_status ?? 'draft'),
      mp_return_notes: String(row.mp_return_notes ?? ''),
    };
  }

  /** Enabled AI staff keyed by upper-case quote_role_id (used when assigning Triển khai plan rows). */
  async listEnabledAiStaffByRole(): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    const run = async (withEnabled: boolean) => {
      const r = await this.db.query(
        `SELECT id, upper(trim(quote_role_id)) AS role_id
           FROM crm_staff
          WHERE active IS TRUE
            AND COALESCE(is_ai_agent, FALSE) IS TRUE
            ${withEnabled ? 'AND COALESCE(ai_enabled, TRUE) IS TRUE' : ''}
            AND quote_role_id IS NOT NULL
            AND trim(quote_role_id) <> ''
          ORDER BY id`,
      );
      for (const row of r.rows as Array<Record<string, unknown>>) {
        const role = String(row.role_id ?? '').trim().toUpperCase();
        if (role && !map.has(role)) map.set(role, Number(row.id));
      }
    };
    try {
      await run(true);
    } catch {
      try {
        await run(false);
      } catch {
        /* ignore */
      }
    }
    return map;
  }

  /** List all AI staff (crm_staff.is_ai_agent = TRUE) with their per-AI on/off toggle. */
  async listAiStaff(): Promise<
    Array<{
      id: number;
      name: string;
      email: string;
      quote_role_id: string;
      agent_persona: string;
      ai_enabled: boolean;
      active: boolean;
    }>
  > {
    try {
      const r = await this.db.query(
        `SELECT id, name, email, COALESCE(quote_role_id, '') AS quote_role_id,
                COALESCE(agent_persona, '') AS agent_persona,
                COALESCE(ai_enabled, TRUE) AS ai_enabled,
                COALESCE(active, TRUE) AS active
           FROM crm_staff
          WHERE COALESCE(is_ai_agent, FALSE) IS TRUE
          ORDER BY quote_role_id, id`,
      );
      return (r.rows as Array<Record<string, unknown>>).map((x) => ({
        id: Number(x.id),
        name: String(x.name ?? ''),
        email: String(x.email ?? ''),
        quote_role_id: String(x.quote_role_id ?? ''),
        agent_persona: String(x.agent_persona ?? ''),
        ai_enabled: x.ai_enabled === true,
        active: x.active === true,
      }));
    } catch {
      return [];
    }
  }

  /** Toggle ai_enabled for a single AI staff member. */
  async setAiStaffEnabled(
    staffId: number,
    enabled: boolean,
  ): Promise<{ id: number; name: string; quote_role_id: string; ai_enabled: boolean } | null> {
    const r = await this.db.query(
      `UPDATE crm_staff
          SET ai_enabled = $2, updated_at = NOW()
        WHERE id = $1 AND COALESCE(is_ai_agent, FALSE) IS TRUE
        RETURNING id, name, COALESCE(quote_role_id, '') AS quote_role_id, ai_enabled`,
      [staffId, enabled],
    );
    const x = r.rows[0] as Record<string, unknown> | undefined;
    if (!x) return null;
    return {
      id: Number(x.id),
      name: String(x.name ?? ''),
      quote_role_id: String(x.quote_role_id ?? ''),
      ai_enabled: x.ai_enabled === true,
    };
  }

  /**
   * Pick ONE next open crm_impl_task assigned to an active, ai_enabled AI staff member
   * (without an unresolved blocker and with all predecessor tasks HOAN_THANH).
   */
  async pickNextAiImplTask(): Promise<{
    id: number;
    project_id: number;
    lead_id: number;
    title: string;
    group_code: string | null;
    item_code: string | null;
    role_id: string | null;
    status: string;
    planned_hours: number;
    acceptance_criteria: string;
    notes: string;
    staff_id: number;
    staff_name: string;
    staff_email: string;
    position_id: number;
    user_id: string;
    agent_persona: string;
    return_reason: string | null;
  } | null> {
    try {
      const r = await this.db.query(
        `SELECT t.id, t.project_id, p.lead_id, t.title, t.group_code, t.item_code, t.role_id,
                t.status, COALESCE(t.planned_hours, 1)::float8 AS planned_hours,
                COALESCE(t.acceptance_criteria, '') AS acceptance_criteria,
                COALESCE(t.notes, '') AS notes,
                s.id AS staff_id, s.name AS staff_name, s.email AS staff_email,
                COALESCE(u.position_id, s.position_id) AS position_id,
                u.id AS user_id, COALESCE(s.agent_persona, '') AS agent_persona,
                (SELECT sub.return_reason
                   FROM crm_impl_task_submissions sub
                  WHERE sub.task_id = t.id AND sub.review_status = 'returned'
                  ORDER BY sub.version_no DESC LIMIT 1) AS return_reason
           FROM crm_impl_tasks t
           JOIN crm_impl_projects p ON p.id = t.project_id
           JOIN crm_staff s ON s.id = t.assignee_staff_id
           JOIN staff_users u ON lower(trim(u.email)) = lower(trim(s.email)) AND u.active IS TRUE
          WHERE s.active IS TRUE
            AND COALESCE(s.is_ai_agent, FALSE) IS TRUE
            AND COALESCE(s.ai_enabled, TRUE) IS TRUE
            AND t.status IN ('CHO_NHAN', 'DANG_THUC_HIEN', 'CAN_SUA')
            AND COALESCE(trim(t.blocker), '') = ''
            AND NOT EXISTS (
              SELECT 1
                FROM unnest(COALESCE(t.predecessor_task_ids, ARRAY[]::bigint[])) AS pred(pid)
                JOIN crm_impl_tasks pt ON pt.id = pred.pid
               WHERE pt.status <> 'HOAN_THANH'
            )
          ORDER BY CASE t.status WHEN 'CAN_SUA' THEN 0 WHEN 'DANG_THUC_HIEN' THEN 1 ELSE 2 END,
                   t.updated_at ASC, t.id ASC
          LIMIT 1`,
      );
      const x = r.rows[0] as Record<string, unknown> | undefined;
      if (!x) return null;
      return {
        id: Number(x.id),
        project_id: Number(x.project_id),
        lead_id: Number(x.lead_id),
        title: String(x.title ?? ''),
        group_code: x.group_code != null ? String(x.group_code) : null,
        item_code: x.item_code != null ? String(x.item_code) : null,
        role_id: x.role_id != null ? String(x.role_id) : null,
        status: String(x.status ?? ''),
        planned_hours: Number(x.planned_hours ?? 1) || 1,
        acceptance_criteria: String(x.acceptance_criteria ?? ''),
        notes: String(x.notes ?? ''),
        staff_id: Number(x.staff_id),
        staff_name: String(x.staff_name ?? ''),
        staff_email: String(x.staff_email ?? ''),
        position_id: Number(x.position_id ?? 0),
        user_id: String(x.user_id ?? ''),
        agent_persona: String(x.agent_persona ?? ''),
        return_reason: x.return_reason != null ? String(x.return_reason) : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * CEO returned an AI task (CAN_SUA): flip it to DANG_THUC_HIEN as soon as the AI worker starts reworking it,
   * so the Triển khai screen can tell "AI đang chạy" apart from "đang chờ AI xử lý".
   */
  async markReturnedImplTaskInProgress(taskId: number): Promise<void> {
    await this.db.query(
      `UPDATE crm_impl_tasks SET status = 'DANG_THUC_HIEN', updated_at = NOW() WHERE id = $1 AND status = 'CAN_SUA'`,
      [taskId],
    );
  }

  /** Record a Vietnamese blocker on a crm_impl_task when AI hands off (e.g. media key missing). */
  async markImplTaskBlocker(taskId: number, blocker: string): Promise<void> {
    await this.db.query(
      `UPDATE crm_impl_tasks SET blocker = $2, updated_at = NOW() WHERE id = $1`,
      [taskId, blocker.slice(0, 1000)],
    );
  }

  /**
   * AI fast path after the CEO approved the quote on an AI deal ("Giao AI"):
   * creates customer link, lifecycle, official Marketing Plan and the Triển khai project, and assigns the
   * AI Marketing Leader directly. Writes NO crm_contract_approvals row and no GDKD/CEO approver; the contract
   * stays 'draft' (no signed_on / contract_signed_at) for a human to sign later. Presales is NOT marked
   * 'converted', so a later human contract approval still runs the normal promote, which reuses this lifecycle.
   * Never takes a project already led by a human leader.
   */
  async startAiDelivery(
    leadId: number,
    aiLeaderStaffId: number,
    actor: string,
  ): Promise<
    | { status: 'started'; lifecycle_id: number; official_plan_id: number | null; project_id: number; contract_id: number | null; reused_lifecycle: boolean }
    | { status: 'human_owner'; leader_id: number }
    | { status: 'error'; reason: string }
  > {
    const client = await this.db.connect();
    const ts = new Date().toISOString();
    try {
      await client.query('BEGIN');
      const psRes = await client.query('SELECT * FROM crm_lead_presales WHERE lead_id = $1 FOR UPDATE', [leadId]);
      const ps = psRes.rows[0] as Record<string, unknown> | undefined;
      if (!ps) {
        await client.query('ROLLBACK');
        return { status: 'error', reason: 'Lead chưa có pre-sales.' };
      }
      if (!ps.quote_approved_at) {
        await client.query('ROLLBACK');
        return { status: 'error', reason: 'CEO chưa duyệt báo giá.' };
      }
      const presalesId = Number(ps.id);
      const ctRes = await client.query('SELECT * FROM crm_contracts WHERE lead_id = $1 ORDER BY id DESC LIMIT 1', [leadId]);
      const contract = ctRes.rows[0] as Record<string, unknown> | undefined;
      const contractId = contract ? Number(contract.id) : null;

      // Existing project led by a human → hand off, change nothing.
      const projBefore = await client.query('SELECT id, marketing_leader_id FROM crm_impl_projects WHERE lead_id = $1 FOR UPDATE', [leadId]);
      const beforeLeader = projBefore.rows[0]?.marketing_leader_id != null ? Number(projBefore.rows[0].marketing_leader_id) : null;
      if (beforeLeader && beforeLeader !== aiLeaderStaffId) {
        const aiRow = await client.query('SELECT 1 FROM crm_staff WHERE id = $1 AND COALESCE(is_ai_agent, FALSE) IS TRUE', [beforeLeader]);
        if (!aiRow.rows[0]) {
          await client.query('ROLLBACK');
          return { status: 'human_owner', leader_id: beforeLeader };
        }
      }

      // Lifecycle: reuse if one already exists for this lead.
      let lifecycleId = 0;
      let reused = false;
      const lcExisting = await client.query('SELECT id FROM crm_service_lifecycle WHERE lead_id = $1 ORDER BY id DESC LIMIT 1', [leadId]);
      if (lcExisting.rows[0]) {
        lifecycleId = Number(lcExisting.rows[0].id);
        reused = true;
      } else if (ps.lifecycle_id) {
        lifecycleId = Number(ps.lifecycle_id);
        reused = true;
      } else {
        const leadRes = await client.query(
          'SELECT full_name, phone, email, owner_id, converted_customer_id FROM crm_leads WHERE sqlite_lead_id = $1',
          [leadId],
        );
        const ld = (leadRes.rows[0] ?? {}) as Record<string, unknown>;
        let customerId: number | null = ld.converted_customer_id != null ? Number(ld.converted_customer_id) : null;
        if (!customerId && contract?.customer_id != null) {
          const ph = await client.query('SELECT COALESCE(is_placeholder, FALSE) AS ph FROM crm_customers WHERE id = $1', [Number(contract.customer_id)]);
          if (ph.rows[0] && ph.rows[0].ph !== true) customerId = Number(contract.customer_id);
        }
        const assignedAm = ps.assigned_am != null ? Number(ps.assigned_am) : ld.owner_id != null ? Number(ld.owner_id) : null;
        const lcInsert = await client.query(
          `INSERT INTO crm_service_lifecycle
             (lead_id, customer_id, contract_id, service_slug, stage, status, assigned_am, stage_entered_at, notes, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'onboard', 'active', $5, $6::timestamptz, $7, $6::timestamptz, $6::timestamptz)
           RETURNING id`,
          [leadId, customerId, contractId, String(ps.service_slug ?? ''), assignedAm, ts,
            ('Bắt đầu triển khai deal AI sau khi CEO duyệt báo giá — ' + actor + ' (hợp đồng giữ nháp)').slice(0, 4000)],
        );
        lifecycleId = Number(lcInsert.rows[0].id);
        await optionalPromoteStep(client, 'ai_lifecycle_event', () => client.query(
          `INSERT INTO crm_service_lifecycle_events (lifecycle_id, from_stage, to_stage, actor_type, notes, created_at)
           VALUES ($1, 'proposal', 'onboard', 'system', $2, $3::timestamptz)`,
          [lifecycleId, 'AI bắt đầu triển khai sau khi CEO duyệt báo giá (HĐ nháp)', ts],
        ), undefined);

        const srcTasks = (await client.query(
          'SELECT * FROM crm_lead_presales_tasks WHERE presales_id = $1 ORDER BY stage, step_index, id',
          [presalesId],
        )).rows as Array<Record<string, unknown>>;
        for (const src of srcTasks) {
          await optionalPromoteStep(client, 'ai_copy_presales_task', () => client.query(
            `INSERT INTO crm_svc_tasks
               (lifecycle_id, stage, step_index, title, description, ai_prompt_key, form_fields, form_data,
                ai_output, is_done, done_at, done_by, notes, is_custom, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13, $14, $15::timestamptz, $15::timestamptz)`,
            [lifecycleId, String(src.stage ?? ''), Number(src.step_index ?? 0), String(src.title ?? ''), String(src.description ?? ''),
              String(src.ai_prompt_key ?? ''), JSON.stringify(src.form_fields ?? []), JSON.stringify(src.form_data ?? {}),
              String(src.ai_output ?? ''), Boolean(src.is_done), src.done_at ?? null, src.done_by != null ? Number(src.done_by) : null,
              String(src.notes ?? ''), Boolean(src.is_custom), ts],
          ), undefined);
        }
        await optionalPromoteStep(client, 'ai_post_onboard_tasks', () => seedPostOnboardLifecycleTasks(client, lifecycleId, String(ps.service_slug ?? ''), ts), undefined);
        await optionalPromoteStep(client, 'ai_clone_official_plan', async () => {
          const has = await client.query("SELECT 1 FROM crm_marketing_plans WHERE lead_id = $1 AND plan_kind = 'official' LIMIT 1", [leadId]);
          if (has.rows[0]) return;
          const draftRes = await client.query(
            "SELECT * FROM crm_marketing_plans WHERE presales_id = $1 AND plan_kind = 'preliminary' ORDER BY id DESC LIMIT 1",
            [presalesId],
          );
          const draft = draftRes.rows[0] as Record<string, unknown> | undefined;
          if (!draft) return;
          let name = String(draft.name ?? '').trim() || 'Marketing Plan — Lead #' + leadId;
          if (!name.endsWith('(chính thức)')) name = (name + ' (chính thức)').slice(0, 200);
          const ins = await client.query(
            `INSERT INTO crm_marketing_plans (
               code, name, status, plan_kind, lead_id, presales_id, lifecycle_id, source_plan_id,
               north_star, objectives, notes, strategy_framework_json, target_market_prof_json,
               target_market_steps4_json, created_at, updated_at
             )
             SELECT $1, $2, 'draft', 'official', $3, $4, $5, id,
                    north_star, objectives, notes, strategy_framework_json, target_market_prof_json,
                    target_market_steps4_json, $6::timestamptz, $6::timestamptz
             FROM crm_marketing_plans WHERE id = $7
             RETURNING id`,
            ['LC-' + lifecycleId + '-OFFICIAL', name, leadId, presalesId, lifecycleId, ts, Number(draft.id)],
          );
          await client.query('UPDATE crm_service_lifecycle SET marketing_plan_id = $2 WHERE id = $1', [lifecycleId, Number(ins.rows[0].id)]);
        }, undefined);
      }

      const officialId = await optionalPromoteStep(client, 'ai_ensure_official_mp', () => ensureOfficialMarketingPlanOnApprove(client, {
        leadId, lifecycleId, presalesId, ts,
      }), null);

      // Link lifecycle on presales without marking it converted (human contract approval later still promotes/signs).
      await client.query(
        'UPDATE crm_lead_presales SET lifecycle_id = COALESCE(lifecycle_id, $2), updated_at = $3::timestamptz WHERE id = $1',
        [presalesId, lifecycleId, ts],
      );
      await client.query(
        "UPDATE crm_leads SET status = 'trien_khai', updated_at = $2::timestamptz, updated_by = $3 WHERE sqlite_lead_id = $1 AND status <> 'trien_khai'",
        [leadId, ts, actor.slice(0, 120)],
      );
      await optionalPromoteStep(client, 'ai_impl_status', () => client.query(
        "UPDATE crm_lead_presales SET implementation_status = COALESCE(NULLIF(implementation_status, ''), 'trien_khai') WHERE id = $1",
        [presalesId],
      ), undefined);

      const proj = await upsertImplProjectOnContractApprove(client, leadId, contractId as number, ts);
      await client.query(
        "UPDATE crm_impl_project_invites SET status = 'cancelled', responded_at = $2::timestamptz WHERE project_id = $1 AND status = 'pending'",
        [proj.id, ts],
      );
      await client.query(
        `UPDATE crm_impl_projects
            SET marketing_leader_id = $2,
                status = CASE WHEN tasks_activated_at IS NULL AND status NOT IN ('COMPLETED', 'CANCELLED', 'DANG_TRIEN_KHAI') THEN 'DA_NHAN_LEADER' ELSE status END,
                assigned_at = COALESCE(assigned_at, $3::timestamptz),
                accepted_at = COALESCE(accepted_at, $3::timestamptz),
                current_invite_id = NULL,
                updated_at = NOW()
          WHERE id = $1`,
        [proj.id, aiLeaderStaffId, ts],
      );
      await client.query('COMMIT');
      return { status: 'started', lifecycle_id: lifecycleId, official_plan_id: officialId ?? null, project_id: proj.id, contract_id: contractId, reused_lifecycle: reused };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      return { status: 'error', reason: 'Không bắt đầu được triển khai deal AI: ' + (err instanceof Error ? err.message : String(err)) };
    } finally {
      client.release();
    }
  }

}
