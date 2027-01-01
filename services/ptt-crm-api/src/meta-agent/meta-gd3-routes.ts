/**
 * GĐ3 D13 routes in ONE place: path on the internal API, flags, roles (tenant_role_assignments.role_code) and the
 * body / query fields accepted. The same table lives in ptt_meta/cr_api.py (ROUTES); the Python side checks again
 * and keeps the final say (D6 signing by role_code, creator never signs, two people for L1 -> L2).
 * Route names and role groups are PROPOSALS.
 */
import { runtimeFlagOn } from '../feature-flags/feature-flag-overlay';

export const GD3_FLAGS = {
  cr_core: 'PTT_META_AGENT_CR_CORE_ENABLED',
  approval: 'PTT_META_AGENT_CR_APPROVAL_ENABLED',
  executor: 'PTT_META_AGENT_EXECUTOR_ENABLED',
  rollback: 'PTT_META_AGENT_ROLLBACK_ENABLED',
  kill: 'PTT_META_AGENT_KILL_SWITCH_ENABLED',
  breakers: 'PTT_META_AGENT_BREAKERS_ENABLED',
  policy: 'PTT_META_AGENT_POLICY_LIVE_ENABLED',
  l2: 'PTT_META_AGENT_L2_AUTO_ENABLED',
  l3: 'PTT_META_AGENT_L3_PLAYBOOKS_ENABLED',
  token: 'PTT_META_AGENT_TOKEN_ROTATION_ENABLED',
  portal: 'PTT_META_AGENT_PORTAL_SUMMARY_ENABLED',
  draft: 'PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED',
  experiments: 'PTT_META_AGENT_EXPERIMENTS_ENABLED',
  audiences: 'PTT_META_AGENT_AUDIENCES_ENABLED',
  bandit: 'PTT_META_AGENT_BANDIT_ENABLED',
} as const;
export type Gd3Flag = keyof typeof GD3_FLAGS;

export const GD3_DISABLED: Record<Gd3Flag, string> = {
  cr_core: 'gd3_cr_disabled',
  approval: 'gd3_approval_disabled',
  executor: 'gd3_executor_disabled',
  rollback: 'gd3_rollback_disabled',
  kill: 'gd3_kill_switch_disabled',
  breakers: 'gd3_breakers_disabled',
  policy: 'gd3_policy_disabled',
  l2: 'gd3_l2_disabled',
  l3: 'gd3_l3_disabled',
  token: 'gd3_token_disabled',
  portal: 'portal_summary_disabled',
  draft: 'gd3_draft_campaigns_disabled',
  experiments: 'gd3_experiments_disabled',
  audiences: 'gd3_audiences_disabled',
  bandit: 'gd3_bandit_disabled',
};

const VIEW = ['admin_tenant', 'approver', 'media_buyer', 'account_manager'] as const;
const DECIDE = ['admin_tenant', 'approver', 'media_buyer'] as const;
const PROMOTE = ['admin_tenant', 'approver'] as const;
const ADMIN = ['admin_tenant'] as const;
/** D12 A1: drafts need CAP, which the account manager does not have (403 instead of REJECTED_BY_POLICY). */
const DRAFT_CREATE = DECIDE;
/** D11 proposal: who may check a creative upload (clients never). */
const CREATIVE_UPLOAD = ['admin_tenant', 'approver', 'media_buyer', 'account_manager'] as const;
/** "status" is accepted only so a non-PAUSED value is refused and audited by the Python side (never applied). */
const DRAFT_BODY = [
  'idempotency_key', 'client_id', 'external_account_id', 'template_id', 'campaign_name', 'adset_name', 'ad_name',
  'daily_budget', 'creative_submission_id', 'countries', 'age_min', 'age_max', 'landing_url', 'primary_text',
  'headline', 'keywords', 'landing_probe', 'status',
] as const;
/** D12: experiment design / audience / bandit run fields (forged keys such as actor, tenant_id, status: 400). */
const EXPERIMENT_BODY = [
  'client_id', 'ad_account_id', 'campaign_id', 'hypothesis', 'variable', 'primary_metric', 'arms', 'baseline_rate',
  'expected_daily_traffic_per_arm', 'duration_days',
] as const;
const AUDIENCE_BODY = [
  'idempotency_key', 'client_id', 'ad_account_id', 'type', 'name', 'rule', 'lookalike', 'source_ref', 'consent_id',
] as const;
const BANDIT_BODY = ['idempotency_key', 'client_id', 'ad_account_id', 'seed', 'adsets'] as const;

export interface Gd3Route {
  name: string;
  method: 'GET' | 'POST';
  pattern: RegExp;
  flags: readonly Gd3Flag[];
  roles: readonly string[];
  body?: readonly string[];
  query?: readonly string[];
  kind?: 'staff' | 'client';
}

const ID = '[^/]+';
export const GD3_ROUTES: readonly Gd3Route[] = [
  { name: 'cr.list', method: 'GET', pattern: /^\/change-requests$/, flags: ['cr_core'], roles: VIEW,
    query: ['status', 'client_id', 'risk_level', 'source', 'ad_account_id', 'cursor', 'limit'] },
  { name: 'cr.detail', method: 'GET', pattern: new RegExp(`^/change-requests/${ID}$`), flags: ['cr_core'], roles: VIEW },
  { name: 'cr.approve', method: 'POST', pattern: new RegExp(`^/change-requests/${ID}/approve$`), flags: ['cr_core', 'approval'],
    roles: DECIDE, body: ['comment'] },
  { name: 'cr.edit_approve', method: 'POST', pattern: new RegExp(`^/change-requests/${ID}/edit-approve$`),
    flags: ['cr_core', 'approval'], roles: DECIDE, body: ['edits', 'comment'] },
  { name: 'cr.reject', method: 'POST', pattern: new RegExp(`^/change-requests/${ID}/reject$`), flags: ['cr_core', 'approval'],
    roles: DECIDE, body: ['reason'] },
  { name: 'cr.cancel', method: 'POST', pattern: new RegExp(`^/change-requests/${ID}/cancel$`), flags: ['cr_core'], roles: VIEW,
    body: ['reason'] },
  { name: 'cr.rollback', method: 'POST', pattern: new RegExp(`^/change-requests/${ID}/rollback$`), flags: ['cr_core', 'rollback'],
    roles: DECIDE, body: ['reason'] },
  { name: 'cr.undo', method: 'POST', pattern: new RegExp(`^/change-requests/${ID}/undo$`), flags: ['cr_core', 'rollback'],
    roles: DECIDE, body: ['reason'] },
  { name: 'policy.effective', method: 'GET', pattern: /^\/policy\/effective$/, flags: ['policy'], roles: VIEW,
    query: ['client_id', 'ad_account_id', 'playbook_code'] },
  { name: 'autonomy.l2_gate', method: 'GET', pattern: new RegExp(`^/autonomy/accounts/${ID}/l2-gate$`), flags: ['l2'], roles: VIEW,
    query: ['client_id', 'action_type'] },
  { name: 'autonomy.l3_gate', method: 'GET', pattern: new RegExp(`^/autonomy/accounts/${ID}/l3-gate$`), flags: ['l3'], roles: VIEW,
    query: ['client_id', 'playbook_code'] },
  { name: 'autonomy.ledger', method: 'GET', pattern: new RegExp(`^/autonomy/accounts/${ID}/ledger$`), flags: ['l2'], roles: VIEW,
    query: ['client_id'] },
  { name: 'autonomy.request', method: 'POST', pattern: new RegExp(`^/autonomy/accounts/${ID}/promotions$`), flags: ['l2'],
    roles: PROMOTE, body: ['client_id', 'action_type'] },
  { name: 'autonomy.confirm', method: 'POST', pattern: new RegExp(`^/autonomy/accounts/${ID}/promotions/${ID}/confirm$`),
    flags: ['l2'], roles: PROMOTE, body: ['client_id'] },
  { name: 'autonomy.promote_l3', method: 'POST', pattern: new RegExp(`^/autonomy/accounts/${ID}/l3$`), flags: ['l3'],
    roles: PROMOTE, body: ['client_id', 'playbook_code'] },
  { name: 'autonomy.fact', method: 'POST', pattern: new RegExp(`^/autonomy/accounts/${ID}/facts$`), flags: ['l2'], roles: ADMIN,
    body: ['client_id', 'name', 'passed', 'detail', 'playbook_code'] },
  { name: 'autonomy.demote', method: 'POST', pattern: new RegExp(`^/autonomy/accounts/${ID}/demote$`), flags: ['l2'],
    roles: DECIDE, body: ['client_id', 'reason', 'level', 'action_type', 'playbook_code'] },
  { name: 'autonomy.lift_freeze', method: 'POST', pattern: new RegExp(`^/autonomy/accounts/${ID}/lift-freeze$`), flags: ['l3'],
    roles: PROMOTE, body: ['client_id', 'reason'] },
  { name: 'kill.list', method: 'GET', pattern: /^\/kill-switches$/, flags: ['kill'], roles: VIEW },
  { name: 'kill.activate', method: 'POST', pattern: /^\/kill-switches\/activate$/, flags: ['kill'], roles: DECIDE,
    body: ['level', 'scope_id', 'client_id', 'reason'] },
  { name: 'kill.deactivate', method: 'POST', pattern: /^\/kill-switches\/deactivate$/, flags: ['kill'], roles: PROMOTE,
    body: ['level', 'scope_id', 'client_id', 'reason'] },
  { name: 'breakers.list', method: 'GET', pattern: /^\/breakers$/, flags: ['breakers'], roles: VIEW },
  { name: 'breakers.reset', method: 'POST', pattern: /^\/breakers\/reset$/, flags: ['breakers'], roles: PROMOTE,
    body: ['code', 'scope', 'scope_id', 'reason', 'signals'] },
  { name: 'audit.list', method: 'GET', pattern: /^\/audit$/, flags: ['cr_core'], roles: PROMOTE,
    query: ['action', 'object_ref', 'cursor', 'limit'] },
  { name: 'token.decrypt_log', method: 'GET', pattern: /^\/tokens\/decrypt-log$/, flags: ['token'], roles: PROMOTE,
    query: ['object_ref', 'cursor', 'limit'] },
  { name: 'token.metadata', method: 'GET', pattern: /^\/tokens$/, flags: ['token'], roles: PROMOTE },
  { name: 'token.full_access', method: 'GET', pattern: /^\/tokens\/full-access$/, flags: ['token'], roles: PROMOTE },
  { name: 'portal.changes', method: 'GET', pattern: /^\/portal\/changes$/, flags: ['portal', 'cr_core'], roles: [],
    query: ['cursor', 'limit'], kind: 'client' },
  { name: 'draft.create', method: 'POST', pattern: /^\/draft-campaigns$/, flags: ['draft', 'cr_core'], roles: DRAFT_CREATE,
    body: DRAFT_BODY },
  { name: 'draft.preflight', method: 'POST', pattern: /^\/draft-campaigns\/preflight$/, flags: ['draft', 'cr_core'],
    roles: DRAFT_CREATE, body: DRAFT_BODY },
  { name: 'draft.detail', method: 'GET', pattern: new RegExp(`^/draft-campaigns/${ID}$`), flags: ['draft', 'cr_core'], roles: VIEW },
  { name: 'creative.upload', method: 'POST', pattern: /^\/creatives\/upload$/, flags: ['draft'], roles: CREATIVE_UPLOAD,
    body: ['client_id', 'creative_submission_id'] },
  { name: 'experiment.create', method: 'POST', pattern: /^\/experiments$/, flags: ['experiments'], roles: DECIDE,
    body: EXPERIMENT_BODY },
  { name: 'experiment.start', method: 'POST', pattern: new RegExp(`^/experiments/${ID}/start$`), flags: ['experiments'],
    roles: DECIDE, body: [] },
  { name: 'experiment.stop', method: 'POST', pattern: new RegExp(`^/experiments/${ID}/stop$`), flags: ['experiments'],
    roles: DECIDE, body: ['reason'] },
  { name: 'experiment.detail', method: 'GET', pattern: new RegExp(`^/experiments/${ID}$`), flags: ['experiments'], roles: VIEW },
  { name: 'experiment.list', method: 'GET', pattern: /^\/experiments$/, flags: ['experiments'], roles: VIEW },
  { name: 'audience.consent', method: 'POST', pattern: /^\/audiences\/consents$/, flags: ['audiences'], roles: ADMIN,
    body: ['client_id', 'ad_account_id', 'reference'] },
  { name: 'audience.create', method: 'POST', pattern: /^\/audiences$/, flags: ['audiences', 'cr_core'], roles: DECIDE,
    body: AUDIENCE_BODY },
  { name: 'audience.refresh', method: 'POST', pattern: new RegExp(`^/audiences/${ID}/refresh$`), flags: ['audiences', 'cr_core'],
    roles: DECIDE, body: ['idempotency_key', 'source_ref', 'consent_id'] },
  { name: 'audience.detail', method: 'GET', pattern: new RegExp(`^/audiences/${ID}$`), flags: ['audiences'], roles: VIEW },
  { name: 'audience.list', method: 'GET', pattern: /^\/audiences$/, flags: ['audiences'], roles: VIEW },
  { name: 'bandit.run', method: 'POST', pattern: /^\/bandit\/runs$/, flags: ['bandit', 'cr_core'], roles: DECIDE,
    body: BANDIT_BODY },
  { name: 'bandit.detail', method: 'GET', pattern: new RegExp(`^/bandit/runs/${ID}$`), flags: ['bandit'], roles: VIEW },
];

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function gd3FlagOn(flag: Gd3Flag, env: NodeJS.ProcessEnv = process.env): boolean {
  const name = GD3_FLAGS[flag];
  return runtimeFlagOn(name, env, TRUTHY.has((env[name] ?? '').trim().toLowerCase()));
}

/**
 * The module is loaded when at least one GĐ3 flag is on, the portal flag included (each route still answers 404
 * *_disabled by its own flags); with every flag off every route is a plain 404.
 */
export function anyGd3RouteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (Object.keys(GD3_FLAGS) as Gd3Flag[]).some((flag) => gd3FlagOn(flag, env));
}

export function findGd3Route(method: string, path: string): Gd3Route | undefined {
  return GD3_ROUTES.find((route) => route.method === method && route.pattern.test(path));
}
