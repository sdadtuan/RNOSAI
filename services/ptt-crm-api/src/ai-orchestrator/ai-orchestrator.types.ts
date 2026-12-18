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

/**
 * Ordered orchestration steps of the standard chain: "Giao AI" goes through the same CRM steps, screens and
 * approvers as "Giao AM". The AI acts as the assignee (AM) and never approves; *_review steps wait for the
 * human decision (Sales approves Solution, CEO approves the quote) written by the existing screens.
 */
export const AI_STEP_KEYS = [
  'brief',
  'solution',
  'solution_submit',
  'solution_review',
  'quote',
  'contract',
  'qa_check',
  'quote_submit',
  'quote_review',
  // Post-quote AI fast path: delivery starts right after the CEO approves the quote (no GDKD contract gate,
  // no CEO gates on the official MP / Triển khai plan). The contract stays draft for a human to sign later.
  'delivery_start',
  'mkt_plan',
  'impl_plan',
  'impl_activate',
] as const;

/** Steps of the old CEO-package flow. Kept only so old runs still render; they are skipped on upgrade. */
export const AI_LEGACY_STEP_KEYS = [
  // Phase 2 human gates between CEO quote approval and delivery — replaced by the AI fast path (kept for rendering).
  'contract_submit',
  'contract_review',
  'leader_accept',
  'mkt_plan_review',
  'impl_plan_review',
  'marketing_plan_draft',
  'exec_summary',
  'ceo_package',
  'apply_approvals',
  'marketing_plan',
  'content',
  'image',
  'video',
  'final_review',
] as const;

export type AiStepKey = (typeof AI_STEP_KEYS)[number] | (typeof AI_LEGACY_STEP_KEYS)[number];

export const AI_STEP_LABEL_VI: Record<AiStepKey, string> = {
  brief: 'Brief chốt khách',
  solution: 'Solution (AI AM soạn vào Kế hoạch MKT sơ bộ)',
  solution_submit: 'Nộp Solution cho Sales',
  solution_review: 'Chờ Sales duyệt Solution',
  quote: 'Bảng báo giá (quote sheet)',
  contract: 'Hợp đồng nháp + file DOCX',
  qa_check: 'AI tự kiểm tra',
  quote_submit: 'Nộp báo giá cho CEO (đủ 3 file)',
  quote_review: 'Chờ CEO duyệt báo giá',
  delivery_start: 'Bắt đầu triển khai deal AI (tạo MP chính thức, dự án Triển khai, giao AI Marketing Leader)',
  contract_submit: 'Nộp hợp đồng cho GDKD duyệt — bước cũ',
  contract_review: 'Chờ GDKD duyệt hợp đồng — bước cũ',
  leader_accept: 'AI Marketing Leader nhận dự án Triển khai — bước cũ',
  mkt_plan: 'Marketing Plan chính thức (AI Leader soạn, tài liệu làm việc)',
  mkt_plan_review: 'Chờ CEO duyệt Marketing Plan chính thức — bước cũ',
  impl_plan: 'Kế hoạch Triển khai (AI Leader lập, phân công, sẵn sàng kích hoạt)',
  impl_plan_review: 'Chờ CEO duyệt Kế hoạch Triển khai — bước cũ',
  impl_activate: 'Kích hoạt công việc Triển khai',
  marketing_plan_draft: 'Kế hoạch Marketing (nháp) — bước cũ',
  exec_summary: 'Tóm tắt trình CEO — bước cũ',
  ceo_package: 'CEO duyệt gói — bước cũ',
  apply_approvals: 'Áp dụng duyệt — bước cũ',
  marketing_plan: 'Kế hoạch Marketing chính thức — bước cũ',
  content: 'Content — bước cũ',
  image: 'Hình ảnh — bước cũ',
  video: 'Video — bước cũ',
  final_review: 'Duyệt cuối — bước cũ',
};

/** Which stage switch governs each step (null = no switch: waits for a human decision or internal check). */
export const AI_STEP_STAGE: Record<AiStepKey, AiStage | null> = {
  brief: 'solution',
  solution: 'solution',
  solution_submit: 'solution',
  solution_review: null,
  quote: 'quote',
  contract: 'contract',
  qa_check: null,
  quote_submit: 'quote',
  quote_review: null,
  delivery_start: 'marketing_plan',
  contract_submit: 'contract',
  contract_review: null,
  leader_accept: 'marketing_plan',
  mkt_plan: 'marketing_plan',
  mkt_plan_review: null,
  impl_plan: 'marketing_plan',
  impl_plan_review: null,
  impl_activate: 'marketing_plan',
  marketing_plan_draft: 'marketing_plan',
  exec_summary: null,
  ceo_package: null,
  apply_approvals: null,
  marketing_plan: 'marketing_plan',
  content: 'content',
  image: 'image',
  video: 'video',
  final_review: null,
};

/** Steps that only wait for a human decision made on the existing CRM screens. */
export const AI_WAIT_STEPS: ReadonlySet<AiStepKey> = new Set<AiStepKey>([
  'solution_review',
  'quote_review',
  'contract_review',
  'mkt_plan_review',
  'impl_plan_review',
]);

/** No orchestrator-only gates any more: approvals happen on the normal CRM screens. */
export const AI_GATE_STEPS: ReadonlySet<AiStepKey> = new Set<AiStepKey>();

/** Who the run is waiting on, shown on the deal card with a link to the existing screen. */
export interface AiWaitingOn {
  step: AiStepKey;
  who: string;
  label: string;
  href: string;
  since?: string;
}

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
  | 'module_error'
  | 'ai_staff_missing'
  | 'human_owner';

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
