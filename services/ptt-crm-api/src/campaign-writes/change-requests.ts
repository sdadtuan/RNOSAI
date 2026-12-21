import { createHash } from 'crypto';
import { agentFlagEnabled, EnvReader } from '../meta-agent/meta-agent-flags';
import type { CampaignChangeType, ChangeRequestStatus } from './campaign-writes.types';

/**
 * GĐ3 D2 ChangeRequest rules, twin of ptt_meta/change_requests.py: same 18 states, transitions,
 * ACTIVE_STATES, change_type map and fingerprint. Behind PTT_META_AGENT_CR_CORE_ENABLED (default OFF).
 * Nothing here writes to Meta or calls a model.
 */
export const CR_CORE_FLAG = 'PTT_META_AGENT_CR_CORE_ENABLED';
export const CR_WORKFLOW_TYPE = 'change_request';
export const CR_START_KEY = 'cr:start';

export const CHANGE_REQUEST_STATES: readonly ChangeRequestStatus[] = [
  'DRAFT', 'POLICY_CHECK', 'REJECTED_BY_POLICY', 'PENDING_APPROVAL', 'EXPIRED', 'REJECTED', 'APPROVED',
  'SCHEDULED', 'ON_HOLD', 'CANCELLED', 'QUEUED', 'EXECUTING', 'SUCCESS', 'PARTIAL', 'FAILED', 'MONITORING',
  'VERIFIED', 'ROLLED_BACK',
];

export const ALLOWED_TRANSITIONS: Readonly<Record<ChangeRequestStatus, readonly ChangeRequestStatus[]>> = {
  DRAFT: ['POLICY_CHECK'],
  POLICY_CHECK: ['REJECTED_BY_POLICY', 'PENDING_APPROVAL', 'SCHEDULED'],
  PENDING_APPROVAL: ['APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED'],
  APPROVED: ['SCHEDULED'],
  SCHEDULED: ['ON_HOLD', 'QUEUED', 'CANCELLED'],
  ON_HOLD: ['SCHEDULED', 'QUEUED', 'CANCELLED', 'EXPIRED'],
  QUEUED: ['EXECUTING', 'ON_HOLD', 'CANCELLED'],
  EXECUTING: ['SUCCESS', 'PARTIAL', 'FAILED', 'DRAFT'],
  SUCCESS: ['MONITORING'],
  PARTIAL: ['MONITORING'],
  MONITORING: ['VERIFIED', 'ROLLED_BACK'],
  REJECTED_BY_POLICY: [],
  REJECTED: [],
  EXPIRED: [],
  CANCELLED: [],
  FAILED: [],
  VERIFIED: [],
  ROLLED_BACK: [],
};

export const TERMINAL_STATES: ReadonlySet<ChangeRequestStatus> = new Set(
  CHANGE_REQUEST_STATES.filter((state) => ALLOWED_TRANSITIONS[state].length === 0),
);
/** Proposal: SUCCESS / PARTIAL / MONITORING keep the object lock during monitoring. */
export const ACTIVE_STATES: ReadonlySet<ChangeRequestStatus> = new Set(
  CHANGE_REQUEST_STATES.filter((state) => !TERMINAL_STATES.has(state)),
);

/** Read/compare only; pre-GĐ3 rows keep their status. */
export const LEGACY_STATUS_MAP: Readonly<Record<string, ChangeRequestStatus>> = {
  pending_approval: 'PENDING_APPROVAL',
  approved: 'APPROVED',
  rejected: 'REJECTED',
  executed: 'SUCCESS',
  execution_failed: 'FAILED',
  withdrawn: 'CANCELLED',
};

export const OBJECT_LEVELS = ['campaign', 'adset', 'ad', 'audience', 'account'] as const;
export type ObjectLevel = (typeof OBJECT_LEVELS)[number];
export const CR_SOURCES = ['human', 'agent', 'playbook', 'rollback'] as const;
export type ChangeRequestSource = (typeof CR_SOURCES)[number];

/** Proposal: action -> existing change_type CHECK value. The CHECK is not widened. */
export const CHANGE_TYPE_BY_ACTION: Readonly<Record<string, CampaignChangeType>> = {
  set_daily_budget: 'daily_budget',
  increase_budget: 'daily_budget',
  decrease_budget: 'daily_budget',
  daily_budget: 'daily_budget',
  budget: 'daily_budget',
  pause: 'status',
  resume: 'status',
  pause_campaign: 'status',
  pause_adset: 'status',
  pause_ad: 'status',
  pause_review: 'status',
  status: 'status',
  rename: 'name',
  name: 'name',
};

export class ChangeRequestError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'ChangeRequestError';
  }
}

export class InvalidTransitionError extends ChangeRequestError {
  constructor(readonly fromState: string, readonly toState: string) {
    super('invalid_transition', `${fromState} -> ${toState} is not allowed`);
  }
}

export class IdempotencyConflictError extends ChangeRequestError {
  constructor(readonly idempotencyKey: string, readonly crId: string) {
    super('idempotency_conflict', `idempotency_key ${idempotencyKey} already used by CR ${crId} with other content`);
  }
}

export class ObjectLockedError extends ChangeRequestError {
  constructor(readonly objectLevel: string, readonly objectId: string, readonly heldBy: string) {
    super('object_locked', `${objectLevel} ${objectId} is held by CR ${heldBy}`);
  }
}

export function crCoreEnabled(read: EnvReader = (name) => process.env[name]): boolean {
  return agentFlagEnabled(CR_CORE_FLAG, read);
}

export function checkTransition(fromState: string, toState: string): void {
  const next = ALLOWED_TRANSITIONS[fromState as ChangeRequestStatus];
  if (!next || !next.includes(toState as ChangeRequestStatus)) throw new InvalidTransitionError(fromState, toState);
}

export function changeTypeFor(action: string): CampaignChangeType {
  const type = CHANGE_TYPE_BY_ACTION[action];
  if (!type) throw new ChangeRequestError('change_type_unknown', `no change_type mapping for action ${action}`);
  return type;
}

/**
 * Same text as Python canonical_json: sorted keys, no spaces, UTF-8 kept as is, and integer-valued
 * numbers printed as integers (1.0 -> 1, -0 -> 0) recursively without touching booleans.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    const normalized = Object.is(value, -0) || value === 0 ? 0 : value;
    return Number.isInteger(normalized) ? BigInt(normalized).toString() : JSON.stringify(normalized);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface ChangeItem {
  object_level: ObjectLevel;
  object_id: string;
  old_value?: unknown;
  new_value?: unknown;
}

export interface FingerprintInput {
  client_id: string;
  source: string;
  action: string;
  items: readonly ChangeItem[];
  recommendation_id?: string | null;
  parent_cr_id?: string | null;
  precondition?: unknown;
  diff?: unknown;
}

export function crFingerprint(input: FingerprintInput): string {
  const rows = input.items
    .map((item) => canonicalJson([item.object_level, item.object_id, item.old_value ?? null, item.new_value ?? null]))
    .sort();
  const doc = {
    action: input.action,
    client_id: input.client_id,
    diff: input.diff ?? null,
    items: rows.map((row) => JSON.parse(row) as unknown),
    parent_cr_id: input.parent_cr_id ?? null,
    precondition: input.precondition ?? null,
    recommendation_id: input.recommendation_id ?? null,
    source: input.source,
  };
  return createHash('sha256').update(canonicalJson(doc), 'utf8').digest('hex');
}

export function crWorkflowId(crId: string): string {
  return `cr:${crId}`;
}
