/**
 * Feature flags for the Meta Ads AI Agent.
 *
 * Same names and default (OFF) as ptt_meta/agent_flags.py. This service does
 * not use @nestjs/config: the API reads process.env through AppConfigService
 * elsewhere, and this module takes a small reader with the same get() shape.
 * B0 does not register the module on AppModule, so process startup is unchanged.
 */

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
];

const CATALOG_NAMES = new Set(META_AGENT_FLAG_CATALOG.map((flag) => flag.name));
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
