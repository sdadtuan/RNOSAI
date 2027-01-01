export type FlagCard = {
  name: string;
  label: string;
  enabled: boolean;
  source: string;
  dangerous: boolean;
  prerequisites: Array<{ id: string; ok: boolean; blocking: boolean; hint: string }>;
  depends_on: string[];
  dependents: string[];
  last_reason: string | null;
  updated_by: string | null;
  updated_at: string | null;
  restart_required: string | null;
  config?: { pilot_target_ids?: string[]; public_media_base_url?: string; qc12_owner_id?: string };
};

export type FlagGroupId = 'gd01' | 'gd2' | 'gd3' | 'stage2' | 'content' | 'gd4' | 'system';

export function flagGroup(name: string): FlagGroupId {
  if (name.includes('CONTENT_') || name.includes('ASSET_') || name.startsWith('NEXT_PUBLIC_PTT_META_AGENT_CONTENT')) return 'content';
  if (name.includes('CRM_')) return 'gd4';
  if (name.includes('GD3_') || name === 'PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED' || name === 'PTT_META_AGENT_GD3_WORKER_ENABLED') return 'stage2';
  if (name.includes('_L2_') || name.includes('_L3_') || name.includes('CR_') || name.includes('KILL_SWITCH') || name.includes('BREAKERS') || name.includes('WRITE_GATEWAY') || name.includes('EXECUTOR') || name.includes('ROLLBACK') || name.includes('DRAFT_') || name.includes('AUDIENCE') || name.includes('EXPERIMENT') || name.includes('BANDIT') || name.includes('POLICY_LIVE') || name.includes('TOKEN_ROTATION') || name.includes('GD3_ENABLED')) return 'gd3';
  if (name.includes('RECOMMENDATIONS') || name.includes('PACING') || name.includes('POLICY_SIM') || name.includes('AUTONOMY') || name.includes('PREFLIGHT') || name.includes('AUDIT_FULL') || name.includes('AGENT_LOOP') || name.includes('SHADOW') || name.includes('TRUST') || name.includes('BACKTEST') || name.includes('CLIENT_MEMORY') || name.includes('AGENT_ROLES') || name.includes('LLM_') || name.includes('CHAT_') || name.includes('NARRATIVE') || name.includes('UTM_') || name.includes('PROJECT_DIM') || name.includes('_UI_ENABLED') || name.includes('GD2_DASHBOARD') || name.includes('HEALTH_UI') || name.includes('PORTAL_SUMMARY')) return 'gd2';
  return 'gd01';
}

export function filterFlags(
  flags: FlagCard[],
  query: string,
  group: FlagGroupId | 'all',
  mode: 'all' | 'on' | 'off' | 'locked' | 'blocked' | 'dangerous',
): FlagCard[] {
  const q = query.trim().toLowerCase();
  return flags.filter((flag) => {
    if (group !== 'all' && flagGroup(flag.name) !== group) return false;
    if (q && !`${flag.name} ${flag.label}`.toLowerCase().includes(q)) return false;
    if (mode === 'on' && !flag.enabled) return false;
    if (mode === 'off' && flag.enabled) return false;
    if (mode === 'locked' && flag.source !== 'env_locked_off' && flag.source !== 'env_override') return false;
    if (mode === 'dangerous' && !flag.dangerous) return false;
    if (mode === 'blocked' && !flag.prerequisites.some((item) => item.blocking && !item.ok)) return false;
    return true;
  });
}

export function canEnable(flag: FlagCard): boolean {
  if (flag.source === 'env_locked_off' || flag.source === 'env_override') return false;
  return !flag.prerequisites.some((item) => item.blocking && !item.ok);
}

export function confirmReady(flag: FlagCard, turningOn: boolean, reason: string, typed: string): boolean {
  if (reason.trim().length < 5) return false;
  if (turningOn && flag.dangerous && typed !== flag.name) return false;
  return true;
}

export function enabledDependents(flag: FlagCard, flags: FlagCard[]): FlagCard[] {
  const on = new Set(flags.filter((item) => item.enabled).map((item) => item.name));
  return flags.filter((item) => flag.dependents.includes(item.name) && on.has(item.name));
}
