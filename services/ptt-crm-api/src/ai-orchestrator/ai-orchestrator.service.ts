import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AiLlmClient } from '../ai-intelligence/ai-llm.client';
import { AiOrchestratorLlmClient, OrchLlmError } from './ai-orchestrator-llm.client';
import {
  LLM_MAX_ATTEMPTS,
  isTransientLlmError,
  isUsableSalesBrief,
  retryDelayMs,
  salesBriefToOrchBrief,
  type SalesBriefLike,
} from './ai-sales-brief.util';
import {
  AI_PROVIDERS as AI_PROVIDERS_FO,
} from './ai-provider.util';
import { collectServiceRefs, monthsFromText, relatedItemKeywords } from './ai-quote-lines.util';
import { cleanListsDeep } from './ai-clean-lists.util';
import { compactForQa, compactQuoteForQa } from './ai-qa-compact.util';
import {
  PROVIDER_COOLDOWN_MS,
  classifyLlmError,
  normalizeFailover,
  planProviderOrder,
} from './ai-failover.util';
import {
  AI_PROVIDER_LABEL_VI,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_ORCH_MODEL,
  keyLast4,
  maskKeyLast4,
  normalizeBaseUrl,
  normalizeModelName,
  normalizeProvider,
  normalizeStageProviders,
  resolveStepProvider,
  type AiProvider,
} from './ai-provider.util';
import type { AiOrchSettingsView } from './ai-orchestrator.types';
import { ContentGenerateService } from '../content-marketing/content-generate.service';
import { ContentItemService } from '../content-marketing/content-item.service';
import { ContentMediaGenerateService } from '../content-marketing/content-media-generate.service';
import { ContentWorkflowService } from '../content-marketing/content-workflow.service';
import { ImplPlanService } from '../leads-contract/impl-plan.service';
import { ImplTaskService } from '../leads-contract/impl-task.service';
import { LeadsContractPgRepository } from '../leads-contract/leads-contract-pg.repository';
import { LeadsContractService } from '../leads-contract/leads-contract.service';
import type { MpSectionKey } from '../marketing-plans/marketing-plan-sections.util';
import { MarketingPlanWorkspaceService } from '../marketing-plans/marketing-plan-workspace.service';
import {
  AI_LEADER_PERSONA,
  buildOfficialMpSectionPatches,
  contractApprovalWaitState,
  fillImplPlanRows,
  implPlanWaitState,
  normalizeImplPlanBundle,
  marketingPlanWaitState,
} from './ai-delivery-chain.util';
import { ProposalsService } from '../proposals/proposals.service';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { resolveApprovalPolicy } from './ai-approval-policy.util';
import {
  detectNonStandardQuoteLines,
  isOverValueThreshold,
  normalizeAiMode,
  normalizeStageModes,
  resolveDealMode,
  resolveStepModes,
  runBadge,
  shouldTriggerOnStatus,
  stepBadge,
} from './ai-mode.util';
import { AiOrchestratorRepository } from './ai-orchestrator.repository';
import { onAiOrchWake, onLeadStatusChanged, type AiOrchWakeEvent, type LeadStatusChangedEvent } from './ai-orchestrator.events';
import { buildStepSystemPrompt } from './ai-orchestrator.prompts';
import { LeadsFunnelService } from '../leads-funnel/leads-funnel.service';
import { LeadsFunnelPgRepository } from '../leads-funnel/leads-funnel-pg.repository';
import { planContentFromRow, preliminaryPlanHasSolutionFile, solutionSubmitGaps } from '../leads-funnel/presales-marketing-plan.util';
import { mergeSolutionAiIntoStrategy, packSolutionAi } from '../leads-funnel/solution-ai-draft.util';
import { SOLUTION_FILE_MAX_COUNT, parseSolutionStoredFiles } from '../leads-funnel/solution-file-bytes.util';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import {
  AI_AM_PERSONA,
  AI_SOLUTION_FILE_ID,
  buildQuoteSheetBody,
  fileIsStale,
  missingBeforeCeo,
  quoteWaitState,
  solutionSectionsFromAi,
  solutionWaitState,
} from './ai-standard-chain.util';

/** Short QA system prompt so the QA request fits Groq's 8k tokens/minute limit. */
const QA_SYSTEM_PROMPT = [
  'Bạn là AI kiểm tra chéo gói đề xuất của CRM PTT (agency marketing tại Việt Nam) trước khi trình CEO.',
  'Trả lời bằng TIẾNG VIỆT. Chỉ trả về MỘT object JSON hợp lệ đúng schema, không markdown.',
  'Không tự bịa giá. Chỉ đưa vào blocking_issues những lỗi nghiêm trọng; còn lại ghi vào warnings.',
].join('\n');
import {
  AI_BADGE_LABEL_VI,
  AI_GATE_STEPS,
  AI_MODES,
  AI_STEP_KEYS,
  AI_STEP_LABEL_VI,
  AI_STEP_STAGE,
  type AiHandoffCode,
  type AiMode,
  type AiOrchSettings,
  type AiRunRow,
  type AiStage,
  type AiStepKey,
  type AiStepRow,
  type AiWaitingOn,
} from './ai-orchestrator.types';

export const AI_ORCH_ACTOR = 'ai-orchestrator';

type StepResult =
  | { kind: 'done'; output?: Record<string, unknown>; context?: Record<string, unknown>; skipDraftReview?: boolean }
  | { kind: 'poll'; output?: Record<string, unknown>; context?: Record<string, unknown>; delayMs?: number }
  | { kind: 'handoff'; code: AiHandoffCode; reason: string; output?: Record<string, unknown>; context?: Record<string, unknown> }
  | { kind: 'skip'; reason: string; output?: Record<string, unknown>; context?: Record<string, unknown> }
  | { kind: 'retry'; reason: string }
  | { kind: 'rewind'; to: AiStepKey; reason: string; context?: Record<string, unknown> };

type Ctx = Record<string, unknown>;

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown, max = 4000): string {
  return String(v ?? '').trim().slice(0, max);
}
function strList(v: unknown): string[] {
  return arr(v).map((x) => str(x, 600)).filter(Boolean);
}
function errMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const anyErr = err as { getResponse?: () => unknown; message?: string };
    if (typeof anyErr.getResponse === 'function') {
      const resp = anyErr.getResponse();
      if (resp && typeof resp === 'object') {
        const r = resp as Record<string, unknown>;
        const msg = [r.message, r.error, r.missing ? JSON.stringify(r.missing) : ''].filter(Boolean).map(String).join(' — ');
        if (msg) return msg.slice(0, 1500);
      } else if (typeof resp === 'string') return resp.slice(0, 1500);
    }
    if (anyErr.message) return String(anyErr.message).slice(0, 1500);
  }
  return String(err).slice(0, 1500);
}
function trimJson(v: unknown, max = 12000): string {
  const s = JSON.stringify(v, (_k, val) => (typeof val === 'string' && val.length > 2000 ? val.slice(0, 2000) + '…' : val));
  return s.length > max ? s.slice(0, max) + '…' : s;
}
function envFlag(name: string, def: boolean): boolean {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (!raw) return def;
  return !['0', 'false', 'off', 'no'].includes(raw);
}

const TERMINAL_STEP = new Set(['done', 'skipped']);

@Injectable()
export class AiOrchestratorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiOrchestratorService.name);
  private unsubscribe?: () => void;
  private unsubscribeWake?: () => void;
  private readonly processingRuns = new Set<number>();

  constructor(
    private readonly repo: AiOrchestratorRepository,
    private readonly llm: AiLlmClient,
    private readonly proposals: ProposalsService,
    private readonly contracts: LeadsContractService,
    private readonly contractsPg: LeadsContractPgRepository,
    private readonly mpWorkspace: MarketingPlanWorkspaceService,
    private readonly contentItems: ContentItemService,
    private readonly contentGenerate: ContentGenerateService,
    private readonly contentMedia: ContentMediaGenerateService,
    private readonly contentWorkflow: ContentWorkflowService,
    private readonly notifications: StaffNotificationsRepository,
    private readonly orchLlm: AiOrchestratorLlmClient,
    private readonly funnel: LeadsFunnelService,
    private readonly funnelPg: LeadsFunnelPgRepository,
    private readonly implPlan: ImplPlanService,
    private readonly implTasks: ImplTaskService,
  ) {}

  onModuleInit(): void {
    // Old CEO-package runs move to the standard chain (re-runnable; no-op once upgraded).
    void this.repo.upgradeOpenRuns().then(
      (n) => (n ? this.logger.log('AI runs upgraded to the standard chain: ' + n) : undefined),
      (err) => this.logger.warn('AI run upgrade skipped: ' + errMessage(err)),
    );
    this.unsubscribe = onLeadStatusChanged((evt) => {
      void this.onLeadStatusChanged(evt).catch((err) =>
        this.logger.warn('lead status hook failed lead=' + evt.leadId + ': ' + errMessage(err)),
      );
    });
    this.unsubscribeWake = onAiOrchWake((evt) => {
      void this.onAiOrchWake(evt).catch((err) =>
        this.logger.warn('ai orch wake hook failed lead=' + evt.leadId + ': ' + errMessage(err)),
      );
    });
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    this.unsubscribeWake?.();
  }

  // ======================= settings / overrides =======================
  getSettings(): Promise<AiOrchSettings> {
    return this.repo.getSettings();
  }

  /** Settings + masked Gemini key status. Never includes the key. */
  listAiStaff() {
    return this.repo.listAiStaff();
  }

  async toggleAiStaff(staffId: number, enabled: boolean) {
    const updated = await this.repo.setAiStaffEnabled(staffId, enabled);
    if (!updated) throw new NotFoundException({ error: 'ai_staff_not_found', message: 'Không tìm thấy nhân sự AI.' });
    return updated;
  }

  async getSettingsView(): Promise<AiOrchSettingsView> {
    const [settings, meta, gk, cmeta] = await Promise.all([
      this.repo.getSettings(),
      this.repo.geminiKeyMeta(),
      this.repo.getGeminiKey(),
      this.repo.customKeyMeta(),
    ]);
    let masked = '';
    if (gk.source === 'db') masked = maskKeyLast4(meta.last4 || keyLast4(gk.key ?? ''));
    else if (gk.source === 'env') masked = maskKeyLast4(keyLast4(gk.key ?? ''));
    return {
      ...settings,
      gemini_key: {
        present: Boolean(gk.key),
        masked,
        source: gk.key ? gk.source : null,
        encrypted: gk.source === 'db',
        updated_by: meta.updated_by,
        updated_at: meta.updated_at,
      },
      openai_key_present: this.orchLlm.openAiKeyPresent,
      vault_available: this.repo.vaultAvailable(),
      provider_health: await this.repo.getProviderHealth(),
      custom_key: {
        present: cmeta.db_present,
        masked: cmeta.db_present ? maskKeyLast4(cmeta.last4) : '',
        updated_by: cmeta.updated_by,
        updated_at: cmeta.updated_at,
      },
    };
  }

  async setGeminiKey(body: Record<string, unknown>, actor: string): Promise<AiOrchSettingsView> {
    const key = String(body.api_key ?? '').trim();
    if (key.length < 8 || key.length > 400 || /\s/.test(key)) {
      throw new BadRequestException({ error: 'invalid_key', message: 'Gemini API key không hợp lệ.' });
    }
    if (!this.repo.vaultAvailable()) {
      throw new BadRequestException({
        error: 'vault_not_configured',
        message: 'Chưa cấu hình PTT_TOKEN_VAULT_KEY nên không thể lưu key mã hoá. Đặt GEMINI_API_KEY trong .env thay thế.',
      });
    }
    await this.repo.setGeminiKey(key, actor);
    return this.getSettingsView();
  }

  async removeGeminiKey(actor: string): Promise<AiOrchSettingsView> {
    await this.repo.clearGeminiKey(actor);
    return this.getSettingsView();
  }

  async setCustomKey(body: Record<string, unknown>, actor: string): Promise<AiOrchSettingsView> {
    const key = String(body.api_key ?? '').trim();
    if (key.length < 4 || key.length > 400 || /\s/.test(key)) {
      throw new BadRequestException({ error: 'invalid_key', message: 'API key của "AI khác" không hợp lệ.' });
    }
    if (!this.repo.vaultAvailable()) {
      throw new BadRequestException({
        error: 'vault_not_configured',
        message: 'Chưa cấu hình PTT_TOKEN_VAULT_KEY nên không thể lưu key mã hoá.',
      });
    }
    await this.repo.setCustomKey(key, actor);
    return this.getSettingsView();
  }

  async removeCustomKey(actor: string): Promise<AiOrchSettingsView> {
    await this.repo.clearCustomKey(actor);
    return this.getSettingsView();
  }

  async testProviderKey(providerRaw: unknown) {
    const r = await this.testProviderKeyInner(providerRaw);
    if (r && (r as { ok?: boolean }).ok && (r as { provider?: AiProvider }).provider) {
      const p = (r as { provider: AiProvider }).provider;
      const h = await this.repo.getProviderHealth();
      if (h[p] && Object.keys(h[p] ?? {}).length) {
        h[p] = {};
        await this.repo.saveProviderHealth(h);
      }
      this.memCooldown.delete(p);
    }
    return r;
  }

  private async testProviderKeyInner(providerRaw: unknown) {
    const settings = await this.repo.getSettings();
    const provider: AiProvider = normalizeProvider(providerRaw) ?? settings.llm_provider;
    if (provider === 'custom') {
      const ck = await this.repo.getCustomKey();
      const model = settings.custom_model;
      if (!settings.custom_base_url || !ck || !model) {
        return { ok: false, provider, model, message: 'Chưa cấu hình đủ Base URL / API key / tên model cho "AI khác".' };
      }
      const res = await this.orchLlm.testKey('custom', model, null, { baseUrl: settings.custom_base_url, apiKey: ck });
      return { ...res, provider, model, key_source: 'db' };
    }
    const model = provider === 'gemini' ? settings.gemini_model : settings.openai_model;
    const gk = provider === 'gemini' ? await this.repo.getGeminiKey() : { key: null, source: null };
    if (provider === 'gemini' && !gk.key) {
      return { ok: false, provider, model, message: 'Chưa có Gemini API key (nhập ở ô bên dưới hoặc đặt GEMINI_API_KEY).' };
    }
    const res = await this.orchLlm.testKey(provider, model, gk.key);
    return { ...res, provider, model, key_source: provider === 'gemini' ? gk.source : 'crm_env' };
  }

  async saveSettings(body: Record<string, unknown>, actor: string): Promise<AiOrchSettings> {
    const current = await this.repo.getSettings();
    const provider = body.llm_provider !== undefined ? normalizeProvider(body.llm_provider) : current.llm_provider;
    if (!provider) throw new BadRequestException({ error: 'invalid_provider', allowed: ['openai', 'gemini', 'custom'] });
    let customBase = current.custom_base_url;
    if (body.custom_base_url !== undefined) {
      const nb = normalizeBaseUrl(body.custom_base_url);
      if (nb === null) throw new BadRequestException({ error: 'invalid_base_url', message: 'Base URL của "AI khác" không hợp lệ (phải bắt đầu bằng https:// hoặc http://).' });
      customBase = nb;
    }
    const global = body.global_mode !== undefined ? normalizeAiMode(body.global_mode) : current.global_mode;
    if (!global) throw new BadRequestException({ error: 'invalid_mode', allowed: AI_MODES });
    const threshold = body.value_threshold_vnd !== undefined ? Number(body.value_threshold_vnd) : current.value_threshold_vnd;
    if (!Number.isFinite(threshold) || threshold < 0) throw new BadRequestException({ error: 'invalid_threshold' });
    const triggers = Array.isArray(body.trigger_statuses)
      ? (body.trigger_statuses as unknown[]).map((s) => str(s, 40).toLowerCase()).filter(Boolean)
      : current.trigger_statuses;
    const reviewers = Array.isArray(body.final_reviewer_positions)
      ? (body.final_reviewer_positions as unknown[]).map((s) => str(s, 60).toLowerCase()).filter(Boolean)
      : current.final_reviewer_positions;
    return this.repo.saveSettings({
      global_mode: global,
      stage_modes: body.stage_modes !== undefined ? normalizeStageModes(body.stage_modes) : current.stage_modes,
      value_threshold_vnd: threshold,
      trigger_statuses: triggers.length ? triggers : ['chot'],
      final_reviewer_positions: reviewers.length ? reviewers : ['ceo'],
      llm_provider: provider,
      stage_providers: body.stage_providers !== undefined ? normalizeStageProviders(body.stage_providers) : current.stage_providers,
      openai_model: body.openai_model !== undefined ? normalizeModelName(body.openai_model, DEFAULT_OPENAI_ORCH_MODEL) : current.openai_model,
      gemini_model: body.gemini_model !== undefined ? normalizeModelName(body.gemini_model, DEFAULT_GEMINI_MODEL) : current.gemini_model,
      gemini_fallback_openai:
        body.gemini_fallback_openai !== undefined ? body.gemini_fallback_openai === true || body.gemini_fallback_openai === 'true' : current.gemini_fallback_openai,
      custom_base_url: customBase,
      custom_model: body.custom_model !== undefined ? String(body.custom_model ?? '').trim().slice(0, 120) : current.custom_model,
      custom_fallback_openai:
        body.custom_fallback_openai !== undefined ? body.custom_fallback_openai === true || body.custom_fallback_openai === 'true' : current.custom_fallback_openai,
      provider_failover: current.provider_failover,
      updated_by: actor,
    });
    if (body.provider_failover !== undefined) {
      await this.repo.saveFailover(normalizeFailover(body.provider_failover));
      return this.repo.getSettings();
    }
    return this.repo.getSettings();
  }

  async getDealState(leadId: number) {
    const [settings, override, run] = await Promise.all([
      this.repo.getSettings(),
      this.repo.getDealOverride(leadId),
      this.repo.getLatestRunForLead(leadId),
    ]);
    const stepModes = resolveStepModes(settings, override);
    return {
      lead_id: leadId,
      settings,
      override,
      deal_mode: resolveDealMode(settings, override),
      step_modes: stepModes,
      run: run ? await this.describeRun(run) : null,
      ...(await this.salesBriefState(leadId)),
    };
  }

  async saveDealOverride(leadId: number, body: Record<string, unknown>, actor: string, isCeo: boolean) {
    const mode = body.mode === null || body.mode === '' ? null : normalizeAiMode(body.mode);
    if (body.mode && !mode) throw new BadRequestException({ error: 'invalid_mode', allowed: AI_MODES });
    const stageModes = normalizeStageModes(body.stage_modes);
    const wantsAi = (mode && mode !== 'manual') || Object.values(stageModes).some((m) => m && m !== 'manual');
    if (wantsAi && !isCeo) {
      throw new ForbiddenException({
        error: 'ceo_only',
        message: 'Chỉ CEO/Admin bật chế độ AI cho từng deal. Bạn có thể chuyển deal sang Thủ công.',
      });
    }
    const saved = await this.repo.saveDealOverride({ lead_id: leadId, mode, stage_modes: stageModes, updated_by: actor });
    const active = await this.repo.getActiveRunForLead(leadId);
    if (active && mode === 'manual') {
      await this.repo.patchRun(active.id, {
        status: 'waiting_human',
        handoff_code: 'stage_manual',
        handoff_reason: 'Deal được chuyển sang Thủ công bởi ' + actor,
      });
      await this.repo.addEvent(active.id, 'deal_manual', actor, 'Deal chuyển sang Thủ công — AI dừng.');
    }
    return saved;
  }

  // ======================= triggers =======================
  async onLeadStatusChanged(evt: LeadStatusChangedEvent): Promise<void> {
    if (!envFlag('PTT_AI_ORCH_ENABLED', true)) return;
    const settings = await this.repo.getSettings();
    if (!shouldTriggerOnStatus(evt.prevStatus, evt.nextStatus, settings.trigger_statuses)) return;
    const override = await this.repo.getDealOverride(evt.leadId);
    const dealMode = resolveDealMode(settings, override);
    if (dealMode === 'manual') return;
    await this.startRun(evt.leadId, evt.actor || 'staff', { trigger: 'status:' + String(evt.nextStatus) });
  }

  async onAiOrchWake(evt: AiOrchWakeEvent): Promise<void> {
    if (!envFlag('PTT_AI_ORCH_ENABLED', true)) return;
    const active = await this.repo.getActiveRunForLead(evt.leadId);
    if (!active || active.status !== 'running') return;
    await this.repo.patchRun(active.id, { next_tick_at: new Date() });
    setImmediate(() => void this.processRun(active.id).catch(() => undefined));
  }

  async startRun(leadId: number, actor: string, meta: Record<string, unknown> = {}): Promise<AiRunRow> {
    const settings = await this.repo.getSettings();
    const override = await this.repo.getDealOverride(leadId);
    const dealMode = resolveDealMode(settings, override);
    if (dealMode === 'manual') {
      throw new BadRequestException({ error: 'deal_manual', message: 'Deal đang ở chế độ Thủ công — bật AI trong Cài đặt hoặc cho riêng deal.' });
    }
    const existing = await this.repo.getActiveRunForLead(leadId);
    if (existing) return existing;
    const modes = resolveStepModes(settings, override);
    const run = await this.repo.createRun({
      leadId,
      policy: resolveApprovalPolicy(dealMode),
      modes,
      createdBy: actor,
      context: {
        started_meta: meta,
        deal_mode: dealMode,
        value_threshold_vnd: settings.value_threshold_vnd,
        ...(meta.brief_source ? { brief_source: meta.brief_source } : {}),
      },
    });
    if (!run) {
      const again = await this.repo.getActiveRunForLead(leadId);
      if (again) return again;
      throw new BadRequestException({ error: 'run_create_failed' });
    }
    await this.repo.addEvent(run.id, 'run_started', actor, 'AI Agent quản lý bắt đầu xử lý deal (chế độ ' + dealMode + ').', meta);
    setImmediate(() => void this.processRun(run.id).catch(() => undefined));
    return run;
  }

  // ======================= read models =======================
  private async liveDealFiles(leadId: number, existing: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = { ...existing };
    if (typeof this.funnelPg?.latestDealFile !== 'function') return out;
    if (!out.quote_xlsx) {
      const qf = await this.funnelPg.latestDealFile(leadId, 'quote').catch(() => null);
      if (qf?.file_name) out.quote_xlsx = qf.file_name;
    }
    if (!out.contract_docx) {
      const cf = await this.funnelPg.latestDealFile(leadId, 'contract').catch(() => null);
      if (cf?.file_name) out.contract_docx = cf.file_name;
    }
    return out;
  }

  async describeRun(run: AiRunRow) {
    const steps = await this.repo.listSteps(run.id);
    const mergedFiles = await this.liveDealFiles(run.lead_id, rec(run.context_json.files));
    const contextJson = Object.keys(mergedFiles).length
      ? { ...run.context_json, files: mergedFiles }
      : run.context_json;
    const waiting = rec(contextJson.waiting_on);
    const waitingOn = run.status === 'running' && waiting.label ? (waiting as unknown as AiWaitingOn) : null;
    const badge = waitingOn ? 'waiting_approval' : runBadge(run.status);
    return {
      ...run,
      context_json: contextJson,
      waiting_on: waitingOn,
      badge,
      badge_label: waitingOn ? 'Chờ ' + waitingOn.who + ' duyệt' : AI_BADGE_LABEL_VI[badge],
      steps: steps.map((s) => {
        const b = stepBadge(s.status);
        return { ...s, label: AI_STEP_LABEL_VI[s.step_key], badge: b, badge_label: AI_BADGE_LABEL_VI[b] };
      }),
    };
  }

  async getRunDetail(runId: number) {
    const run = await this.repo.getRun(runId);
    if (!run) throw new NotFoundException({ error: 'run_not_found' });
    const [described, events] = await Promise.all([this.describeRun(run), this.repo.listEvents(runId, 80)]);
    return { run: described, events };
  }

  async listRuns(statuses?: string[], limit?: number) {
    const rows = await this.repo.listRuns({ statuses, limit });
    return rows.map((r) => {
      const b = runBadge(r.status);
      return {
        id: r.id,
        lead_id: r.lead_id,
        lead_name: r.lead_name,
        status: r.status,
        current_step: r.current_step,
        current_step_label: r.current_step ? AI_STEP_LABEL_VI[r.current_step] : null,
        handoff_reason: r.handoff_reason,
        badge: b,
        badge_label: AI_BADGE_LABEL_VI[b],
        updated_at: r.updated_at,
        summary_headline: str(rec(r.context_json.summary).headline, 300),
        quote_total_vnd: Number(rec(r.context_json.quote).total_vnd ?? 0) || null,
      };
    });
  }

  // ======================= human actions =======================
  private async currentWaitingStep(run: AiRunRow): Promise<AiStepRow | null> {
    const steps = await this.repo.listSteps(run.id);
    return steps.find((s) => !TERMINAL_STEP.has(s.status)) ?? null;
  }

  /** Human finished the current step (manual stage, draft review, or fixed a handoff). */
  async resume(runId: number, actor: string, note?: string) {
    const run = await this.mustRun(runId);
    if (run.status !== 'waiting_human') throw new BadRequestException({ error: 'run_not_waiting_human', status: run.status });
    const step = await this.currentWaitingStep(run);
    if (!step) throw new BadRequestException({ error: 'no_step' });
    await this.repo.patchStep(runId, step.step_key, {
      status: 'done',
      finished: true,
      output: { completed_by_human: actor, human_note: str(note, 2000) },
    });
    await this.repo.patchRun(runId, { status: 'running', handoff_code: null, handoff_reason: null, next_tick_at: new Date() });
    await this.repo.addEvent(runId, 'human_resume', actor, 'Người xử lý xác nhận xong bước ' + AI_STEP_LABEL_VI[step.step_key] + (note ? ': ' + note : ''));
    setImmediate(() => void this.processRun(runId).catch(() => undefined));
    return this.getRunDetail(runId);
  }

  /** Ask AI to redo the current (or a given earlier) step. */
  async retry(runId: number, actor: string, fromStep?: string) {
    const run = await this.mustRun(runId);
    if (run.status === 'completed' || run.status === 'cancelled') throw new BadRequestException({ error: 'run_closed' });
    const steps = await this.repo.listSteps(runId);
    let startIdx = steps.findIndex((s) => !TERMINAL_STEP.has(s.status));
    if (fromStep) {
      const idx = steps.findIndex((s) => s.step_key === fromStep);
      if (idx < 0) throw new BadRequestException({ error: 'unknown_step' });
      startIdx = idx;
    }
    if (startIdx < 0) throw new BadRequestException({ error: 'nothing_to_retry' });
    const gateIdx = steps.findIndex((s, i) => i >= startIdx && AI_GATE_STEPS.has(s.step_key));
    const endIdx = gateIdx >= 0 ? gateIdx : steps.length - 1;
    for (let i = startIdx; i <= endIdx; i += 1) {
      await this.repo.patchStep(runId, steps[i].step_key, { status: 'pending', handoff_code: null, handoff_reason: null, error_text: null });
    }
    await this.repo.patchRun(runId, { status: 'running', handoff_code: null, handoff_reason: null, next_tick_at: new Date() });
    await this.repo.addEvent(runId, 'retry', actor, 'Chạy lại AI từ bước ' + AI_STEP_LABEL_VI[steps[startIdx].step_key]);
    setImmediate(() => void this.processRun(runId).catch(() => undefined));
    return this.getRunDetail(runId);
  }

  async cancel(runId: number, actor: string, reason?: string) {
    const run = await this.mustRun(runId);
    if (run.status === 'completed' || run.status === 'cancelled') return this.getRunDetail(runId);
    await this.repo.patchRun(runId, { status: 'cancelled', handoff_reason: str(reason, 1000) || null, completed: true });
    await this.repo.addEvent(runId, 'cancelled', actor, 'Hủy AI Agent cho deal' + (reason ? ': ' + reason : ''));
    return this.getRunDetail(runId);
  }

  private async mustRun(runId: number): Promise<AiRunRow> {
    const run = await this.repo.getRun(runId);
    if (!run) throw new NotFoundException({ error: 'run_not_found' });
    return run;
  }

  // ======================= engine =======================
  /** Advance a run as far as possible (until it waits on a human, a gate, or an async job). */
  async processRun(runId: number): Promise<void> {
    if (this.processingRuns.has(runId)) return;
    this.processingRuns.add(runId);
    try {
      await this.processRunInner(runId);
    } finally {
      this.processingRuns.delete(runId);
    }
  }

  private async processRunInner(runId: number): Promise<void> {
    await this.repo.ensureStandardSteps(runId).catch((err) => this.logger.warn('upgrade run ' + runId + ' failed: ' + errMessage(err)));
    for (let guard = 0; guard < 20; guard += 1) {
      const run = await this.repo.getRun(runId);
      if (!run || run.status !== 'running') return;
      const steps = await this.repo.listSteps(runId);
      const step = steps.find((s) => !TERMINAL_STEP.has(s.status));
      if (!step) {
        await this.repo.patchRun(runId, { status: 'completed', current_step: null, completed: true });
        await this.repo.addEvent(runId, 'completed', AI_ORCH_ACTOR, 'Tất cả các bước đã xong.');
        return;
      }
      if (run.current_step !== step.step_key) await this.repo.patchRun(runId, { current_step: step.step_key });

      if (step.status === 'waiting_human' || step.status === 'failed' || step.status === 'rejected') {
        await this.repo.patchRun(runId, { status: 'waiting_human' });
        return;
      }
      if (step.status === 'waiting_approval') {
        // Old CEO-package gate rows: the standard chain has no orchestrator gate any more.
        await this.repo.patchStep(runId, step.step_key, { status: 'skipped', finished: true });
        continue;
      }

      const mode: AiMode = (run.modes_json[step.step_key] as AiMode) ?? 'ai_draft';
      const stage = AI_STEP_STAGE[step.step_key];
      if (step.status === 'pending' && stage && mode === 'manual') {
        await this.handoff(run, step.step_key, 'stage_manual',
          'Khâu "' + AI_STEP_LABEL_VI[step.step_key] + '" đang đặt Thủ công — người xử lý trong module gốc rồi bấm "Đã xử lý xong".');
        return;
      }

      const ctx = run.context_json;
      const retryInfo = rec(rec(step.output_json).retry);
      if (step.status === 'ai_running' && retryInfo.next_at && new Date(String(retryInfo.next_at)).getTime() > Date.now() + 1000) {
        await this.repo.patchRun(runId, { next_tick_at: new Date(String(retryInfo.next_at)) });
        return;
      }
      let result: StepResult;
      this.llmTrace = { runId, step: step.step_key, failovers: [] };
      try {
        if (step.status === 'pending') {
          await this.repo.patchStep(runId, step.step_key, { status: 'ai_running', started: true, incAttempt: true });
          result = await this.executeStep(run, step.step_key, ctx, mode);
        } else {
          result = await this.pollStep(run, step.step_key, ctx, mode);
        }
      } catch (err) {
        result = { kind: 'handoff', code: 'module_error', reason: 'Lỗi khi xử lý: ' + errMessage(err) };
      }
      const usedLlm = this.llmTrace?.used;
      this.llmTrace = null;
      const rout = (result as { output?: Record<string, unknown> }).output;
      if (usedLlm && rout && !('llm_used' in rout)) {
        (result as { output?: Record<string, unknown> }).output = { ...rout, llm_used: { provider: usedLlm.provider, model: usedLlm.model, label: AI_PROVIDER_LABEL_VI[usedLlm.provider] ?? usedLlm.provider } };
      }

      if ('context' in result && result.context && Object.keys(result.context).length) await this.repo.patchRun(runId, {}, result.context);
      if (result.kind === 'poll') {
        await this.repo.patchStep(runId, step.step_key, { output: result.output ?? {} });
        await this.repo.patchRun(runId, { next_tick_at: new Date(Date.now() + (result.delayMs ?? 20_000)) });
        return;
      }
      if (result.kind === 'retry') {
        const prev = Number(retryInfo.count ?? 0) || 0;
        const count = prev + 1;
        if (count >= LLM_MAX_ATTEMPTS) {
          const cleaned = { ...rec(step.output_json) };
          delete cleaned.retry;
          await this.repo.setStepOutput(runId, step.step_key, cleaned);
          await this.handoff(run, step.step_key, 'llm_error', result.reason + ' (đã tự thử lại ' + prev + ' lần)');
          return;
        }
        const delay = retryDelayMs(count);
        const nextAt = new Date(Date.now() + delay);
        await this.repo.patchStep(runId, step.step_key, {
          status: 'ai_running',
          error_text: result.reason.slice(0, 1000),
          output: {
            retry: {
              count,
              next_attempt: count + 1,
              max_attempts: LLM_MAX_ATTEMPTS,
              next_at: nextAt.toISOString(),
              last_error: result.reason.slice(0, 500),
              label: 'Đang thử lại (lần ' + (count + 1) + '/' + LLM_MAX_ATTEMPTS + ') do AI quá tải',
            },
          },
        });
        await this.repo.patchRun(runId, { status: 'running', current_step: step.step_key, next_tick_at: nextAt });
        await this.repo.addEvent(
          runId,
          'llm_retry_scheduled',
          AI_ORCH_ACTOR,
          AI_STEP_LABEL_VI[step.step_key] + ': Đang thử lại (lần ' + (count + 1) + '/' + LLM_MAX_ATTEMPTS + ') do AI quá tải, sau ' + Math.round(delay / 60000) + ' phút. ' + result.reason.slice(0, 300),
        );
        return;
      }
      if (retryInfo.count) {
        const cleaned = { ...rec(step.output_json) };
        delete cleaned.retry;
        await this.repo.setStepOutput(runId, step.step_key, cleaned);
      }
      if (result.kind === 'handoff') {
        if (result.output) await this.repo.patchStep(runId, step.step_key, { output: result.output });
        await this.handoff(run, step.step_key, result.code, result.reason);
        return;
      }
      if (result.kind === 'rewind') {
        const from = steps.findIndex((s) => s.step_key === result.to);
        const upto = steps.findIndex((s) => s.step_key === step.step_key);
        for (let i = Math.max(0, from); i <= upto; i += 1) {
          await this.repo.patchStep(runId, steps[i].step_key, { status: 'pending', handoff_code: null, handoff_reason: null, error_text: null });
        }
        await this.repo.addEvent(runId, 'rework', AI_ORCH_ACTOR, result.reason + ' — AI làm lại từ bước ' + AI_STEP_LABEL_VI[result.to] + '.');
        await this.notifyRunOwner(run, 'AI làm lại theo yêu cầu — Lead #' + run.lead_id, result.reason);
        continue;
      }
      if (result.kind === 'skip') {
        await this.repo.patchStep(runId, step.step_key, { status: 'skipped', finished: true, output: { ...(result.output ?? {}), skip_reason: result.reason } });
        await this.repo.addEvent(runId, 'step_skipped', AI_ORCH_ACTOR, AI_STEP_LABEL_VI[step.step_key] + ': ' + result.reason);
        continue;
      }
      // done
      // Standard chain: the human review is the normal CRM approval (Sales / CEO / GDKD), not an extra orchestrator stop.
      if (stage && mode === 'ai_draft' && !result.skipDraftReview && run.approval_policy !== 'standard_chain') {
        await this.repo.patchStep(runId, step.step_key, { output: result.output ?? {} });
        await this.handoff(run, step.step_key, 'draft_review',
          'AI đã soạn xong "' + AI_STEP_LABEL_VI[step.step_key] + '" — chờ người xem/sửa rồi bấm "Đã xử lý xong" để đi tiếp.');
        return;
      }
      await this.repo.patchStep(runId, step.step_key, { status: 'done', finished: true, output: result.output ?? {}, error_text: null });
      await this.repo.addEvent(runId, 'step_done', AI_ORCH_ACTOR, 'AI xong bước ' + AI_STEP_LABEL_VI[step.step_key] + (usedLlm ? ' (' + (AI_PROVIDER_LABEL_VI[usedLlm.provider] ?? usedLlm.provider) + ' · ' + usedLlm.model + ')' : ''), usedLlm ? { provider: usedLlm.provider, model: usedLlm.model } : {});
    }
  }

  private async handoff(run: AiRunRow, key: AiStepKey, code: AiHandoffCode, reason: string): Promise<void> {
    await this.repo.patchStep(run.id, key, { status: 'waiting_human', handoff_code: code, handoff_reason: reason });
    await this.repo.patchRun(run.id, { status: 'waiting_human', current_step: key, handoff_code: code, handoff_reason: reason });
    await this.repo.addEvent(run.id, 'handoff', AI_ORCH_ACTOR, 'Chờ người xử lý (' + code + '): ' + reason);
    if (code !== 'draft_review' && code !== 'stage_manual') {
      await this.notifyRunOwner(run, 'AI Agent cần người xử lý — Lead #' + run.lead_id, reason);
    } else {
      await this.notifyRunOwner(run, 'Chờ người xử lý: ' + AI_STEP_LABEL_VI[key] + ' — Lead #' + run.lead_id, reason);
    }
  }

  // ======================= LLM helper =======================
  // provider failover bookkeeping for the step currently running
  private llmTrace: { runId: number; step: AiStepKey; used?: { provider: AiProvider; model: string }; failovers: Array<Record<string, unknown>> } | null = null;
  private readonly memCooldown = new Map<AiProvider, number>();

  private async providerConfigured(p: AiProvider, settings: AiOrchSettings): Promise<{ ok: boolean; geminiKey: string | null; custom: { baseUrl: string; apiKey: string | null } | null; why: string }> {
    if (p === 'gemini') {
      const k = (await this.repo.getGeminiKey()).key;
      return { ok: Boolean(k), geminiKey: k, custom: null, why: 'chưa có Gemini API key' };
    }
    if (p === 'custom') {
      const k = await this.repo.getCustomKey();
      const ok = Boolean(settings.custom_base_url && k && settings.custom_model);
      return { ok, geminiKey: null, custom: { baseUrl: settings.custom_base_url, apiKey: k }, why: 'chưa cấu hình đủ Base URL / API key / tên model' };
    }
    return { ok: true, geminiKey: null, custom: null, why: '' };
  }

  private async llmJson(step: AiStepKey, task: string, payload: unknown, schema: string, stub: () => Record<string, unknown>) {
    const allowStub = envFlag('PTT_AI_ORCH_ALLOW_STUB', false);
    const timeoutMs = Number(process.env.PTT_AI_ORCH_LLM_TIMEOUT_MS ?? 120000) || 120000;
    const userContent = [
      'NHIỆM VỤ: ' + task,
      'SCHEMA JSON BẮT BUỘC: ' + schema,
      'DỮ LIỆU CRM (JSON): ' + trimJson(payload),
    ].join('\n\n');
    const settings = await this.repo.getSettings();
    const primary = resolveStepProvider(step, settings);
    const health = await this.repo.getProviderHealth();
    const now = Date.now();
    for (const p of AI_PROVIDERS_FO) {
      const mc = this.memCooldown.get(p);
      if (mc && mc > now && !health[p]?.cooldown_until) health[p] = { ...(health[p] ?? {}), cooldown_until: new Date(mc).toISOString() };
    }
    const plan = planProviderOrder(primary, settings.provider_failover ?? [], health, now);
    const trace = this.llmTrace;
    const failures: string[] = [];
    let lastErr: unknown = null;
    let sawTransient = false;
    let notConfiguredPrimary: OrchLlmError | null = null;

    for (const provider of plan.order) {
      const cfg = await this.providerConfigured(provider, settings);
      if (!cfg.ok) {
        failures.push(AI_PROVIDER_LABEL_VI[provider] + ': ' + cfg.why);
        if (provider === primary) {
          notConfiguredPrimary = new OrchLlmError(
            'Khâu "' + AI_STEP_LABEL_VI[step] + '" được đặt dùng ' + AI_PROVIDER_LABEL_VI[provider] + ' nhưng ' + cfg.why + '. CEO/Admin cấu hình tại Cài đặt AI Agent quản lý.',
            provider === 'gemini' ? 'gemini_key_missing' : 'custom_not_configured',
          );
        }
        continue;
      }
      const model = provider === 'gemini' ? settings.gemini_model : provider === 'custom' ? settings.custom_model : settings.openai_model;
      try {
        const res = await this.orchLlm.completeJson({
          provider,
          model,
          geminiKey: cfg.geminiKey,
          custom: cfg.custom,
          systemPrompt: step === 'qa_check' ? QA_SYSTEM_PROMPT : buildStepSystemPrompt(step),
          userContent,
          stubJson: stub,
          timeoutMs,
          maxTokens: step === 'qa_check' ? 1500 : Number(process.env.PTT_AI_ORCH_MAX_TOKENS ?? 6000) || 6000,
          temperature: 0.3,
        });
        if (res.stubMode && !allowStub) {
          throw new OrchLlmError(
            'AI của CRM chưa có key: cần AI_LLM_API_KEY (hoặc PTT_AI_LLM_API_KEY) trong services/ptt-crm-api/.env — cùng key mà các tính năng AI hiện có đang dùng. (PTT_AI_ORCH_ALLOW_STUB=1 chỉ để test bằng dữ liệu giả.)',
            'llm_not_configured',
          );
        }
        if (trace) trace.used = { provider: res.provider, model: res.modelName };
        // success: clear cooldown / error badge for this provider
        if (health[provider]?.cooldown_until || health[provider]?.error_kind) {
          const h = { ...health };
          h[provider] = {};
          await this.repo.saveProviderHealth(h).catch(() => undefined);
        }
        this.memCooldown.delete(provider);
        return {
          parsed: res.parsed,
          model: res.modelName,
          stub: res.stubMode,
          provider: res.provider,
          provider_label: AI_PROVIDER_LABEL_VI[res.provider as AiProvider] ?? res.provider,
          failovers: trace ? trace.failovers.filter((f) => f.step === step) : [],
          fallback: provider !== primary ? 'failover_from_' + primary : '',
        };
      } catch (err) {
        if (err instanceof OrchLlmError && err.code !== 'llm_error') throw err;
        lastErr = err;
        const msg = errMessage(err);
        const cls = classifyLlmError(msg);
        failures.push(AI_PROVIDER_LABEL_VI[provider] + ' (' + model + '): ' + msg.slice(0, 200));
        const entry = { step, from: provider, model, class: cls, error: msg.slice(0, 300), at: new Date().toISOString() };
        if (trace) trace.failovers.push(entry);
        if (cls === 'transient') sawTransient = true;
        if (cls === 'other') break;
        const h = await this.repo.getProviderHealth();
        if (cls === 'billing_auth') {
          h[provider] = { ...(h[provider] ?? {}), error_kind: 'key_or_billing', error_at: new Date().toISOString(), error_message: msg.slice(0, 300) };
        } else {
          const until = Date.now() + PROVIDER_COOLDOWN_MS;
          this.memCooldown.set(provider, until);
          h[provider] = { ...(h[provider] ?? {}), cooldown_until: new Date(until).toISOString() };
        }
        await this.repo.saveProviderHealth(h).catch(() => undefined);
        if (trace && trace.runId) {
          await this.repo.addEvent(
            trace.runId,
            'provider_failover',
            AI_ORCH_ACTOR,
            AI_STEP_LABEL_VI[step] + ': ' + AI_PROVIDER_LABEL_VI[provider] + ' lỗi ' + (cls === 'billing_auth' ? 'key/hết tiền' : 'tạm thời') + ' — chuyển sang AI dự phòng tiếp theo.',
            entry,
          ).catch(() => undefined);
        }
      }
    }
    if (!lastErr && notConfiguredPrimary && failures.length && plan.order.length === 1) throw notConfiguredPrimary;
    if (!lastErr && notConfiguredPrimary && !failures.some((f) => f.includes('LLM'))) {
      // primary not configured and no backup produced a call
      if (failures.length <= 1 || plan.order.every((p) => p === primary)) throw notConfiguredPrimary;
    }
    const summary = 'Tất cả AI dự phòng đều lỗi: ' + failures.join(' | ');
    if (sawTransient && lastErr) throw new Error(summary + ' [transient-all]');
    if (!lastErr && notConfiguredPrimary) throw notConfiguredPrimary;
    throw lastErr instanceof Error ? new Error(summary) : new Error(summary);
  }

  private async runLlm(
    step: AiStepKey,
    task: string,
    payload: unknown,
    schema: string,
    stub: () => Record<string, unknown>,
  ): Promise<{ ok: true; parsed: Record<string, unknown>; meta: Record<string, unknown> } | { ok: false; result: StepResult }> {
    try {
      const out = await this.llmJson(step, task, payload, schema, stub);
      return { ok: true, parsed: cleanListsDeep(out.parsed), meta: { model: out.model, stub: out.stub, provider: out.provider, provider_label: out.provider_label, ...(out.failovers && out.failovers.length ? { failovers: out.failovers } : {}), ...(out.fallback ? { fallback: out.fallback } : {}) } };
    } catch (err) {
      const c = (err as { code?: string }).code;
      if (c === 'gemini_key_missing') {
        return { ok: false, result: { kind: 'handoff', code: 'gemini_key_missing', reason: errMessage(err) } };
      }
      if (c === 'custom_not_configured') {
        return { ok: false, result: { kind: 'handoff', code: 'custom_not_configured', reason: errMessage(err) } };
      }
      const code = c === 'llm_not_configured' ? 'llm_not_configured' : 'llm_error';
      const msg = errMessage(err);
      if (code === 'llm_error' && isTransientLlmError(msg)) {
        return { ok: false, result: { kind: 'retry', reason: 'AI lỗi: ' + msg } };
      }
      return { ok: false, result: { kind: 'handoff', code, reason: 'AI lỗi: ' + msg } };
    }
  }

  // ======================= steps =======================
  private async executeStep(run: AiRunRow, key: AiStepKey, ctx: Ctx, mode: AiMode): Promise<StepResult> {
    void mode;
    switch (key) {
      case 'brief':
        return this.stepBrief(run);
      case 'solution':
        return this.stepSolution(run, ctx);
      case 'solution_submit':
        return this.stepSolutionSubmit(run);
      case 'solution_review':
        return this.pollSolutionReview(run);
      case 'quote':
        return this.stepQuote(run, ctx);
      case 'contract':
        return this.stepContract(run, ctx);
      case 'qa_check':
        return this.stepQa(run, ctx);
      case 'quote_submit':
        return this.stepQuoteSubmit(run, ctx);
      case 'quote_review':
        return this.pollQuoteReview(run);
      case 'delivery_start':
        return this.stepDeliveryStart(run, ctx);
      case 'contract_submit':
        return this.stepContractSubmit(run, ctx);
      case 'contract_review':
        return this.pollContractReview(run);
      case 'leader_accept':
        return this.stepLeaderAccept(run);
      case 'mkt_plan':
        return this.stepMktPlan(run, ctx);
      case 'mkt_plan_review':
        return this.pollMktPlanReview(run, ctx);
      case 'impl_plan':
        return this.stepImplPlan(run);
      case 'impl_plan_review':
        return this.pollImplPlanReview(run);
      case 'impl_activate':
        return this.stepImplActivate(run);
      default:
        return { kind: 'skip', reason: 'Bước cũ (gói CEO) đã bỏ — AI đi theo luồng chuẩn của CRM.' };
    }
  }

  private async pollStep(run: AiRunRow, key: AiStepKey, ctx: Ctx, mode: AiMode): Promise<StepResult> {
    // Wait steps re-read the human markers; a synchronous step interrupted by a restart runs again.
    return this.executeStep(run, key, ctx, mode);
  }

  private async stepBrief(run: AiRunRow): Promise<StepResult> {
    const sales = await this.loadUsableSalesBrief(run.lead_id, run.context_json?.brief_source === 'sales_brief');
    if (sales) {
      const brief = cleanListsDeep(salesBriefToOrchBrief(sales.brief as SalesBriefLike, sales.service_slug));
      return {
        kind: 'done',
        skipDraftReview: true,
        output: { brief, source: 'sales_brief', note: 'Dùng brief Sales đã nộp — bỏ qua bước AI tóm tắt brief.' },
        context: { brief, brief_source: 'sales_brief' },
      };
    }
    const { lead, presales } = await this.repo.loadLeadContext(run.lead_id);
    if (!lead) return { kind: 'handoff', code: 'missing_data', reason: 'Không tìm thấy lead #' + run.lead_id };
    const payload = { lead: this.publicLead(lead), presales: presales ? this.publicPresales(presales) : null };
    const llm = await this.runLlm('brief', 'Tóm tắt brief khách hàng vừa chốt: nhu cầu, mục tiêu, ngân sách dự kiến, dịch vụ quan tâm, timeline, người quyết định, rủi ro.', payload,
      '{"customer_name":string,"industry":string,"needs":string[],"goals":string[],"budget_hint":string,"services_interested":string[],"timeline":string,"decision_makers":string[],"risks":string[],"special_requests":string[],"missing":string[],"blocking":boolean}',
      () => ({ customer_name: str(lead.full_name), needs: ['(stub) nhu cầu từ CRM'], goals: [], services_interested: [str(presales?.service_slug)], missing: [], blocking: false }));
    if (!llm.ok) return llm.result;
    const brief = { ...llm.parsed, service_slug: str(presales?.service_slug, 200) || null };
    if (llm.parsed.blocking === true) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Thiếu dữ liệu bắt buộc: ' + strList(llm.parsed.missing).join('; '), output: { brief }, context: { brief } };
    }
    return { kind: 'done', output: { brief, ...llm.meta }, context: { brief } };
  }

  // ======================= standard chain: AI acts as the AM =======================
  /** Identity of the AI Account Manager (crm_staff.is_ai_agent + staff_users) used to call the CRM services. */
  private async aiAm(): Promise<{ staffId: number; actor: string; name: string; user: StaffJwtPayload } | null> {
    const s = await this.repo.getAiStaff(AI_AM_PERSONA);
    if (!s || !s.user_id || !(s.position_id > 0)) return null;
    const now = Math.floor(Date.now() / 1000);
    return {
      staffId: s.staff_id,
      actor: s.email,
      name: s.name,
      user: { sub: s.user_id, email: s.email, display_name: s.name, position_id: s.position_id, token_type: 'access', iat: now, exp: now + 900 },
    };
  }

  /** Identity of the AI Marketing Leader (crm_staff.is_ai_agent, MKL position) used to run Triển khai steps. */
  private async aiLeader(): Promise<{ staffId: number; actor: string; name: string; user: StaffJwtPayload } | null> {
    const s = await this.repo.getAiStaff(AI_LEADER_PERSONA);
    if (!s || !s.user_id || !(s.position_id > 0)) return null;
    const now = Math.floor(Date.now() / 1000);
    return {
      staffId: s.staff_id,
      actor: s.email,
      name: s.name,
      user: { sub: s.user_id, email: s.email, display_name: s.name, position_id: s.position_id, token_type: 'access', iat: now, exp: now + 900 },
    };
  }

  private aiStaffMissing(label = 'AI Account Manager', migration = '20261218090000_ai_staff_agents.sql'): StepResult {
    return {
      kind: 'handoff',
      code: 'ai_staff_missing',
      reason: `Chưa có nhân sự AI "${label}" trong CRM (chạy migration ${migration}) — AI chưa thể đảm nhận bước này.`,
    };
  }

  private leadHref(leadId: number): string {
    return '/crm/leads/' + leadId;
  }

  /** Sales chose "Giao AI": the AI AM takes the Solution case through the normal claim. Returns a handoff when it must not. */
  private async ensureAiSolutionOwner(run: AiRunRow, ai: { staffId: number; actor: string; user: StaffJwtPayload }): Promise<StepResult | null> {
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (!snap) return { kind: 'handoff', code: 'missing_data', reason: 'Lead chưa có pre-sales — Sales cần "Giao AI" (nộp brief) trước.' };
    const ps = snap.presales;
    const hs = str(ps.handoff_status, 40);
    const owner = Number(ps.solution_owner_staff_id ?? 0);
    if (hs === 'pending') {
      if (owner !== ai.staffId) await this.repo.assignUnclaimedSolutionToAi(ps.id, ai.staffId);
      await this.funnel.claimSolution(run.lead_id, ai.staffId, ai.actor, ai.user);
      await this.repo.addEvent(run.id, 'ai_claimed', ai.actor, 'AI Account Manager nhận case Solution (như AM bấm "Nhận case").');
      return null;
    }
    if (hs === 'with_solution') {
      if (owner === ai.staffId) return null;
      if (rec(run.context_json.started_meta).via === 'am_continue' || run.context_json.ai_takeover_allowed === true) {
        await this.repo.handOverClaimedSolutionToAi(ps.id, ai.staffId);
        await this.repo.addEvent(run.id, 'ai_claimed', ai.actor, 'AM giao case Solution cho AI Account Manager làm tiếp.');
        return null;
      }
      const name = (await this.repo.staffName(owner)) || 'AM #' + owner;
      return {
        kind: 'handoff',
        code: 'human_owner',
        reason: 'Case Solution đang do ' + name + ' phụ trách — AI không giành case. Người phụ trách làm tiếp trên màn Solution, hoặc bấm "Giao AI làm tiếp".',
      };
    }
    return {
      kind: 'handoff',
      code: 'missing_data',
      reason: 'Lead chưa ở bước AM làm Solution (trạng thái hiện tại: ' + (hs || 'chưa giao Solution') + ') — Sales cần bấm "Giao AI" để chuyển sang Solution.',
    };
  }

  /** Write the Solution into the preliminary marketing plan as the "Solution AI" draft (same place the AM screen uses). */
  private async writeSolutionDraft(leadId: number, ai: { user: StaffJwtPayload }, solution: Ctx, brief: Ctx): Promise<void> {
    const mp = await this.funnel.getMarketingPlan(leadId);
    const content = planContentFromRow(mp.plan as Record<string, unknown>);
    const title = str(solution.title, 300) || 'Solution — Lead #' + leadId;
    const packed = packSolutionAi({ status: 'ready', source: 'agent', completed_at: new Date().toISOString(), title, sections: solutionSectionsFromAi(solution, brief) });
    const kpis = arr(solution.kpis).map((k) => [str(rec(k).name, 200), str(rec(k).target, 200)].filter(Boolean).join(': ')).filter(Boolean);
    await this.funnel.patchMarketingPlan(
      leadId,
      {
        name: content.name || title,
        ...(content.north_star || content.objectives ? {} : { objectives: kpis.join('\n') || str(solution.executive_overview, 1000) }),
        strategy_framework: mergeSolutionAiIntoStrategy(content.strategy_framework, packed),
      },
      ai.user,
    );
  }

  /** Export the Solution PDF (same generator as "Xuất PDF") and attach it to the plan's Solution files. */
  private async attachSolutionPdf(leadId: number, ai: { user: StaffJwtPayload }): Promise<{ ok: boolean; name?: string; note?: string }> {
    const out = await this.funnel.exportSolutionProposal(leadId, ai.user);
    const mp = await this.funnel.getMarketingPlan(leadId);
    const content = planContentFromRow(mp.plan as Record<string, unknown>);
    const others = parseSolutionStoredFiles(content.strategy_framework).filter((f) => f.id !== AI_SOLUTION_FILE_ID);
    if (others.length >= SOLUTION_FILE_MAX_COUNT) return { ok: false, note: 'Kế hoạch đã đủ ' + SOLUTION_FILE_MAX_COUNT + ' file — không đính kèm thêm PDF.' };
    const file = { id: AI_SOLUTION_FILE_ID, name: out.filename, mime: 'application/pdf', data_url: 'data:application/pdf;base64,' + out.buffer.toString('base64'), size: out.buffer.length };
    await this.funnel.patchMarketingPlan(leadId, { strategy_framework: { ...content.strategy_framework, mkt_files: JSON.stringify([...others, file]) } }, ai.user);
    return { ok: true, name: out.filename };
  }

  private async stepSolution(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const ai = await this.aiAm();
    if (!ai) return this.aiStaffMissing();
    const snap0 = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (snap0?.presales.solution_approved_at) {
      return { kind: 'done', skipDraftReview: true, output: { note: 'Sales đã duyệt Solution — không soạn lại.' } };
    }
    if (str(snap0?.presales.handoff_status, 40) === 'released') {
      return { kind: 'done', skipDraftReview: true, output: { note: 'Solution đã nộp cho Sales — chờ Sales duyệt.' } };
    }
    const owner = await this.ensureAiSolutionOwner(run, ai);
    if (owner) return owner;
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    const revision = str(snap?.presales.solution_revision_note, 500);
    const llm = await this.runLlm('solution',
      'Đề xuất giải pháp marketing tổng thể cho khách (chiến lược, kênh, phạm vi dịch vụ, lộ trình, KPI). Không nêu giá.' +
        (revision ? ' Sales yêu cầu chỉnh Solution: "' + revision + '" — sửa đúng các điểm này, giữ phần còn lại.' : ''),
      { brief: ctx.brief, ...(revision ? { revision_request: revision, previous_solution: compactForQa(rec(ctx.solution)) } : {}) },
      '{"title":string,"executive_overview":string,"strategy":string,"channels":string[],"scope_items":string[],"phases":[{"name":string,"duration":string,"deliverables":string[]}],"kpis":[{"name":string,"target":string}],"assumptions":string[],"missing":string[],"blocking":boolean}',
      () => ({ title: '(stub) Giải pháp', executive_overview: 'stub', strategy: 'stub', channels: ['facebook'], scope_items: ['Fanpage'], phases: [], kpis: [{ name: 'Leads', target: '100/tháng' }], blocking: false }));
    if (!llm.ok) return llm.result;
    if (llm.parsed.blocking === true) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Thiếu dữ liệu để dựng giải pháp: ' + strList(llm.parsed.missing).join('; '), context: { solution: llm.parsed } };
    }
    await this.writeSolutionDraft(run.lead_id, ai, llm.parsed, rec(ctx.brief));
    return {
      kind: 'done',
      skipDraftReview: true,
      output: { solution: llm.parsed, written_to: 'Kế hoạch MKT sơ bộ (Solution AI)', ...(revision ? { revision_request: revision } : {}), ...llm.meta },
      context: { solution: llm.parsed },
    };
  }

  /** Nộp Solution cho Sales: completeness check (solutionSubmitGaps) + Solution PDF, then release-to-sales. */
  private async stepSolutionSubmit(run: AiRunRow): Promise<StepResult> {
    const ai = await this.aiAm();
    if (!ai) return this.aiStaffMissing();
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (!snap) return { kind: 'handoff', code: 'missing_data', reason: 'Lead chưa có pre-sales.' };
    if (snap.presales.solution_approved_at || str(snap.presales.handoff_status, 40) === 'released') {
      return { kind: 'done', skipDraftReview: true, output: { note: 'Solution đã nộp cho Sales.' } };
    }
    const owner = await this.ensureAiSolutionOwner(run, ai);
    if (owner) return owner;
    let pdf: { ok: boolean; name?: string; note?: string } = { ok: false };
    try {
      pdf = await this.attachSolutionPdf(run.lead_id, ai);
    } catch (err) {
      pdf = { ok: false, note: 'Không xuất được PDF Solution: ' + errMessage(err) };
    }
    const plan = await this.funnelPg.getPreliminaryPlan(snap.presales.id);
    const gaps = solutionSubmitGaps(plan);
    if (gaps.length) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Chưa nộp được Solution cho Sales: ' + [...gaps, pdf.note].filter(Boolean).join(' '), output: { solution_pdf: pdf } };
    }
    await this.funnel.releaseToSales(run.lead_id, ai.staffId, ai.actor, ai.user);
    return {
      kind: 'done',
      skipDraftReview: true,
      output: { released_to_sales: true, solution_pdf: pdf },
      context: { files: { ...rec(run.context_json.files), solution_pdf: pdf.name ?? null, solution: pdf.name ?? 'Solution AI trong Kế hoạch MKT sơ bộ' } },
    };
  }

  /** Waits for Sales: approve-solution → done; request-solution-edits → AI rewrites the Solution. */
  private async pollSolutionReview(run: AiRunRow): Promise<StepResult> {
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (!snap) return { kind: 'handoff', code: 'missing_data', reason: 'Lead chưa có pre-sales.' };
    const state = solutionWaitState(snap.presales as unknown as Record<string, unknown>);
    if (state === 'approved') {
      return { kind: 'done', skipDraftReview: true, output: { approved_at: snap.presales.solution_approved_at, approved_by: 'Sales (màn Solution)' }, context: { waiting_on: null } };
    }
    if (state === 'edits_requested') {
      const note = str(snap.presales.solution_revision_note, 500);
      return { kind: 'rewind', to: 'solution', reason: 'Sales yêu cầu chỉnh Solution' + (note ? ': ' + note : ''), context: { waiting_on: null } };
    }
    if (state === 'waiting_sales') {
      const waiting: AiWaitingOn = { step: 'solution_review', who: 'Sales', label: 'Chờ Sales duyệt Solution (Approve hoặc Yêu cầu chỉnh) trên màn lead', href: this.leadHref(run.lead_id), since: str(rec(snap.presales).solution_released_at, 40) || undefined };
      return { kind: 'poll', delayMs: 15_000, output: { waiting_on: waiting }, context: { waiting_on: waiting } };
    }
    return { kind: 'handoff', code: 'missing_data', reason: 'Solution không còn ở bước chờ Sales duyệt (trạng thái: ' + (str(snap.presales.handoff_status, 40) || 'trống') + ').', context: { waiting_on: null } };
  }

  /** Bảng báo giá: accept-quote-case, AI picks price-list items, save quote_sheet (same as the AM quote screen). */
  private async stepQuote(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const ai = await this.aiAm();
    if (!ai) return this.aiStaffMissing();
    const settingsThreshold = Number(ctx.value_threshold_vnd ?? (await this.repo.getSettings()).value_threshold_vnd);
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (!snap) return { kind: 'handoff', code: 'missing_data', reason: 'Lead chưa có pre-sales.' };
    const ps = snap.presales;
    if (ps.quote_approved_at || ps.contract_created_at || ps.contract_signed_at) {
      const files = await this.liveDealFiles(run.lead_id, rec(ctx.files));
      return { kind: 'done', skipDraftReview: true, output: { note: 'CEO đã duyệt báo giá.', files }, context: { files } };
    }
    if (ps.quote_sent_back_at) {
      const files = await this.liveDealFiles(run.lead_id, rec(ctx.files));
      return { kind: 'done', skipDraftReview: true, output: { note: 'Báo giá đã nộp CEO — chờ CEO duyệt.', files }, context: { files } };
    }
    if (!ps.solution_approved_at) return { kind: 'handoff', code: 'missing_data', reason: 'Sales chưa duyệt Solution — chưa lập báo giá.' };
    if (!ps.quote_accepted_at) {
      await this.funnel.acceptQuoteCase(run.lead_id, ai.staffId, ai.user);
      await this.repo.addEvent(run.id, 'ai_quote_accepted', ai.actor, 'AI Account Manager nhận case báo giá (như AM bấm "Nhận case báo giá").');
    } else if (ps.quote_assignee_staff_id && Number(ps.quote_assignee_staff_id) !== ai.staffId) {
      const name = (await this.repo.staffName(Number(ps.quote_assignee_staff_id))) || 'AM #' + ps.quote_assignee_staff_id;
      return { kind: 'handoff', code: 'human_owner', reason: 'Case báo giá đang do ' + name + ' phụ trách — AI không giành case.' };
    }
    const changeNote = str(ps.quote_change_note, 500);
    const catalog = await this.quoteCatalogForDeal(run, ctx);
    const llm = await this.runLlm('quote',
      'Chọn các hạng mục cụ thể trong BẢNG GIÁ CRM cho giải pháp. KHÔNG được đưa ra con số giá. Trả về selected_items = [{code, qty}] (code phải đúng như trong price_list_items, qty là số lượng hoặc số tháng). Không chọn toàn bộ danh sách nếu không cần. Các hạng mục sales_selected_items đã được Sales chọn sẽ được giữ nguyên. Nếu khách cần hạng mục ngoài bảng giá / giá đặc biệt / chiết khấu riêng → non_standard=true.' +
        (changeNote ? ' CEO yêu cầu chỉnh báo giá: "' + changeNote + '" — sửa đúng yêu cầu này.' : ''),
      {
        brief: ctx.brief,
        solution: compactForQa(rec(ctx.solution)),
        price_list_items: catalog.promptItems,
        sales_selected_items: catalog.salesItems.map((i) => ({ code: i.code, name: i.task })),
        ...(changeNote ? { ceo_change_request: changeNote, previous_quote_codes: arr(rec(ctx.quote).lines).map((l) => rec(l).item_code).filter(Boolean) } : {}),
      },
      '{"rationale":string,"proposal_narrative":string,"non_standard":boolean,"non_standard_reasons":string[],"selected_items":[{"code":string,"qty":number}]}',
      () => ({ rationale: '(stub)', proposal_narrative: '(stub)', non_standard: false, non_standard_reasons: [], selected_items: catalog.promptItems.slice(0, 3).map((i) => ({ code: i.code, qty: 1 })) }));
    if (!llm.ok) return llm.result;
    const picks: Array<{ code: string; qty?: number }> = [
      ...catalog.salesItems.map((i) => ({ code: i.code })),
      ...arr(llm.parsed.selected_items).map((x) => ({ code: str(rec(x).code, 60), qty: Number(rec(x).qty ?? 0) || undefined })),
    ].filter((p) => p.code);
    const items = await this.repo.quoteCatalogItemsByCodes(picks.map((p) => p.code));
    const months = monthsFromText(rec(ctx.brief).timeline, rec(ctx.solution).timeline);
    const built = buildQuoteSheetBody({ picks, catalog: items, staffId: ai.staffId, months });
    const missingItems = [...catalog.missing, ...built.missing];
    if (!built.included) {
      return { kind: 'handoff', code: 'non_standard_pricing', reason: 'Không dựng được bảng báo giá từ bảng giá CRM: ' + (missingItems.join('; ') || 'AI không chọn được hạng mục nào.'), output: { quote_draft: llm.parsed, ...llm.meta } };
    }
    await this.funnel.saveQuoteSheet(run.lead_id, ai.staffId, built.body, ai.user);
    const view = await this.funnel.getQuoteSheet(run.lead_id, undefined, ai.user);
    const rows = (view?.groups ?? []).flatMap((g) => g.rows).filter((r) => r.included);
    const quote = {
      source: 'quote_sheet',
      price_source: 'crm_price_list',
      total_vnd: Number(view?.grand_total_vnd ?? 0),
      lines_subtotal_vnd: Number(view?.total_vnd ?? 0),
      vat_vnd: Number(view?.vat_vnd ?? 0),
      total_note: 'total_vnd là tổng thanh toán (sau khuyến mãi, gồm VAT) của bảng báo giá; lines_subtotal_vnd là tổng các việc trước VAT.',
      service_codes: view?.selected_service_codes ?? built.body.service_codes,
      included_count: Number(view?.included_count ?? 0),
      missing_staff_count: Number(view?.missing_staff_count ?? 0),
      lines_count: rows.length,
      lines: rows.slice(0, 40).map((r) => ({ item_code: r.item_code, name: r.task, qty: r.qty, unit: r.unit, final_price_vnd: r.amount_vnd, staff: r.staff_name })),
      rationale: str(llm.parsed.rationale, 3000),
      narrative: str(llm.parsed.proposal_narrative, 4000),
      saved_at: new Date().toISOString(),
      ...(changeNote ? { ceo_change_request: changeNote } : {}),
    };
    const lineIssues = detectNonStandardQuoteLines(rows.map((r) => ({ final_price_vnd: Number(r.amount_vnd ?? 0), is_custom: false })));
    let aiNonStandard = llm.parsed.non_standard === true;
    let aiReasons = strList(llm.parsed.non_standard_reasons);
    if (aiNonStandard && catalog.explicit && rows.length && !missingItems.length) {
      aiReasons = aiReasons.filter((r) => !/price_list_items/i.test(r));
      if (!aiReasons.length) aiNonStandard = false;
    }
    if (aiNonStandard || lineIssues.length || missingItems.length) {
      const reasons = [...aiReasons, ...lineIssues, ...(missingItems.length ? ['Không tìm thấy trong bảng giá CRM: ' + missingItems.join('; ')] : [])];
      return { kind: 'handoff', code: 'non_standard_pricing', reason: 'Báo giá cần giá/hạng mục ngoài bảng giá: ' + reasons.join('; '), output: { quote }, context: { quote } };
    }
    if (isOverValueThreshold(quote.total_vnd, settingsThreshold)) {
      return {
        kind: 'handoff',
        code: 'value_over_threshold',
        reason: 'Giá trị deal ' + quote.total_vnd.toLocaleString('vi-VN') + 'đ vượt ngưỡng ' + settingsThreshold.toLocaleString('vi-VN') + 'đ — cần người xử lý.',
        output: { quote },
        context: { quote },
      };
    }
    return { kind: 'done', skipDraftReview: true, output: { quote, ...llm.meta }, context: { quote } };
  }

  /** Price-list candidates for the deal: exact Sales item picks + items of the deal's service group(s). */
  private async quoteCatalogForDeal(run: AiRunRow, ctx: Ctx) {
    type Item = { id: number; code: string; task: string; unit: string; default_qty: number; phase_code: string; sell_price: number; group_code: string };
    const { presales } = await this.repo.loadLeadContext(run.lead_id);
    const brief = rec(ctx.brief);
    const groups = await this.repo.listLibraryGroups();
    const groupNames = new Map(groups.map((g) => [g.code, g.name]));
    const refs = collectServiceRefs(
      { presalesSlug: presales?.service_slug, briefSlug: brief.service_slug, interested: brief.services_interested },
      new Set(groupNames.keys()),
    );
    const salesItems: Item[] = [];
    const missing: string[] = [];
    const requested: string[] = [];
    const groupCodes: string[] = [];
    const explicit = refs.filter((r) => r.kind === 'item' || r.kind === 'item_code');
    const ids = explicit.filter((r) => r.kind === 'item').map((r) => (r as { id: number }).id);
    const byId = new Map((await this.repo.findLibraryItemsByIds(ids)).map((x) => [x.id, x as Item]));
    const codes = explicit.filter((r) => r.kind === 'item_code').map((r) => (r as { code: string }).code);
    const byCode = new Map((await this.repo.findLibraryItemsByCodes(codes)).map((x) => [x.code, x as Item]));
    for (const r of refs) {
      requested.push(r.raw);
      if (r.kind === 'item') {
        const it = byId.get(r.id);
        if (it) salesItems.push(it);
        else missing.push(r.raw + ' (hạng mục không tồn tại hoặc đã ngừng)');
      } else if (r.kind === 'item_code') {
        const it = byCode.get(r.code);
        if (it) salesItems.push(it);
        else missing.push(r.raw + ' (mã hạng mục không có trong bảng giá)');
      } else if (r.kind === 'group') {
        groupCodes.push(r.code);
      } else {
        missing.push(r.raw + ' (không khớp dịch vụ nào trong bảng giá CRM)');
      }
    }
    if (!refs.length) missing.push('(deal chưa chọn dịch vụ trong CRM)');
    // For explicit Sales picks, also offer the groups of those items? No: keep exact ids.
    const groupItems: Item[] = [];
    if (!explicit.length) {
      for (const g of groupCodes) {
        const list = (await this.repo.listLibraryItemsByGroup(g)) as Item[];
        if (list.length) groupItems.push(...list);
        else missing.push(g + ' (dịch vụ ' + (groupNames.get(g) ?? g) + ' chưa có hạng mục trong bảng giá)');
      }
    }
    // Related items from other active groups (e.g. image / short-video production in Content Strategy)
    // when the brief or solution asks for them, so the AI can pick them by exact code.
    const relatedItems: Item[] = [];
    if (!explicit.length) {
      const groups = relatedItemKeywords(brief.needs, brief.services_interested, brief.goals, rec(ctx.solution).scope_items, rec(ctx.solution).channels);
      const have = new Set(groupItems.map((i) => i.code));
      for (const kws of groups) {
        const rel = (await this.repo.listRelatedLibraryItems(kws, groupCodes, 6)) as Item[];
        for (const it of rel) {
          if (!have.has(it.code)) {
            have.add(it.code);
            relatedItems.push(it);
          }
        }
      }
    }
    const short = (t: string) => (t.length > 70 ? t.slice(0, 70) + '…' : t);
    const promptItems = [...groupItems, ...relatedItems].map((i) => ({ code: i.code, name: short(i.task), unit: i.unit, unit_price_vnd: i.sell_price, service: groupNames.get(i.group_code) ?? i.group_code }));
    return { salesItems, groupItems: [...groupItems, ...relatedItems], promptItems, missing, requested, explicit: explicit.length > 0 };
  }

  /** Add CRM price-list lines to the AI draft quote. Prices are computed by the quote builder from the catalog. */
  private async fillQuoteLinesFromPriceList(run: AiRunRow, ctx: Ctx, proposalId: number, tier: string, aiOut: Record<string, unknown>): Promise<PriceFillResult> {
    type Item = { id: number; code: string; task: string; unit: string; default_qty: number; phase_code: string; sell_price: number; group_code: string };
    const catalog = await this.quoteCatalogForDeal(run, ctx);
    const result: PriceFillResult = { requested: catalog.requested, missing: [...catalog.missing], errors: [], added: 0 };
    if (!catalog.requested.length) {
      const d0 = (await this.proposals.detail(proposalId)) as unknown as Record<string, unknown>;
      if (arr(d0.lines).length) return { ...result, missing: [] };
    }
    const brief = rec(ctx.brief);
    const months = monthsFromText(brief.timeline, rec(ctx.solution).timeline);
    const chosen: Array<{ item: Item; qty: number }> = [];
    const add = (item: Item, qty?: number) => {
      if (chosen.some((c) => c.item.code === item.code)) return;
      const monthly = /month|tháng|thang/i.test(item.unit);
      const q = qty && qty > 0 ? qty : monthly && months ? months : item.default_qty > 0 ? item.default_qty : 1;
      chosen.push({ item, qty: q });
    };
    if (catalog.explicit) {
      for (const it of catalog.salesItems) add(it as Item);
    } else {
      const offered = new Map((catalog.groupItems as Item[]).map((i) => [i.code, i]));
      const sel = Array.isArray(aiOut.selected_items) ? (aiOut.selected_items as unknown[]) : [];
      for (const raw of sel) {
        const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : { code: raw };
        const code = String(o.code ?? '').trim().toUpperCase();
        if (!code) continue;
        const it = offered.get(code);
        if (it) add(it, Number(o.qty ?? 0) || undefined);
        else result.missing.push(code + ' (AI chọn mã không có trong bảng giá của dịch vụ)');
      }
      if (!chosen.length && offered.size) {
        // Fallback: base items = kickoff phase (K) items of the group, else the first item.
        const base = [...offered.values()].filter((i) => i.phase_code === 'K');
        for (const it of base.length ? base : [...offered.values()].slice(0, 1)) add(it);
        result.fallback_base = true;
      }
    }
    const lines = chosen.map((c) => ({ dv_code: c.item.code, package_tier: tier, item_type: 'fee', qty: c.qty, client_visible: true }));
    const ok: typeof lines = [];
    for (const l of lines) {
      try {
        await this.proposals.putLines(proposalId, { lines: [...ok, l] } as never, { staffId: 0, staffAuthVia: 'internal', hasFinance: false });
        ok.push(l);
      } catch (err) {
        const it = chosen.find((c) => c.item.code === l.dv_code)?.item;
        result.errors.push(l.dv_code + (it?.task ? ' ' + it.task : '') + ' (' + errMessage(err).slice(0, 120) + ')');
      }
    }
    result.added = ok.length;
    try {
      result.header = await this.repo.recalcQuoteHeaderTotal(proposalId);
    } catch (err) {
      result.errors.push('Không cập nhật được tổng báo giá: ' + errMessage(err).slice(0, 120));
    }
    return result;
  }

  /**
   * Hợp đồng nháp (chosen: right after the quote sheet, before sending the quote): the existing "tạo HĐ nháp"
   * (leads-contract createDraft, as the AI AM) + the contract DOCX from the quote sheet ("Tạo file hợp đồng").
   * The contract still goes to GDKD for approval later.
   */
  private async stepContract(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const ai = await this.aiAm();
    if (!ai) return this.aiStaffMissing();
    const quote = rec(ctx.quote);
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (snap?.presales.quote_sent_back_at && !snap.presales.quote_approved_at) {
      const files = await this.liveDealFiles(run.lead_id, rec(ctx.files));
      return { kind: 'done', skipDraftReview: true, output: { note: 'Báo giá đang chờ CEO — giữ nguyên HĐ nháp.', files }, context: { files } };
    }
    const existingContractCheck = await this.contracts.getContractForLead(run.lead_id).catch(() => null);
    const existingContractStatus = String(existingContractCheck?.contract?.status ?? '').toLowerCase();
    if (snap?.presales.contract_signed_at || existingContractStatus === 'approved' || existingContractStatus === 'signed' || existingContractStatus === 'active') {
      const files = await this.liveDealFiles(run.lead_id, rec(ctx.files));
      return {
        kind: 'done',
        skipDraftReview: true,
        output: { note: 'Hợp đồng đã được duyệt/ký — giữ nguyên.', contract_id: existingContractCheck?.contract?.id ?? null, files },
        context: {
          files,
          ...(existingContractCheck?.contract ? { contract: { ...rec(ctx.contract), contract_id: existingContractCheck.contract.id } } : {}),
        },
      };
    }
    const rejectionNote = str(ctx.contract_rejection_note, 600);
    const llm = await this.runLlm('contract',
      'Soạn các điều khoản chính cho hợp đồng dựa trên MẪU HỢP ĐỒNG CHUẨN PTT (không viết lại toàn bộ mẫu). Rà soát rủi ro pháp lý. Nếu khách cần điều khoản ngoài mẫu chuẩn → custom_clauses_required=true.' +
        (rejectionNote ? ' GDKD đã từ chối hợp đồng trước đó với lý do: "' + rejectionNote + '" — chỉnh sửa đúng theo góp ý này.' : ''),
      { brief: ctx.brief, solution: compactForQa(rec(ctx.solution)), quote: compactQuoteForQa(quote), ...(rejectionNote ? { gdkd_rejection_note: rejectionNote } : {}) },
      '{"contract_title":string,"scope_summary":string,"key_terms":string[],"payment_terms":string,"duration":string,"risks":string[],"custom_clauses_required":boolean,"custom_clause_reasons":string[]}',
      () => ({ contract_title: 'Hợp đồng dịch vụ (stub)', key_terms: [], payment_terms: 'Theo mẫu chuẩn', custom_clauses_required: false, custom_clause_reasons: [] }));
    if (!llm.ok) return llm.result;
    const amount = Number(quote.total_vnd ?? 0) || undefined;
    const notes = [
      '[AI Account Manager — dựa trên mẫu HĐ chuẩn, bản nháp trước khi CEO duyệt báo giá]',
      str(llm.parsed.scope_summary, 1500),
      'Điều khoản chính: ' + strList(llm.parsed.key_terms).join(' | '),
      'Thanh toán: ' + str(llm.parsed.payment_terms, 500),
      'Thời hạn: ' + str(llm.parsed.duration, 200),
    ].join('\n').slice(0, 8000);
    let contractId = 0;
    try {
      const existing = await this.contracts.getContractForLead(run.lead_id);
      if (existing.contract) {
        contractId = Number(existing.contract.id);
        if (String(existing.contract.status ?? '') === 'draft') {
          await this.contracts
            .patchContract(contractId, run.lead_id, { ...(amount ? { amount_vnd: amount } : {}), notes } as never, ai.actor, ai.user)
            .catch(() => undefined);
        }
      } else {
        const created = await this.contracts.createDraft(
          run.lead_id,
          { title: str(llm.parsed.contract_title, 300) || undefined, amount_vnd: amount, notes },
          ai.actor,
          ai.user,
        );
        contractId = Number(created.id);
      }
    } catch (err) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Không tạo được HĐ nháp từ mẫu: ' + errMessage(err), output: { contract_draft: llm.parsed, ...llm.meta, save_error: errMessage(err).slice(0, 500) } };
    }
    let docx: string | null = null;
    try {
      const files = await this.funnel.regenerateContractDealFile(run.lead_id, ai.user);
      docx = files?.contract.current?.file_name ?? null;
    } catch (err) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Đã tạo HĐ nháp #' + contractId + ' nhưng chưa tạo được file DOCX: ' + errMessage(err), output: { contract: { contract_id: contractId, ...llm.parsed } } };
    }
    const contract = { contract_id: contractId, docx_file: docx, ...llm.parsed };
    if (llm.parsed.custom_clauses_required === true) {
      return {
        kind: 'handoff',
        code: 'non_standard_terms',
        reason: 'HĐ cần điều khoản ngoài mẫu chuẩn: ' + strList(llm.parsed.custom_clause_reasons).join('; '),
        output: { contract },
        context: { contract },
      };
    }
    return { kind: 'done', skipDraftReview: true, output: { contract, ...llm.meta }, context: { contract, contract_rejection_note: null, files: { ...rec(ctx.files), contract_docx: docx } } };
  }

  private async stepMarketingPlanDraft(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const llm = await this.runLlm('marketing_plan_draft',
      'Lập Kế hoạch Marketing cho dự án theo đúng các mục của Marketing Plan trong CRM.',
      { brief: ctx.brief, solution: ctx.solution, quote: { package_tier: rec(ctx.quote).package_tier, total_vnd: rec(ctx.quote).total_vnd } },
      '{"brief":{"goals":string,"scope":string},"research":{"market":string,"insights":string},"strategy":{"direction":string,"phases":string},"content":{"pillars":string,"topics":string},"media":{"channels":string,"monthly_budgets":string},"crm_conversion":{"funnel":string,"sla":string},"work_plan":{"items":[{"task":string,"owner_role":string,"due":string}]},"budget":{"explanation":string},"kpi":{"kpis":[{"name":string,"target":string}]},"review":{"submission_notes":string},"content_ideas":[{"title":string,"format":"social_post|carousel|video_script","key_message":string}]}',
      () => ({
        brief: { goals: '(stub) Tăng leads', scope: 'Facebook' },
        research: { market: 'stub', insights: 'stub' },
        strategy: { direction: 'stub', phases: 'Tháng 1-3' },
        content: { pillars: 'stub', topics: 'stub' },
        media: { channels: 'facebook', monthly_budgets: 'theo báo giá' },
        crm_conversion: { funnel: 'stub', sla: '2h' },
        work_plan: { items: [{ task: 'Sản xuất content', owner_role: 'AI', due: 'Tuần 1' }] },
        budget: { explanation: 'Theo báo giá CRM' },
        kpi: { kpis: [{ name: 'Leads', target: '100' }] },
        review: { submission_notes: 'AI Agent quản lý' },
        content_ideas: [{ title: 'Bài giới thiệu', format: 'social_post', key_message: 'stub' }],
      }));
    if (!llm.ok) return llm.result;
    return { kind: 'done', output: { marketing_plan: llm.parsed, ...llm.meta }, context: { mp_draft: llm.parsed } };
  }

  private async stepQa(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const llm = await this.runLlm('qa_check',
      'Kiểm tra chéo trước khi nộp báo giá cho CEO: giải pháp khớp brief? báo giá khớp phạm vi (giá lấy từ bảng giá CRM, không được sửa)? HĐ khớp báo giá? Lưu ý: quote.total_vnd là tổng thanh toán đã gồm VAT; tổng các dòng bằng lines_subtotal_vnd là bình thường, không phải lỗi. Chỉ đưa vào blocking_issues những lỗi nghiêm trọng.',
      compactForQa(cleanListsDeep({ brief: ctx.brief, solution: ctx.solution, quote: compactQuoteForQa(ctx.quote), contract: ctx.contract }) as Record<string, unknown>),
      '{"pass":boolean,"blocking_issues":string[],"warnings":string[],"score":number}',
      () => ({ pass: true, blocking_issues: [], warnings: ['(stub)'], score: 80 }));
    if (!llm.ok) return llm.result;
    const blocking = strList(llm.parsed.blocking_issues);
    if (blocking.length) {
      return { kind: 'handoff', code: 'qa_blocking', reason: 'AI tự kiểm tra phát hiện lỗi: ' + blocking.join('; '), output: { qa: llm.parsed }, context: { qa: llm.parsed } };
    }
    return { kind: 'done', skipDraftReview: true, output: { qa: llm.parsed, ...llm.meta }, context: { qa: llm.parsed } };
  }

  /**
   * Nộp báo giá cho CEO. Before send-quote-to-sales all 3 files must exist: Solution (PDF / Solution AI in the
   * preliminary plan), quote Excel and contract DOCX. Missing files are generated with the existing exports; if
   * anything is still missing the AI hands off with a Vietnamese list and does not submit.
   */
  private async stepQuoteSubmit(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const ai = await this.aiAm();
    if (!ai) return this.aiStaffMissing();
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (!snap) return { kind: 'handoff', code: 'missing_data', reason: 'Lead chưa có pre-sales.' };
    if (snap.presales.quote_approved_at || snap.presales.contract_created_at || snap.presales.contract_signed_at) {
      const files = await this.liveDealFiles(run.lead_id, rec(ctx.files));
      return { kind: 'done', skipDraftReview: true, output: { note: 'CEO đã duyệt báo giá.', files }, context: { files } };
    }
    if (snap.presales.quote_sent_back_at || snap.quote_case?.phase === 'ceo_review' || snap.quote_case?.phase === 'sale_review') {
      const files = await this.liveDealFiles(run.lead_id, rec(ctx.files));
      return { kind: 'done', skipDraftReview: true, output: { note: 'Báo giá đã nộp CEO.', files }, context: { files } };
    }
    const savedAt = str(rec(ctx.quote).saved_at, 40) || null;
    const generated: string[] = [];
    const errors: string[] = [];
    const plan = await this.funnelPg.getPreliminaryPlan(snap.presales.id);
    const hasSolution = preliminaryPlanHasSolutionFile(plan);
    let quoteFile = await this.funnelPg.latestDealFile(run.lead_id, 'quote');
    if (!quoteFile || fileIsStale(quoteFile.created_at, savedAt)) {
      try {
        await this.funnel.createQuoteDealFile(run.lead_id, ai.user);
        generated.push('file báo giá (Excel)');
      } catch (err) {
        errors.push('Không tạo được file báo giá: ' + errMessage(err));
      }
      quoteFile = await this.funnelPg.latestDealFile(run.lead_id, 'quote');
    }
    let contractFile = await this.funnelPg.latestDealFile(run.lead_id, 'contract');
    if (!contractFile || fileIsStale(contractFile.created_at, savedAt)) {
      try {
        await this.funnel.regenerateContractDealFile(run.lead_id, ai.user);
        generated.push('file hợp đồng nháp (DOCX)');
      } catch (err) {
        errors.push('Không tạo được file hợp đồng: ' + errMessage(err));
      }
      contractFile = await this.funnelPg.latestDealFile(run.lead_id, 'contract');
    }
    const view = await this.funnel.getQuoteSheet(run.lead_id, undefined, ai.user);
    const missing = missingBeforeCeo({
      hasSolution,
      hasQuoteFile: Boolean(quoteFile?.storage_path) && !fileIsStale(quoteFile?.created_at, savedAt),
      hasContractFile: Boolean(contractFile?.storage_path) && !fileIsStale(contractFile?.created_at, savedAt),
      includedCount: Number(view?.included_count ?? 0),
      missingStaffCount: Number(view?.missing_staff_count ?? 0),
    });
    const files = {
      solution: hasSolution ? str(rec(ctx.files).solution_pdf, 300) || 'Solution AI trong Kế hoạch MKT sơ bộ' : null,
      quote_xlsx: quoteFile?.file_name ?? null,
      contract_docx: contractFile?.file_name ?? null,
    };
    if (missing.length) {
      return {
        kind: 'handoff',
        code: 'missing_data',
        reason: 'Chưa nộp báo giá cho CEO vì còn thiếu: ' + [...missing, ...errors].join(' '),
        output: { files, generated },
        context: { files },
      };
    }
    await this.funnel.sendQuoteToSales(run.lead_id, ai.staffId, ai.user);
    return { kind: 'done', skipDraftReview: true, output: { sent_to_ceo: true, files, generated }, context: { files } };
  }

  /** Waits for the CEO on the normal quote screen: approve-quote → done; request-quote-edits → AI redoes the quote. */
  private async pollQuoteReview(run: AiRunRow): Promise<StepResult> {
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (!snap) return { kind: 'handoff', code: 'missing_data', reason: 'Lead chưa có pre-sales.' };
    const state = quoteWaitState(snap.presales as unknown as Record<string, unknown>, snap.quote_case?.phase);
    if (state === 'approved') {
      return { kind: 'done', skipDraftReview: true, output: { approved_at: snap.presales.quote_approved_at, approved_by: 'CEO (màn báo giá)' }, context: { waiting_on: null } };
    }
    if (state === 'edits_requested') {
      const note = str(snap.presales.quote_change_note, 500);
      return { kind: 'rewind', to: 'quote', reason: 'CEO yêu cầu chỉnh báo giá' + (note ? ': ' + note : ''), context: { waiting_on: null } };
    }
    if (state === 'waiting_ceo') {
      const waiting: AiWaitingOn = { step: 'quote_review', who: 'CEO', label: 'Chờ CEO duyệt báo giá (đủ Solution, báo giá Excel, hợp đồng DOCX) trên màn lead', href: this.leadHref(run.lead_id), since: str(snap.presales.quote_sent_back_at, 40) || undefined };
      return { kind: 'poll', delayMs: 15_000, output: { waiting_on: waiting }, context: { waiting_on: waiting } };
    }
    return { kind: 'rewind', to: 'quote_submit', reason: 'Báo giá chưa ở trạng thái chờ CEO — nộp lại.', context: { waiting_on: null } };
  }

  // ======================= Post-quote AI fast path: delivery start → Official MP → Triển khai =======================

  /**
   * Right after the CEO approves the quote on an AI deal: create the official MP, the lifecycle and the Triển khai
   * project, and assign the AI Marketing Leader. No crm_contract_approvals row, no GDKD/CEO approver is written and
   * the contract stays draft for a human to sign later. A project already led by a human is never taken over.
   */
  private async stepDeliveryStart(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const ai = await this.aiAm();
    if (!ai) return this.aiStaffMissing();
    const leader = await this.aiLeader();
    if (!leader) return this.aiStaffMissing('AI Marketing Leader', '20261218100000_ai_marketing_leader.sql');
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (!snap?.presales.quote_approved_at) {
      return { kind: 'handoff', code: 'missing_data', reason: 'CEO chưa duyệt báo giá — chưa bắt đầu triển khai deal AI.' };
    }
    const out = await this.repo.startAiDelivery(run.lead_id, leader.staffId, ai.actor);
    if (out.status === 'human_owner') {
      const name = (await this.repo.staffName(out.leader_id)) || 'Leader #' + out.leader_id;
      return { kind: 'handoff', code: 'human_owner', reason: 'Dự án Triển khai đã do ' + name + ' nhận làm Leader — AI không giành dự án.' };
    }
    if (out.status !== 'started') {
      return { kind: 'handoff', code: 'missing_data', reason: out.reason };
    }
    await this.repo.addEvent(
      run.id,
      'ai_delivery_started',
      ai.actor,
      'AI bắt đầu triển khai deal AI sau khi CEO duyệt báo giá: Marketing Plan chính thức #' + (out.official_plan_id ?? '—') +
        ', lifecycle #' + out.lifecycle_id + ', dự án Triển khai #' + out.project_id + ' giao AI Marketing Leader #' + leader.staffId +
        '. Không ghi duyệt GDKD/CEO; hợp đồng #' + (out.contract_id ?? '—') + ' giữ trạng thái nháp để người ký sau.',
    );
    return {
      kind: 'done',
      skipDraftReview: true,
      output: { ...out, ai_actor: ai.actor, ai_leader_staff_id: leader.staffId, contract_status: 'draft' },
      context: {
        lifecycle_id: out.lifecycle_id,
        official_plan_id: out.official_plan_id ?? ctx.official_plan_id ?? null,
        ai_delivery: { started_by: 'ai', contract_id: out.contract_id, project_id: out.project_id },
      },
    };
  }

  // ======================= Phase 2 (legacy): Contract → GDKD → Official MP → Triển khai =======================

  /** After CEO approves the quote, AI AM submits the contract draft to the GDKD approval queue. */
  private async stepContractSubmit(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const ai = await this.aiAm();
    if (!ai) return this.aiStaffMissing();
    const snap = await this.funnelPg.getPresalesSnapshot(run.lead_id);
    if (!snap?.presales.quote_approved_at) {
      return { kind: 'handoff', code: 'missing_data', reason: 'CEO chưa duyệt báo giá — chưa thể gửi hợp đồng sang GDKD.' };
    }
    const cur = await this.contracts.getContractForLead(run.lead_id);
    const state = contractApprovalWaitState(cur.contract, cur.approval);
    if (state === 'approved') return { kind: 'done', skipDraftReview: true, output: { note: 'Hợp đồng đã được duyệt.' } };
    if (state === 'waiting_gdkd') return { kind: 'done', skipDraftReview: true, output: { note: 'Hợp đồng đã gửi GDKD — đang chờ duyệt.' } };
    if (!cur.contract) {
      return { kind: 'rewind', to: 'contract', reason: 'Chưa có hợp đồng nháp — tạo lại HĐ nháp + DOCX.' };
    }
    // Refresh DOCX right before submitting to GDKD so it always matches the latest approved quote/contract.
    let docx: string | null = null;
    try {
      const files = await this.funnel.regenerateContractDealFile(run.lead_id, ai.user);
      docx = files?.contract.current?.file_name ?? null;
    } catch {
      /* keep existing DOCX if already present */
    }
    const approval = await this.contracts.submit(
      Number(cur.contract.id),
      run.lead_id,
      ai.actor,
      'AI Account Manager gửi hợp đồng sau khi CEO duyệt báo giá.',
      ai.user,
    );
    return {
      kind: 'done',
      skipDraftReview: true,
      output: { contract_id: cur.contract.id, approval_id: approval.id, docx_file: docx },
      context: {
        contract: { ...rec(ctx.contract), contract_id: cur.contract.id, approval_id: approval.id },
        ...(docx ? { files: { ...rec(ctx.files), contract_docx: docx } } : {}),
      },
    };
  }

  /** Waits for GDKD to approve or reject the contract in the standard approval queue. */
  private async pollContractReview(run: AiRunRow): Promise<StepResult> {
    const cur = await this.contracts.getContractForLead(run.lead_id);
    const state = contractApprovalWaitState(cur.contract, cur.approval);
    if (state === 'approved') {
      return {
        kind: 'done',
        skipDraftReview: true,
        output: { contract_id: cur.contract?.id ?? null, approved_by: cur.approval?.decided_by || 'GDKD' },
        context: { waiting_on: null, contract_rejection_note: null },
      };
    }
    if (state === 'rejected') {
      const note = str(cur.approval?.decision_notes, 600);
      return {
        kind: 'rewind',
        to: 'contract',
        reason: 'GDKD từ chối hợp đồng' + (note ? ': ' + note : ''),
        context: { waiting_on: null, contract_rejection_note: note || 'GDKD yêu cầu chỉnh sửa hợp đồng' },
      };
    }
    if (state === 'waiting_gdkd') {
      const waiting: AiWaitingOn = {
        step: 'contract_review',
        who: 'GDKD',
        label: 'Chờ GDKD duyệt hợp đồng trên hàng chờ duyệt hợp đồng / màn lead',
        href: this.leadHref(run.lead_id),
        since: str(cur.approval?.created_at, 40) || undefined,
      };
      return { kind: 'poll', delayMs: 15_000, output: { waiting_on: waiting }, context: { waiting_on: waiting } };
    }
    return { kind: 'rewind', to: 'contract_submit', reason: 'Hợp đồng chưa ở trạng thái chờ GDKD — gửi lại.', context: { waiting_on: null } };
  }

  /** AI Marketing Leader accepts the Triển khai project invitation via the normal endpoint. Never steals from a human leader. */
  private async stepLeaderAccept(run: AiRunRow): Promise<StepResult> {
    const ai = await this.aiLeader();
    if (!ai) return this.aiStaffMissing('AI Marketing Leader', '20261218100000_ai_marketing_leader.sql');
    const detail = await this.contracts.getImplProject(run.lead_id, ai.user);
    if (!detail?.project) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Chưa có project Triển khai cho lead này (HĐ chưa promote).' };
    }
    const existingLeader = detail.project.marketing_leader_id != null ? Number(detail.project.marketing_leader_id) : null;
    if (existingLeader === ai.staffId) {
      return { kind: 'done', skipDraftReview: true, output: { project_id: detail.project.id, leader_staff_id: ai.staffId, note: 'AI Marketing Leader đã nhận dự án.' } };
    }
    if (existingLeader && existingLeader > 0) {
      const name = (await this.repo.staffName(existingLeader)) || 'Leader #' + existingLeader;
      return { kind: 'handoff', code: 'human_owner', reason: 'Dự án Triển khai đã do ' + name + ' nhận làm Leader — AI không giành dự án.' };
    }
    const inv = await this.repo.inviteAiLeaderIfUnassigned(run.lead_id, ai.staffId);
    if (inv.status === 'no_project') {
      return { kind: 'handoff', code: 'missing_data', reason: 'Chưa có project Triển khai cho lead này.' };
    }
    if (inv.status === 'already_assigned' && inv.leader_id !== ai.staffId) {
      const name = (await this.repo.staffName(inv.leader_id)) || 'Leader #' + inv.leader_id;
      return { kind: 'handoff', code: 'human_owner', reason: 'Dự án Triển khai đã do ' + name + ' nhận làm Leader — AI không giành dự án.' };
    }
    if (inv.status === 'invited') {
      await this.contracts.acceptImplProjectLeader(run.lead_id, ai.user);
      await this.repo.addEvent(run.id, 'ai_leader_accepted', ai.actor, 'AI Marketing Leader đã nhận lời mời phụ trách dự án Triển khai.');
    }
    return { kind: 'done', skipDraftReview: true, output: { project_id: detail.project.id, leader_staff_id: ai.staffId } };
  }

  /** AI Marketing Leader completes missing sections of the official Marketing Plan in one compact LLM call (working document, not submitted to or approved by the CEO). */
  private async stepMktPlan(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const ai = await this.aiLeader();
    if (!ai) return this.aiStaffMissing('AI Marketing Leader', '20261218100000_ai_marketing_leader.sql');
    const mpRow = await this.repo.getOfficialMarketingPlanForLead(run.lead_id);
    if (!mpRow) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Chưa có Marketing Plan chính thức (plan_kind=official) cho lead này.' };
    }
    const detail = await this.mpWorkspace.detailWithWorkspace(mpRow.id);
    const ws = detail.workspace;
    if (!ws) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Marketing Plan #' + mpRow.id + ' chưa bật workspace.' };
    }
    const wState = marketingPlanWaitState(ws.workflow_status);
    if (wState === 'approved' || wState === 'waiting_ceo') {
      return { kind: 'done', skipDraftReview: true, output: { plan_id: mpRow.id, note: 'Marketing Plan chính thức đã có (' + wState + ').' }, context: { official_plan_id: mpRow.id } };
    }
    if (rec(ctx.ai_delivery).mp_filled_plan_id === mpRow.id) {
      return { kind: 'done', skipDraftReview: true, output: { plan_id: mpRow.id, note: 'AI đã hoàn thiện Marketing Plan chính thức (tài liệu làm việc).' }, context: { official_plan_id: mpRow.id } };
    }
    const returnNotes = wState === 'returned' ? str(ws.return_notes || mpRow.mp_return_notes, 600) : '';
    const llm = await this.runLlm(
      'mkt_plan',
      'Hoàn thiện ngắn gọn các mục còn thiếu của Marketing Plan chính thức (10 mục) để trình CEO duyệt. Không bịa giá.' +
        (returnNotes ? ' CEO đã trả sửa với ghi chú: "' + returnNotes + '" — sửa đúng yêu cầu này.' : ''),
      {
        brief: ctx.brief,
        solution: compactForQa(rec(ctx.solution)),
        quote: compactQuoteForQa(rec(ctx.quote)),
        missing_fields: ws.missing.map((m) => m.section + '.' + m.field + ': ' + m.label),
        ...(returnNotes ? { ceo_return_notes: returnNotes } : {}),
      },
      '{"goals":string,"scope":string,"market":string,"insights":string,"direction":string,"phases":[{"key":string,"milestones":string,"conditions":string}],"pillars":string,"topics":[{"pillar":string,"topic":string,"format":string}],"monthly_budgets":string,"channels":string,"sla":string,"budget_explanation":string,"kpis":[{"name":string,"target":string,"source":string}],"submission_notes":string}',
      () => ({
        goals: 'Đạt KPI theo hợp đồng (stub)',
        scope: 'Theo báo giá đã duyệt (stub)',
        market: 'Thị trường mục tiêu (stub)',
        insights: 'Insight khách hàng (stub)',
        direction: 'Chiến lược đa kênh (stub)',
        phases: [{ key: 'T1', milestones: 'Khởi động chiến dịch', conditions: 'Đủ tài nguyên' }],
        pillars: 'Giáo dục — Case study — Chuyển đổi',
        topics: [{ pillar: 'Chính', topic: 'Giới thiệu giải pháp', format: 'Bài viết' }],
        monthly_budgets: 'Theo hợp đồng đã ký',
        channels: 'Facebook / Google',
        sla: 'Phản hồi lead trong 15 phút',
        budget_explanation: 'Khớp báo giá đã duyệt',
        kpis: [{ name: 'Tiến độ bàn giao', target: '100% đúng hạn', source: 'PTT CRM' }],
        submission_notes: 'Kính trình CEO phê duyệt Marketing Plan.',
      }),
    );
    if (!llm.ok) return llm.result;
    const patches = buildOfficialMpSectionPatches({
      aiOutput: llm.parsed,
      brief: rec(ctx.brief),
      solution: rec(ctx.solution),
      quote: rec(ctx.quote),
      existingSections: ws.sections,
      returnNotes,
      forceUpdate: Boolean(returnNotes),
    });
    for (const [k, patch] of Object.entries(patches)) {
      if (patch) await this.mpWorkspace.patchSection(mpRow.id, k as MpSectionKey, patch);
    }
    const after = await this.mpWorkspace.detailWithWorkspace(mpRow.id);
    const stillMissing = after.workspace?.missing ?? [];
    if (stillMissing.length) {
      return {
        kind: 'handoff',
        code: 'missing_data',
        reason: 'Marketing Plan chính thức còn thiếu: ' + stillMissing.map((m) => m.label).join('; '),
        output: { plan_id: mpRow.id, missing: stillMissing },
        context: { official_plan_id: mpRow.id },
      };
    }
    // AI fast path: the official MP is a working document. It is NOT submitted to the CEO and mp_approved_by stays empty.
    await this.repo.addEvent(run.id, 'ai_mkt_plan_filled', ai.actor, 'AI Marketing Leader đã hoàn thiện Marketing Plan chính thức #' + mpRow.id + ' (tài liệu làm việc, không trình/không duyệt thay CEO).');
    return {
      kind: 'done',
      skipDraftReview: true,
      output: { plan_id: mpRow.id, sections_patched: Object.keys(patches).length, submitted_to_ceo: false, ...llm.meta },
      context: { official_plan_id: mpRow.id, ai_delivery: { ...rec(ctx.ai_delivery), mp_filled_plan_id: mpRow.id } },
    };
  }

  /** Waits for CEO to approve or return the official Marketing Plan. */
  private async pollMktPlanReview(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const mpRow = await this.repo.getOfficialMarketingPlanForLead(run.lead_id);
    const planId = mpRow?.id ?? (Number(ctx.official_plan_id ?? 0) || 0);
    if (!planId) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Không tìm thấy Marketing Plan chính thức cho lead này.' };
    }
    const state = marketingPlanWaitState(mpRow?.mp_workflow_status);
    if (state === 'approved') {
      return { kind: 'done', skipDraftReview: true, output: { plan_id: planId, approved_by: 'CEO' }, context: { waiting_on: null, official_plan_id: planId } };
    }
    if (state === 'returned') {
      const note = str(mpRow?.mp_return_notes, 600);
      return {
        kind: 'rewind',
        to: 'mkt_plan',
        reason: 'CEO trả sửa Marketing Plan chính thức' + (note ? ': ' + note : ''),
        context: { waiting_on: null, official_plan_id: planId },
      };
    }
    if (state === 'waiting_ceo') {
      const waiting: AiWaitingOn = {
        step: 'mkt_plan_review',
        who: 'CEO',
        label: 'Chờ CEO duyệt Marketing Plan chính thức',
        href: '/crm/marketing-plan/' + planId,
      };
      return { kind: 'poll', delayMs: 15_000, output: { waiting_on: waiting }, context: { waiting_on: waiting, official_plan_id: planId } };
    }
    return { kind: 'rewind', to: 'mkt_plan', reason: 'Marketing Plan chính thức chưa ở trạng thái chờ CEO — nộp lại.', context: { waiting_on: null } };
  }

  /** AI Marketing Leader creates the Triển khai plan draft, assigns per-role AI staff (or suggested human), and marks it ready for activation (no CEO submission on AI-led projects). */
  private async stepImplPlan(run: AiRunRow): Promise<StepResult> {
    const ai = await this.aiLeader();
    if (!ai) return this.aiStaffMissing('AI Marketing Leader', '20261218100000_ai_marketing_leader.sql');
    let bundle = normalizeImplPlanBundle((await this.implPlan.getPlan(run.lead_id, ai.user)) as Record<string, unknown>);
    const state = implPlanWaitState(bundle as never);
    const effStatus = String(rec(bundle.effective).status ?? '');
    const effId = Number(bundle.effective_version_id ?? 0);
    if (effId > 0 && effStatus === 'draft') {
      return { kind: 'done', skipDraftReview: true, output: { version_id: effId, note: 'Kế hoạch Triển khai do AI chuẩn bị đã sẵn sàng kích hoạt.' } };
    }
    if (state === 'approved') {
      return { kind: 'done', skipDraftReview: true, output: { note: 'CEO đã duyệt Kế hoạch Triển khai.' } };
    }
    if (state === 'waiting_ceo') {
      return { kind: 'done', skipDraftReview: true, output: { note: 'Kế hoạch Triển khai đã nộp CEO — chờ duyệt.' } };
    }
    if (state === 'returned') {
      const versions = bundle.versions;
      const newest = versions.reduce<Record<string, unknown> | null>((best, v) => (!best || Number(v.id) > Number(best.id) ? v : best), null);
      const returnedId = Number(newest?.id ?? rec(bundle.returned).id ?? 0);
      if (returnedId > 0) {
        await this.implPlan.revise(run.lead_id, returnedId, ai.user);
      }
      bundle = normalizeImplPlanBundle((await this.implPlan.getPlan(run.lead_id, ai.user)) as Record<string, unknown>);
    } else if (state === 'none') {
      await this.implPlan.createDraft(run.lead_id, ai.user);
      bundle = normalizeImplPlanBundle((await this.implPlan.getPlan(run.lead_id, ai.user)) as Record<string, unknown>);
    }
    const editable = rec(bundle.editable);
    const versionId = Number(editable.id ?? 0);
    if (!(versionId > 0)) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Không mở được bản nháp Kế hoạch Triển khai.' };
    }
    const rows = bundle.rows as unknown as Parameters<typeof fillImplPlanRows>[0]['rows'];
    if (!rows.length) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Kế hoạch Triển khai chưa có dòng công việc nào từ báo giá.' };
    }
    const proposal = (await this.implPlan.getProposal(run.lead_id, versionId, undefined, ai.user).catch(() => ({ rows: [] }))) as { rows?: Array<{ row_id?: number | null; suggested_slots?: Array<{ staff_id?: number | null }> }> };
    const aiByRole = await this.repo.listEnabledAiStaffByRole();
    const filled = fillImplPlanRows({ rows, aiStaffByRole: aiByRole, proposalRows: proposal.rows ?? [] });
    if (filled.unassigned.length) {
      return {
        kind: 'handoff',
        code: 'missing_data',
        reason: 'Chưa tìm được nhân sự (AI hoặc người) phù hợp cho các dòng Kế hoạch Triển khai: ' + filled.unassigned.join('; '),
        output: { version_id: versionId, unassigned: filled.unassigned },
      };
    }
    await this.implPlan.updateRows(run.lead_id, versionId, filled.rows, ai.user);
    const ready = await this.implPlan.markAiPreparedDraftReady(run.lead_id, versionId, ai.user);
    if (!ready.ok) {
      return {
        kind: 'handoff',
        code: 'missing_data',
        reason: 'Kế hoạch Triển khai do AI chuẩn bị chưa đủ điều kiện kích hoạt: ' + (ready.errors ?? []).join('; '),
        output: { version_id: versionId, errors: ready.errors ?? [] },
      };
    }
    await this.repo.addEvent(run.id, 'ai_impl_plan_ready', ai.actor, 'AI Marketing Leader đã lập Kế hoạch Triển khai (bản #' + versionId + ', ' + filled.rows.length + ' dòng) và đánh dấu sẵn sàng kích hoạt — không trình/không duyệt thay CEO.');
    return {
      kind: 'done',
      skipDraftReview: true,
      output: { version_id: versionId, rows_count: filled.rows.length, ai_prepared: true, submitted_to_ceo: false },
      context: { impl_plan_version_id: versionId },
    };
  }

  /** Waits for CEO to approve or return the Triển khai plan. */
  private async pollImplPlanReview(run: AiRunRow): Promise<StepResult> {
    const ai = await this.aiLeader();
    if (!ai) return this.aiStaffMissing('AI Marketing Leader', '20261218100000_ai_marketing_leader.sql');
    const bundle = normalizeImplPlanBundle((await this.implPlan.getPlan(run.lead_id, ai.user)) as Record<string, unknown>);
    const state = implPlanWaitState(bundle as never);
    if (state === 'approved') {
      return { kind: 'done', skipDraftReview: true, output: { approved_by: 'CEO' }, context: { waiting_on: null } };
    }
    if (state === 'returned') {
      const versions = arr(bundle.versions).map((v) => rec(v));
      const newest = versions.reduce<Record<string, unknown> | null>((best, v) => (!best || Number(v.id) > Number(best.id) ? v : best), null);
      const comment = str(newest?.review_comment ?? rec(bundle.returned).review_comment, 600);
      return {
        kind: 'rewind',
        to: 'impl_plan',
        reason: 'CEO trả sửa Kế hoạch Triển khai' + (comment ? ': ' + comment : ''),
        context: { waiting_on: null },
      };
    }
    if (state === 'waiting_ceo') {
      const waiting: AiWaitingOn = {
        step: 'impl_plan_review',
        who: 'CEO',
        label: 'Chờ CEO duyệt Kế hoạch Triển khai trên màn lead',
        href: this.leadHref(run.lead_id),
      };
      return { kind: 'poll', delayMs: 15_000, output: { waiting_on: waiting }, context: { waiting_on: waiting } };
    }
    return { kind: 'rewind', to: 'impl_plan', reason: 'Kế hoạch Triển khai chưa ở trạng thái chờ CEO — lập/nộp lại.', context: { waiting_on: null } };
  }

  /** After CEO approves the Triển khai plan, AI Marketing Leader activates tasks into crm_impl_tasks. */
  private async stepImplActivate(run: AiRunRow): Promise<StepResult> {
    const ai = await this.aiLeader();
    if (!ai) return this.aiStaffMissing('AI Marketing Leader', '20261218100000_ai_marketing_leader.sql');
    const cur = await this.implTasks.listForLead(run.lead_id, ai.user);
    if (cur.project?.tasks_activated_at) {
      return { kind: 'done', skipDraftReview: true, output: { note: 'Công việc Triển khai đã được kích hoạt.', tasks_count: cur.tasks.length } };
    }
    const planBundle = normalizeImplPlanBundle((await this.implPlan.getPlan(run.lead_id, ai.user)) as Record<string, unknown>);
    if (!(Number(planBundle.effective_version_id ?? 0) > 0)) {
      return { kind: 'rewind', to: 'impl_plan', reason: 'Kế hoạch Triển khai chưa sẵn sàng kích hoạt — AI Marketing Leader tự lập lại.' };
    }
    const out = await this.implTasks.activate(run.lead_id, ai.user);
    await this.repo.addEvent(run.id, 'ai_impl_activated', ai.actor, 'AI Marketing Leader đã kích hoạt ' + (out.task_count ?? 0) + ' đầu việc Triển khai (CEO nghiệm thu sản phẩm).');
    return { kind: 'done', skipDraftReview: true, output: { activated: true, tasks_count: out.task_count ?? 0 } };
  }

  private lifecycleOrHandoff(ctx: Ctx): number | StepResult {
    const lifecycleId = Number(ctx.lifecycle_id ?? 0);
    if (!(lifecycleId > 0)) {
      return { kind: 'handoff', code: 'missing_data', reason: 'Chưa có lifecycle dịch vụ (HĐ chưa được duyệt/promote) — không thể giao việc content.' };
    }
    return lifecycleId;
  }

  private async stepContentStart(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const lc = this.lifecycleOrHandoff(ctx);
    if (typeof lc !== 'number') return lc;
    const ideas = arr(rec(ctx.mp_draft).content_ideas).map((x) => rec(x));
    const pick = (fmt: string, fallback: string) => ideas.find((i) => str(i.format) === fmt) ?? { title: fallback, key_message: '' };
    const specs = [
      { channel: 'facebook', format: 'social_post', idea: pick('social_post', 'Bài Facebook giới thiệu dịch vụ') },
      { channel: 'facebook', format: 'carousel', idea: pick('carousel', 'Carousel lợi ích chính') },
      { channel: 'short_video', format: 'video_script', idea: pick('video_script', 'Kịch bản video ngắn') },
    ];
    const existing = arr(rec(ctx.content).items).map((x) => rec(x));
    const items: Array<Record<string, unknown>> = existing.length ? existing : [];
    try {
      if (!items.length) {
        for (const s of specs) {
          const item = await this.contentItems.createItem(lc, {
            title: str(s.idea.title, 200) || s.format,
            channel: s.channel,
            format: s.format,
            funnel_goal: 'awareness',
            brief_json: { ai_orchestrator_run_id: run.id, key_message: str(s.idea.key_message, 1000), brief: rec(ctx.brief), solution_title: str(rec(ctx.solution).title, 300) },
          }, AI_ORCH_ACTOR);
          items.push({ id: item.id, channel: s.channel, format: s.format });
        }
      }
      for (const it of items) {
        if (it.draft_job_id) continue;
        const job = await this.contentGenerate.startDraftJob(lc, Number(it.id), { variant_count: 1 }, AI_ORCH_ACTOR);
        it.draft_job_id = job.id;
      }
    } catch (err) {
      return { kind: 'handoff', code: 'module_error', reason: 'Không giao được việc cho luồng content: ' + errMessage(err), context: { content: { items } } };
    }
    return { kind: 'poll', output: { items }, context: { content: { items } }, delayMs: 15_000 };
  }

  private async pollContent(run: AiRunRow, ctx: Ctx, mode: AiMode): Promise<StepResult> {
    const lc = Number(ctx.lifecycle_id ?? 0);
    const items = arr(rec(ctx.content).items).map((x) => rec(x));
    if (!items.length) return this.stepContentStart(run, ctx);
    const failures: string[] = [];
    let pending = 0;
    for (const it of items) {
      const jobId = Number(it.draft_job_id ?? 0);
      if (!jobId) continue;
      const job = await this.contentGenerate.getJob(lc, jobId);
      it.draft_status = job.status;
      if (job.status === 'queued' || job.status === 'running') pending += 1;
      else if (job.status !== 'succeeded') failures.push('#' + it.id + ' ' + it.format + ': ' + (job.error_text ?? job.status));
    }
    if (pending) return { kind: 'poll', output: { items }, context: { content: { items } }, delayMs: 15_000 };
    if (failures.length) return { kind: 'handoff', code: 'llm_error', reason: 'Sinh content lỗi: ' + failures.join('; '), context: { content: { items } } };
    const warnings: string[] = [];
    if (mode === 'ai_auto') {
      for (const it of items) {
        try {
          await this.contentWorkflow.submitReview(lc, Number(it.id), AI_ORCH_ACTOR);
          await this.contentWorkflow.approve(lc, Number(it.id), AI_ORCH_ACTOR);
          it.copy_status = 'approved_internal';
        } catch (err) {
          warnings.push('#' + it.id + ': ' + errMessage(err));
        }
      }
    }
    return { kind: 'done', output: { items, warnings }, context: { content: { items } } };
  }

  private async stepImageStart(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const lc = this.lifecycleOrHandoff(ctx);
    if (typeof lc !== 'number') return lc;
    const items = arr(rec(ctx.content).items).map((x) => rec(x));
    const targets = items.filter((i) => i.format === 'social_post' || i.format === 'carousel');
    if (!targets.length) return { kind: 'skip', reason: 'Không có item content cần hình ảnh.' };
    const jobs: Array<Record<string, unknown>> = [];
    const errors: string[] = [];
    for (const it of targets) {
      try {
        const job = await this.contentMedia.startImageJob(lc, Number(it.id), { variant_count: 2, allow_draft_watermark: true }, AI_ORCH_ACTOR);
        jobs.push({ item_id: it.id, job_id: job.id, status: job.status });
      } catch (err) {
        errors.push('#' + it.id + ': ' + errMessage(err));
      }
    }
    if (!jobs.length) {
      const msg = errors.join('; ');
      if (/disabled|PTT_CMKT_MEDIA|media_disabled/i.test(msg)) return { kind: 'skip', reason: 'Sinh ảnh đang tắt trên môi trường này: ' + msg };
      return { kind: 'handoff', code: 'module_error', reason: 'Không giao được việc tạo ảnh (cần duyệt copy trước?): ' + msg };
    }
    return { kind: 'poll', output: { jobs, errors }, context: { image: { jobs, errors } }, delayMs: 20_000 };
  }

  private async stepVideoStart(run: AiRunRow, ctx: Ctx): Promise<StepResult> {
    const lc = this.lifecycleOrHandoff(ctx);
    if (typeof lc !== 'number') return lc;
    const items = arr(rec(ctx.content).items).map((x) => rec(x));
    const target = items.find((i) => i.format === 'video_script');
    if (!target) return { kind: 'skip', reason: 'Không có kịch bản video.' };
    try {
      const job = await this.contentMedia.startVideoShortJob(lc, Number(target.id), {}, AI_ORCH_ACTOR);
      const jobs = [{ item_id: target.id, job_id: job.id, status: job.status }];
      return { kind: 'poll', output: { jobs }, context: { video: { jobs } }, delayMs: 30_000 };
    } catch (err) {
      const msg = errMessage(err);
      if (/video_disabled|PTT_CMKT_VIDEO_GEN|media_disabled/i.test(msg)) return { kind: 'skip', reason: 'Sinh video đang tắt: ' + msg };
      return { kind: 'handoff', code: 'module_error', reason: 'Không giao được việc video (cần duyệt script trước?): ' + msg };
    }
  }

  private async pollMediaJobs(run: AiRunRow, ctx: Ctx, key: 'image' | 'video'): Promise<StepResult> {
    const lc = Number(ctx.lifecycle_id ?? 0);
    const bucket = rec(ctx[key]);
    const jobs = arr(bucket.jobs).map((x) => rec(x));
    if (!jobs.length) return key === 'image' ? this.stepImageStart(run, ctx) : this.stepVideoStart(run, ctx);
    let pending = 0;
    const failures: string[] = [];
    for (const j of jobs) {
      const job = await this.contentGenerate.getJob(lc, Number(j.job_id));
      j.status = job.status;
      if (job.status === 'queued' || job.status === 'running') pending += 1;
      else if (job.status !== 'succeeded') failures.push('#' + j.item_id + ': ' + (job.error_text ?? job.status));
    }
    const context = { [key]: { ...bucket, jobs } };
    if (pending) return { kind: 'poll', output: { jobs }, context, delayMs: key === 'video' ? 30_000 : 20_000 };
    if (failures.length) return { kind: 'handoff', code: 'llm_error', reason: 'Sinh ' + (key === 'image' ? 'ảnh' : 'video') + ' lỗi: ' + failures.join('; '), context };
    return { kind: 'done', output: { jobs }, context };
  }

  // ======================= helpers =======================
  private publicLead(lead: Record<string, unknown>): Record<string, unknown> {
    const keep = ['sqlite_lead_id', 'full_name', 'company', 'company_name', 'industry', 'channel', 'source', 'status', 'service_interest', 'budget', 'notes', 'city', 'province', 'created_at'];
    const out: Record<string, unknown> = {};
    for (const k of keep) if (lead[k] != null && lead[k] !== '') out[k] = lead[k];
    const meta = rec(typeof lead.meta_json === 'string' ? (() => { try { return JSON.parse(String(lead.meta_json)); } catch { return {}; } })() : lead.meta_json);
    const metaKeep: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta)) {
      if (/phone|email|token|password|zalo_uid|fb_psid/i.test(k)) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') metaKeep[k] = v;
    }
    out.meta = metaKeep;
    return out;
  }

  private publicPresales(p: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) {
      if (/phone|email|token|password/i.test(k)) continue;
      out[k] = v;
    }
    return out;
  }

  private async notifyCeos(title: string, body: string, run: AiRunRow): Promise<void> {
    try {
      const ids = await this.contractsPg.ceoAuthUserIds();
      for (const userId of ids) {
        await this.notifications
          .create({ user_id: userId, kind: 'ai_orchestrator', title, body, link_href: '/crm/ceo/ai-agent?run=' + run.id, meta_json: { run_id: run.id, lead_id: run.lead_id } })
          .catch(() => undefined);
      }
    } catch (err) {
      this.logger.warn('notify CEO failed: ' + errMessage(err));
    }
  }

  private async notifyRunOwner(run: AiRunRow, title: string, body: string): Promise<void> {
    try {
      const email = str(run.created_by, 200);
      if (!email || !email.includes('@')) return;
      const userId = await this.contractsPg.authUserIdByEmail(email);
      if (!userId) return;
      await this.notifications
        .create({ user_id: userId, kind: 'ai_orchestrator', title, body: body.slice(0, 1000), link_href: '/crm/leads/' + run.lead_id, meta_json: { run_id: run.id, lead_id: run.lead_id } })
        .catch(() => undefined);
    } catch {
      /* ignore */
    }
  }

  // ======================= Sales brief hand-off =======================
  /** Sales brief for the lead when it was submitted (or explicitly requested via "Giao AI"). */
  private async loadUsableSalesBrief(
    leadId: number,
    requested: boolean,
  ): Promise<{ brief: Record<string, unknown>; service_slug: string | null } | null> {
    const row = await this.repo.loadSalesDiscoveryBrief(leadId);
    if (!row) return null;
    if (!row.completed && !requested) return null;
    if (!isUsableSalesBrief(row.brief as never)) return null;
    const { presales } = await this.repo.loadLeadContext(leadId);
    return { brief: row.brief, service_slug: presales?.service_slug ? String(presales.service_slug) : null };
  }

  private async currentModes(leadId: number): Promise<{ dealMode: AiMode; modes: Record<string, AiMode> }> {
    const [settings, override] = await Promise.all([this.repo.getSettings(), this.repo.getDealOverride(leadId)]);
    return { dealMode: resolveDealMode(settings, override), modes: resolveStepModes(settings, override) };
  }

  /**
   * Sales submitted the brief ("Giao AI" / "Giao AM") or AM clicked "Giao AI làm tiếp".
   * via = 'ai' | 'am' | 'am_continue'. Starts a run, or resumes a run waiting at brief.
   */
  async fromSalesBrief(
    leadId: number,
    body: { via?: string; continue_ai?: boolean | null },
    actor: string,
  ): Promise<Record<string, unknown>> {
    const via = String(body?.via ?? 'ai');
    const sales = await this.repo.loadSalesDiscoveryBrief(leadId);
    if (!sales || !isUsableSalesBrief(sales.brief as never)) {
      return { ai: 'no_sales_brief', message: 'Chưa có brief Sales cho lead này.' };
    }
    const { dealMode, modes } = await this.currentModes(leadId);
    const latest = await this.repo.getLatestRunForLead(leadId);
    const active = latest && latest.status !== 'completed' && latest.status !== 'cancelled' ? latest : null;

    if (!active) {
      if (via === 'am') return { ai: 'not_requested' };
      if (dealMode === 'manual') {
        return { ai: 'manual', message: 'Deal đang ở chế độ Thủ công — AI không chạy. Bật chế độ AI trong Cài đặt hoặc cho riêng deal.' };
      }
      const run = await this.startRun(leadId, actor, { trigger: 'sales_brief', brief_source: 'sales_brief', via });
      await this.repo.patchRun(run.id, {}, { brief_source: 'sales_brief' });
      await this.repo.addEvent(run.id, 'sales_brief', actor, via === 'am_continue' ? 'AM bấm "Giao AI làm tiếp" — dùng brief Sales đã nộp.' : 'Sales bấm "Giao AI" — dùng brief Sales đã nộp.');
      return { ai: 'started', run_id: run.id };
    }

    const steps = await this.repo.listSteps(active.id);
    const briefStep = steps.find((x) => x.step_key === 'brief');
    const waitingAtBrief =
      active.status === 'waiting_human' && briefStep && briefStep.status === 'waiting_human';
    if (!waitingAtBrief) {
      return { ai: 'unchanged', run_id: active.id, status: active.status, message: 'AI run đang ở trạng thái ' + active.status + ' — không thay đổi.' };
    }

    if (via === 'am' && body?.continue_ai !== true) {
      if (dealMode === 'manual') return { ai: 'manual', run_id: active.id };
      if (body?.continue_ai === false) {
        await this.repo.addEvent(active.id, 'sales_brief', actor, 'Sales giao AM và chọn KHÔNG cho AI chạy tiếp.');
        return { ai: 'declined', run_id: active.id };
      }
      return {
        ai: 'confirm_required',
        run_id: active.id,
        message: 'Brief đã nộp cho AM. AI Agent đang chờ ở bước Brief. Có cho AI làm tiếp từ brief này không?',
      };
    }
    if (dealMode === 'manual' && via !== 'am') {
      return { ai: 'manual', run_id: active.id, message: 'Deal đang ở chế độ Thủ công — AI không chạy.' };
    }

    // Refresh mode snapshot to the current hierarchy, store the Sales brief, complete brief without LLM, continue.
    await this.repo.setRunModes(active.id, modes);
    const { presales } = await this.repo.loadLeadContext(leadId);
    const brief = salesBriefToOrchBrief(sales.brief as SalesBriefLike, presales?.service_slug ? String(presales.service_slug) : null);
    await this.repo.patchRun(active.id, {}, { brief, brief_source: 'sales_brief' });
    await this.repo.setStepOutput(active.id, 'brief', { brief, source: 'sales_brief', note: 'Dùng brief Sales đã nộp (nộp lại).' });
    await this.repo.patchStep(active.id, 'brief', { status: 'done', finished: true, handoff_code: null, handoff_reason: null, error_text: null });
    await this.repo.patchRun(active.id, { status: 'running', handoff_code: null, handoff_reason: null, next_tick_at: new Date() });
    const label = via === 'am_continue' ? 'AM bấm "Giao AI làm tiếp"' : via === 'am' ? 'Sales giao AM và chọn cho AI chạy tiếp' : 'Sales bấm "Giao AI"';
    await this.repo.addEvent(active.id, 'sales_brief_resume', actor, label + ' — dùng brief Sales, bỏ qua bước AI tóm tắt brief, chạy tiếp từ Giải pháp.');
    setImmediate(() => void this.processRun(active.id).catch(() => undefined));
    return { ai: 'resumed', run_id: active.id };
  }

  /** UI helper: is there a usable submitted Sales brief, and may this user press "Giao AI làm tiếp"? */
  async salesBriefState(leadId: number) {
    const sales = await this.repo.loadSalesDiscoveryBrief(leadId);
    return {
      sales_brief_present: Boolean(sales && isUsableSalesBrief(sales.brief as never)),
      sales_brief_submitted: Boolean(sales?.completed),
    };
  }
}

export type { AiStage };
export { AI_STEP_KEYS };

function plainQuoteError(msg: string): string {
  if (/qt_unresolved_staff/.test(msg)) return 'chưa xác định được nhân viên tạo báo giá (lỗi phân quyền hệ thống).';
  if (/idempotency_key_required/.test(msg)) return 'thiếu mã chống tạo trùng khi lưu báo giá (lỗi hệ thống).';
  return msg;
}

interface PriceFillResult {
  requested: string[];
  missing: string[];
  errors: string[];
  added: number;
  fallback_base?: boolean;
  header?: Record<string, unknown> | null;
}
