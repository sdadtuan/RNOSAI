/**
 * Feature flags for the Meta Ads AI Agent.
 *
 * Same names and default (OFF) as ptt_meta/agent_flags.py. This service does
 * not use @nestjs/config: the API reads process.env through AppConfigService
 * elsewhere, and this module takes a small reader with the same get() shape.
 * B0 does not register the module on AppModule, so process startup is unchanged.
 */

import { runtimeFlagOn } from '../feature-flags/feature-flag-overlay';

export interface MetaAgentFlag {
  readonly name: string;
  readonly batch: string;
}

export const META_AGENT_FLAG_CATALOG: readonly MetaAgentFlag[] = [
  { name: "PTT_META_AGENT_ACCOUNT_CURRENCY_ENABLED", batch: "B1" },
  { name: "PTT_META_AGENT_STRICT_TOKEN_VAULT_ENABLED", batch: "B2" },
  { name: "PTT_META_AGENT_TENANT_RLS_ENABLED", batch: "B3" },
  { name: "PTT_META_AGENT_AUDIT_LOG_ENABLED", batch: "B4" },
  { name: "PTT_META_AGENT_TENANT_RBAC_ENABLED", batch: "B4" },
  { name: "PTT_META_AGENT_GATEWAY_ENABLED", batch: "B5" },
  { name: "PTT_META_AGENT_AD_LEVEL_INSIGHTS_ENABLED", batch: "B6" },
  { name: "PTT_META_AGENT_ALERT_DISPATCH_ENABLED", batch: "B7" },
  { name: "PTT_META_AGENT_ZALO_ENABLED", batch: "B7" },
  { name: "PTT_META_AGENT_HOT_SYNC_ENABLED", batch: "B8" },
  { name: "PTT_META_AGENT_DIGEST_ENABLED", batch: "B9" },
  { name: "PTT_META_AGENT_AUDIT_RULES_ENABLED", batch: "B10" },
  { name: "PTT_META_AGENT_LEARNING_SYNC_ENABLED", batch: "B10" },
  { name: "PTT_META_AGENT_ACCOUNT_HEALTH_ENABLED", batch: "B11" },
  { name: "PTT_META_AGENT_SEASONALITY_ENABLED", batch: "B12" },
  { name: "PTT_META_AGENT_HANDOFF_ENABLED", batch: "B12" },
  { name: "PTT_META_AGENT_SIGNAL_QUALITY_ENABLED", batch: "B13" },
  { name: "PTT_META_AGENT_DECISION_LOG_ENABLED", batch: "B14" },
  { name: "PTT_META_AGENT_BRAND_KB_ENABLED", batch: "B15" },
  { name: "PTT_META_AGENT_SAC_AUDIT_ENABLED", batch: "B16" },
  { name: "PTT_META_AGENT_RECOMMENDATIONS_ENABLED", batch: "C1" },
  { name: "PTT_META_AGENT_PACING_FORECAST_ENABLED", batch: "C3" },
  { name: "PTT_META_AGENT_POLICY_SIM_ENABLED", batch: "C4" },
  { name: "PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED", batch: "C7" },
  { name: "PTT_META_AGENT_PREFLIGHT_ENABLED", batch: "C8" },
  { name: "PTT_META_AGENT_AUDIT_FULL_ENABLED", batch: "C9" },
  { name: "PTT_META_AGENT_AGENT_LOOP_ENABLED", batch: "C10" },
  { name: "PTT_META_AGENT_SHADOW_ENABLED", batch: "C10" },
  { name: "PTT_META_AGENT_TRUST_SCORE_ENABLED", batch: "C11" },
  { name: "PTT_META_AGENT_BACKTEST_ENABLED", batch: "C12" },
  { name: "PTT_META_AGENT_CLIENT_MEMORY_ENABLED", batch: "C13" },
  { name: "PTT_META_AGENT_AGENT_ROLES_ENABLED", batch: "C14" },
  { name: "PTT_META_AGENT_LLM_ENABLED", batch: "C15" },
  { name: "PTT_META_AGENT_CHAT_ENABLED", batch: "C16" },
  { name: "PTT_META_AGENT_NARRATIVE_REPORT_ENABLED", batch: "C17" },
  { name: "PTT_META_AGENT_UTM_CAPTURE_ENABLED", batch: "C18" },
  { name: "PTT_META_AGENT_PROJECT_DIM_ENABLED", batch: "C18" },
  // GĐ3 names only (D0). Nothing reads these yet; D11-D12 belong to GĐ3b after the pilot gate.
  { name: "PTT_META_AGENT_CR_CORE_ENABLED", batch: "D2" },
  { name: "PTT_META_AGENT_KILL_SWITCH_ENABLED", batch: "D3" },
  { name: "PTT_META_AGENT_BREAKERS_ENABLED", batch: "D4" },
  { name: "PTT_META_AGENT_WRITE_GATEWAY_ENABLED", batch: "D4" },
  { name: "PTT_META_AGENT_POLICY_LIVE_ENABLED", batch: "D5" },
  { name: "PTT_META_AGENT_CR_APPROVAL_ENABLED", batch: "D6" },
  { name: "PTT_META_AGENT_EXECUTOR_ENABLED", batch: "D7" },
  { name: "PTT_META_AGENT_ROLLBACK_ENABLED", batch: "D8" },
  { name: "PTT_META_AGENT_TOKEN_ROTATION_ENABLED", batch: "D9" },
  { name: "PTT_META_AGENT_L2_AUTO_ENABLED", batch: "D10" },
  { name: "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED", batch: "D10" },
  { name: "PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED", batch: "D11" },
  { name: "PTT_META_AGENT_AUDIENCES_ENABLED", batch: "D12" },
  { name: "PTT_META_AGENT_EXPERIMENTS_ENABLED", batch: "D12" },
  { name: "PTT_META_AGENT_BANDIT_ENABLED", batch: "D12" },
];

/** ops-web page flag for GĐ3, read by Next at build time. Listed so the 16 GĐ3 names are checked together. */
export const META_AGENT_GD3_UI_FLAGS: readonly string[] = ["NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED"];

/** Emergency stop. When set, every Meta write is refused whatever the other flags say. Default 0. */
export const META_AGENT_KILL_K0 = "PTT_META_AGENT_KILL_K0";

/**
 * Content Agent (GĐC1–GĐC3), names only (E0). Nothing reads these yet; the batch is the spec v2.6 task (TC.1–TC.14)
 * that will wire it. Kept out of META_AGENT_FLAG_CATALOG so agentFlagEnabled() is unchanged; read them with
 * contentFlagEnabled(). Same names and order as CONTENT_CATALOG in ptt_meta/agent_flags.py.
 */
export const META_AGENT_CONTENT_FLAG_CATALOG: readonly MetaAgentFlag[] = [
  { name: "PTT_META_AGENT_CONTENT_PLANNING_ENABLED", batch: "TC1" },
  { name: "PTT_META_AGENT_CONTENT_GENERATION_ENABLED", batch: "TC2" },
  { name: "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED", batch: "TC5" },
  { name: "PTT_META_AGENT_ASSET_GENERATION_ENABLED", batch: "TC3" },
  { name: "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED", batch: "TC4" },
  { name: "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED", batch: "TC4" },
  { name: "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED", batch: "TC6" },
  { name: "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED", batch: "TC7" },
  { name: "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED", batch: "TC8" },
  { name: "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED", batch: "TC8" },
  { name: "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED", batch: "TC9" },
  { name: "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED", batch: "TC10" },
  { name: "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED", batch: "TC14" },
  { name: "PTT_META_AGENT_CONTENT_ENGAGEMENT_ENABLED", batch: "TC11" },
  { name: "PTT_META_AGENT_CONTENT_AUTO_REPLY_ENABLED", batch: "TC12" },
];

/** ops-web page flag for the Content Agent, read by Next at build time. No page reads it yet. */
export const META_AGENT_CONTENT_UI_FLAGS: readonly string[] = ["NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED"];

/** GĐ4 CRM flags. Kept out of META_AGENT_FLAG_CATALOG so ads catalog checks stay unchanged. */
export const META_AGENT_GD4_FLAG_CATALOG: readonly MetaAgentFlag[] = [
  { name: "PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED", batch: "T4.1" },
  { name: "PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED", batch: "T4.3" },
  { name: "PTT_META_AGENT_CRM_CPQL_ENABLED", batch: "T4.4" },
  { name: "PTT_META_AGENT_CRM_RULE_SCORE_ENABLED", batch: "T4.4" },
  { name: "PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED", batch: "T4.5" },
  { name: "PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED", batch: "T4.6" },
];

const CATALOG_NAMES = new Set(META_AGENT_FLAG_CATALOG.map((flag) => flag.name));
const CONTENT_CATALOG_NAMES = new Set(META_AGENT_CONTENT_FLAG_CATALOG.map((flag) => flag.name));
const GD4_CATALOG_NAMES = new Set(META_AGENT_GD4_FLAG_CATALOG.map((flag) => flag.name));
const TRUTHY = new Set(["1", "true", "yes", "on"]);

export type EnvReader = (name: string) => string | undefined;

export function isAgentFlagName(name: string): boolean {
  return /^PTT_META_AGENT_[A-Z0-9_]+_ENABLED$/.test(name);
}

/** Unknown names and any value other than 1/true/yes/on are OFF. */
export function agentFlagEnabled(name: string, read: EnvReader): boolean {
  if (!CATALOG_NAMES.has(name)) {
    return false;
  }
  const raw = read(name);
  if (raw === undefined) {
    return false;
  }
  return TRUTHY.has(raw.trim().toLowerCase());
}

export function gd3FlagNames(): string[] {
  return [
    ...META_AGENT_FLAG_CATALOG.filter((flag) => flag.batch.startsWith("D")).map((flag) => flag.name),
    ...META_AGENT_GD3_UI_FLAGS,
  ];
}

/** Only Content Agent catalog names set to 1/true/yes/on are ON; ads names and the page flag are OFF here. */
export function contentFlagEnabled(name: string, read: EnvReader): boolean {
  if (!CONTENT_CATALOG_NAMES.has(name)) {
    return false;
  }
  const raw = read(name);
  return raw !== undefined && TRUTHY.has(raw.trim().toLowerCase());
}

export function contentFlagNames(): string[] {
  return [...META_AGENT_CONTENT_FLAG_CATALOG.map((flag) => flag.name), ...META_AGENT_CONTENT_UI_FLAGS];
}

/** Only GĐ4 catalog names set to 1/true/yes/on are ON. Default OFF. */
export function gd4FlagEnabled(name: string, read: EnvReader): boolean {
  if (!GD4_CATALOG_NAMES.has(name)) {
    return false;
  }
  const raw = read(name);
  return raw !== undefined && TRUTHY.has(raw.trim().toLowerCase());
}

export function gd4FlagNames(): string[] {
  return META_AGENT_GD4_FLAG_CATALOG.map((flag) => flag.name);
}

function gd4Runtime(name: string, read: EnvReader): boolean {
  const envOn = gd4FlagEnabled(name, read);
  if (read !== defaultEnvRead) return envOn;
  return runtimeFlagOn(name, process.env, envOn);
}

const defaultEnvRead: EnvReader = (name) => process.env[name];

export function crmValueSplitEnabled(read: EnvReader = defaultEnvRead): boolean {
  return gd4Runtime("PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED", read);
}

export function crmAttributionEnabled(read: EnvReader = defaultEnvRead): boolean {
  return gd4Runtime("PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED", read);
}

export function crmCpqlEnabled(read: EnvReader = defaultEnvRead): boolean {
  return gd4Runtime("PTT_META_AGENT_CRM_CPQL_ENABLED", read);
}

export function crmRuleScoreEnabled(read: EnvReader = defaultEnvRead): boolean {
  return gd4Runtime("PTT_META_AGENT_CRM_RULE_SCORE_ENABLED", read);
}

export function crmRevenueSyncEnabled(read: EnvReader = defaultEnvRead): boolean {
  return gd4Runtime("PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED", read);
}

export function crmKpiRecommendEnabled(read: EnvReader = defaultEnvRead): boolean {
  return gd4Runtime("PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED", read);
}

export function killK0Engaged(read: EnvReader): boolean {
  const raw = read(META_AGENT_KILL_K0);
  return raw !== undefined && TRUTHY.has(raw.trim().toLowerCase());
}
