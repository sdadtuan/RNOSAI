import type { FailoverEntry, ProviderHealthMap } from './ai-failover.util';
/** AI Agent quản lý (orchestrator) — shared types. */

export const AI_MODES = ['manual', 'ai_draft', 'ai_auto'] as const;
export type AiMode = (typeof AI_MODES)[number];

export const AI_MODE_LABEL_VI: Record<AiMode, string> = {
  manual: 'Thủ công',
  ai_draft: 'AI soạn, người duyệt',
  ai_auto: 'AI tự động',
};

/** Stages that have their own switch. */
export const AI_STAGES = ['solution', 'quote', 'contract', 'marketing_plan', 'content', 'image', 'video'] as const;
export type AiStage = (typeof AI_STAGES)[number];

export const AI_STAGE_LABEL_VI: Record<AiStage, string> = {
  solution: 'Giải pháp',
  quote: 'Báo giá',
  contract: 'Hợp đồng',
  marketing_plan: 'Kế hoạch Marketing',
  content: 'Content',
  image: 'Hình ảnh / Design',
  video: 'Video',
};

/** Ordered orchestration steps. Gates (ceo_package, final_review) always stop for a human. */
export const AI_STEP_KEYS = [
  'brief',
  'solution',
  'quote',
  'contract',
  'marketing_plan_draft',
  'qa_check',
  'exec_summary',
  'ceo_package',
  'apply_approvals',
  'marketing_plan',
  'content',
  'image',
  'video',
  'final_review',
] as const;
export type AiStepKey = (typeof AI_STEP_KEYS)[number];

export const AI_STEP_LABEL_VI: Record<AiStepKey, string> = {
  brief: 'Brief chốt khách',
  solution: 'Giải pháp',
  quote: 'Báo giá nháp',
  contract: 'Hợp đồng nháp',
  marketing_plan_draft: 'Kế hoạch Marketing (nháp)',
  qa_check: 'AI tự kiểm tra',
  exec_summary: 'Tóm tắt trình CEO',
  ceo_package: 'CEO duyệt gói',
  apply_approvals: 'Áp dụng duyệt (báo giá, HĐ)',
  marketing_plan: 'Kế hoạch Marketing chính thức',
  content: 'Content',
  image: 'Hình ảnh',
  video: 'Video',
  final_review: 'Duyệt cuối (CEO / Leader)',
};

/** Which stage switch governs each step (null = always AI, follows global switch only for on/off). */
export const AI_STEP_STAGE: Record<AiStepKey, AiStage | null> = {
  brief: 'solution',
  solution: 'solution',
  quote: 'quote',
  contract: 'contract',
  marketing_plan_draft: 'marketing_plan',
  qa_check: null,
  exec_summary: null,
  ceo_package: null,
  apply_approvals: null,
  marketing_plan: 'marketing_plan',
  content: 'content',
  image: 'image',
  video: 'video',
  final_review: null,
};

export const AI_GATE_STEPS: ReadonlySet<AiStepKey> = new Set<AiStepKey>(['ceo_package', 'final_review']);

export type AiStepStatus =
  | 'pending'
  | 'ai_running'
  | 'waiting_human'
  | 'waiting_approval'
  | 'done'
  | 'skipped'
  | 'rejected'
  | 'failed';

export type AiRunStatus =
  | 'running'
  | 'waiting_human'
  | 'waiting_ceo'
  | 'waiting_final_review'
  | 'completed'
  | 'cancelled';

/** UI badge shown for a step / run. */
export type AiBadge = 'ai_processing' | 'waiting_human' | 'waiting_approval' | 'done' | 'rejected' | 'skipped' | 'pending';

export const AI_BADGE_LABEL_VI: Record<AiBadge, string> = {
  ai_processing: 'AI đang xử lý',
  waiting_human: 'Chờ người xử lý',
  waiting_approval: 'Chờ duyệt',
  done: 'Hoàn thành',
  rejected: 'Bị từ chối',
  skipped: 'Bỏ qua',
  pending: 'Chưa tới',
};

export type AiHandoffCode =
  | 'stage_manual'
  | 'draft_review'
  | 'llm_error'
  | 'llm_not_configured'
  | 'gemini_key_missing'
  | 'custom_not_configured'
  | 'missing_data'
  | 'value_over_threshold'
  | 'non_standard_pricing'
  | 'non_standard_terms'
  | 'qa_blocking'
  | 'ceo_rejected'
  | 'final_rejected'
  | 'module_error';

export interface AiOrchSettings {
  global_mode: AiMode;
  stage_modes: Partial<Record<AiStage, AiMode | null>>;
  value_threshold_vnd: number;
  trigger_statuses: string[];
  final_reviewer_positions: string[];
  /** Global AI provider for the orchestrator only. */
  llm_provider: import('./ai-provider.util').AiProvider;
  stage_providers: Partial<Record<AiStage, import('./ai-provider.util').AiProvider | null>>;
  openai_model: string;
  gemini_model: string;
  /** If Gemini is selected but has no key, fall back to OpenAI (default off -> hand off to human). */
  gemini_fallback_openai: boolean;
  /** "AI khác": generic OpenAI-compatible endpoint. */
  custom_base_url: string;
  custom_model: string;
  custom_fallback_openai: boolean;
  /** "Thứ tự dự phòng": ordered providers tried after the primary when it fails. */
  provider_failover: FailoverEntry[];
  updated_by: string;
  updated_at: string | null;
}

/** What GET /settings returns: settings + masked key status, never the key itself. */
export interface AiOrchSettingsView extends AiOrchSettings {
  gemini_key: {
    present: boolean;
    masked: string;
    source: 'db' | 'env' | null;
    encrypted: boolean;
    updated_by: string;
    updated_at: string | null;
  };
  openai_key_present: boolean;
  vault_available: boolean;
  provider_health?: ProviderHealthMap;
  custom_key: {
    present: boolean;
    masked: string;
    updated_by: string;
    updated_at: string | null;
  };
}

export interface AiDealOverride {
  lead_id: number;
  mode: AiMode | null;
  stage_modes: Partial<Record<AiStage, AiMode | null>>;
  updated_by: string;
  updated_at: string | null;
}

export interface AiRunRow {
  id: number;
  lead_id: number;
  status: AiRunStatus;
  current_step: AiStepKey | null;
  approval_policy: string;
  modes_json: Record<string, AiMode>;
  context_json: Record<string, unknown>;
  handoff_code: string | null;
  handoff_reason: string | null;
  ceo_decision: string | null;
  ceo_decision_by: string | null;
  ceo_decision_at: string | null;
  ceo_decision_notes: string | null;
  final_decision: string | null;
  final_decision_by: string | null;
  final_decision_at: string | null;
  final_decision_notes: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface AiStepRow {
  id: number;
  run_id: number;
  step_key: AiStepKey;
  stage: AiStage | null;
  mode: AiMode | null;
  status: AiStepStatus;
  output_json: Record<string, unknown>;
  handoff_code: string | null;
  handoff_reason: string | null;
  error_text: string | null;
  attempts: number;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

export interface AiRunEventRow {
  id: number;
  run_id: number;
  kind: string;
  actor: string;
  message: string;
  data_json: Record<string, unknown>;
  created_at: string;
}

// provider health is exposed on the settings view (red badge 'lỗi key/hết tiền').
export type AiProviderHealthView = ProviderHealthMap;
