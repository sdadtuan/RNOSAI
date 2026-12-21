import { randomUUID } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { appendAuditEvent, auditLogEnabled } from '../meta-agent/meta-agent-audit-chain';
import { recordAudit } from '../meta-agent/meta-agent-audit.stub';
import type { EnvReader } from '../meta-agent/meta-agent-flags';
import type { ChangeRequestStatus } from './campaign-writes.types';
import {
  ChangeItem,
  ChangeRequestError,
  ChangeRequestSource,
  CR_SOURCES,
  CR_START_KEY,
  CR_WORKFLOW_TYPE,
  IdempotencyConflictError,
  OBJECT_LEVELS,
  ObjectLevel,
  ObjectLockedError,
  TERMINAL_STATES,
  canonicalJson,
  changeTypeFor,
  checkTransition,
  crCoreEnabled,
  crFingerprint,
  crWorkflowId,
} from './change-requests';

/**
 * GĐ3 D2 ChangeRequest writes, twin of ptt_meta/change_requests.py. Every function runs inside the CALLER's
 * transaction and sets app.tenant_id first (GĐ3 tables use strict RLS), so the CR row, items, locks,
 * workflow start and audit row commit or roll back together. No route uses this in D2 (CR API is D13).
 */
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const RISK_LEVELS = new Set(['R0', 'R1', 'R2', 'R3', 'R4']);
const AUTONOMY_LEVELS = new Set(['L0', 'L1', 'L2', 'L3']);
const IDEMPOTENCY_INDEX = 'idx_cwr_gd3_tenant_idempotency';

export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }>;
}

export interface ChangeRequestRow {
  id: string;
  tenant_id: string;
  client_id: string;
  status: ChangeRequestStatus | string;
  idempotency_key: string | null;
  source: string | null;
  action: string | null;
  object_level: string | null;
  external_object_id: string | null;
  recommendation_id: string | null;
  parent_cr_id: string | null;
}

export interface CreateChangeRequestInput {
  tenant_id: string;
  client_id: string;
  submitted_by: string;
  source: ChangeRequestSource;
  idempotency_key: string;
  items: readonly ChangeItem[];
  action: string;
  recommendation_id?: string | null;
  risk_level?: string | null;
  autonomy_level?: string | null;
  precondition?: unknown;
  diff?: unknown;
  parent_cr_id?: string | null;
  object_level?: ObjectLevel | null;
  external_object_id?: string | null;
  campaign_id?: string | null;
  ad_account_id?: string | null;
  policy_version?: number | null;
  currency?: string | null;
  account_timezone?: string | null;
}

export interface CreateChangeRequestResult {
  change_request: ChangeRequestRow;
  created: boolean;
}

export interface TransitionChangeRequestInput {
  tenant_id: string;
  cr_id: string;
  from_state: ChangeRequestStatus;
  to_state: ChangeRequestStatus;
  idempotency_key: string;
  actor_id?: string | null;
  reason?: string | null;
}

export interface TransitionChangeRequestResult {
  change_request: ChangeRequestRow;
  replayed: boolean;
}

const CR_COLUMNS = `id::text, tenant_id::text, client_id::text, status, idempotency_key, source, action, object_level,
       external_object_id, recommendation_id::text, parent_cr_id::text`;

export const SET_TENANT_SQL = `SELECT set_config('app.tenant_id', $1, true)`;
const FIND_BY_KEY_SQL = `SELECT ${CR_COLUMNS} FROM campaign_write_requests WHERE tenant_id = $1::uuid AND idempotency_key = $2`;
const FIND_SQL = `SELECT ${CR_COLUMNS} FROM campaign_write_requests WHERE tenant_id = $1::uuid AND id = $2::uuid`;
const INSERT_CR_SQL = `INSERT INTO campaign_write_requests (
    id, tenant_id, client_id, channel, external_account_id, external_campaign_id, change_type, old_value, new_value,
    status, submitted_by, object_level, external_object_id, action, source, recommendation_id, risk_level,
    autonomy_level, policy_version, idempotency_key, precondition, diff, currency, account_timezone, parent_cr_id
  ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'meta', $4, $5, $6, $7::jsonb, $8::jsonb, 'DRAFT', $9, $10, $11, $12, $13,
    $14::uuid, $15, $16, $17, $18, $19::jsonb, $20::jsonb, $21, $22, $23::uuid)
  RETURNING ${CR_COLUMNS}`;
const INSERT_ITEM_SQL = `INSERT INTO change_request_items (tenant_id, cr_id, object_id, old_value, new_value)
  VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5::jsonb)`;
const LEGACY_HOLDER_SQL = `SELECT id::text FROM campaign_write_requests
  WHERE tenant_id = $1::uuid AND channel = 'meta' AND external_campaign_id = $2
    AND status IN ('pending_approval', 'approved')
  ORDER BY created_at, id LIMIT 1`;
const LOCK_SQL = `INSERT INTO meta_cr_object_locks (tenant_id, object_level, object_id, cr_id)
  VALUES ($1::uuid, $2, $3, $4::uuid)
  ON CONFLICT (tenant_id, object_level, object_id) DO NOTHING
  RETURNING cr_id::text`;
const LOCK_HOLDER_SQL = `SELECT cr_id::text FROM meta_cr_object_locks
  WHERE tenant_id = $1::uuid AND object_level = $2 AND object_id = $3`;
const START_STATE_SQL = `INSERT INTO meta_workflow_state (tenant_id, workflow_id, workflow_type, state)
  VALUES ($1::uuid, $2, $3, 'DRAFT') ON CONFLICT (tenant_id, workflow_id) DO NOTHING RETURNING workflow_id`;
const FIND_STEP_SQL = `SELECT from_state, to_state, metadata FROM meta_workflow_steps
  WHERE tenant_id = $1::uuid AND workflow_id = $2 AND idempotency_key = $3`;
const INSERT_STEP_SQL = `INSERT INTO meta_workflow_steps
    (tenant_id, workflow_id, workflow_type, from_state, to_state, idempotency_key, actor_id, reason, metadata)
  VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`;
const TRANSITION_STATE_SQL = `UPDATE meta_workflow_state SET state = $4, updated_at = NOW()
  WHERE tenant_id = $1::uuid AND workflow_id = $2 AND state = $3 RETURNING workflow_id`;
const SET_STATUS_SQL = `UPDATE campaign_write_requests SET status = $4, updated_at = NOW()
  WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = $3 RETURNING id`;
const RELEASE_SQL = `DELETE FROM meta_cr_object_locks WHERE tenant_id = $1::uuid AND cr_id = $2::uuid`;

function requireUuid(name: string, value: string | null | undefined, optional = false): string | null {
  if ((value === null || value === undefined) && optional) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw new ChangeRequestError(`${name}_invalid`);
  return value.toLowerCase();
}

function jsonValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { value: value ?? null };
}

function jsonb(value: unknown): string | null {
  return value === undefined || value === null ? null : canonicalJson(value);
}

function requireEnabled(read?: EnvReader): void {
  if (!crCoreEnabled(read)) throw new ChangeRequestError('cr_core_disabled');
}

async function setTenant(client: Queryable, tenantId: string): Promise<void> {
  await client.query(SET_TENANT_SQL, [tenantId]);
}

async function findByKey(client: Queryable, tenantId: string, key: string): Promise<ChangeRequestRow | null> {
  const res = await client.query(FIND_BY_KEY_SQL, [tenantId, key]);
  return (res.rows[0] as ChangeRequestRow | undefined) ?? null;
}

async function replayCreate(
  client: Queryable,
  tenantId: string,
  existing: ChangeRequestRow,
  key: string,
  fingerprint: string,
): Promise<CreateChangeRequestResult> {
  const step = await client.query(FIND_STEP_SQL, [tenantId, crWorkflowId(existing.id), CR_START_KEY]);
  const meta = (step.rows[0] as { metadata?: { fingerprint?: string } } | undefined)?.metadata;
  if (meta?.fingerprint !== fingerprint) throw new IdempotencyConflictError(key, existing.id);
  return { change_request: existing, created: false };
}

function isIdempotencyViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string; message?: string };
  return e?.code === '23505' && (e.constraint === IDEMPOTENCY_INDEX || String(e.message ?? '').includes(IDEMPOTENCY_INDEX));
}

/** The CR created with this idempotency key in this tenant, if any. */
export async function findChangeRequestByKey(client: Queryable, tenantId: string, key: string): Promise<ChangeRequestRow | null> {
  const tenant = requireUuid('tenant_id', tenantId) as string;
  await setTenant(client, tenant);
  return findByKey(client, tenant, key);
}

/** The GĐ3 CR holding this object, or else a pending/approved legacy row on this campaign (or parent campaign); null when free. */
export async function findObjectHolder(
  client: Queryable,
  tenantId: string,
  objectLevel: ObjectLevel,
  objectId: string,
  campaignId?: string | null,
): Promise<string | null> {
  const tenant = requireUuid('tenant_id', tenantId) as string;
  await setTenant(client, tenant);
  const held = await client.query(LOCK_HOLDER_SQL, [tenant, objectLevel, objectId]);
  const holder = (held.rows[0] as { cr_id: string } | undefined)?.cr_id;
  if (holder) return holder;
  const legacyCampaign = objectLevel === 'campaign' ? objectId : (campaignId ?? '').trim() || null;
  if (!legacyCampaign) return null;
  const legacy = await client.query(LEGACY_HOLDER_SQL, [tenant, legacyCampaign]);
  return (legacy.rows[0] as { id: string } | undefined)?.id ?? null;
}

/** Create a DRAFT CR, or return the one this key already created with the same content. */
export async function createChangeRequestInTx(
  client: Queryable,
  input: CreateChangeRequestInput,
  read?: EnvReader,
): Promise<CreateChangeRequestResult> {
  requireEnabled(read);
  const tenantId = requireUuid('tenant_id', input.tenant_id) as string;
  const clientId = requireUuid('client_id', input.client_id) as string;
  const recommendationId = requireUuid('recommendation_id', input.recommendation_id, true);
  const parentCrId = requireUuid('parent_cr_id', input.parent_cr_id, true);
  const key = (input.idempotency_key ?? '').trim();
  if (!key) throw new ChangeRequestError('idempotency_key_required');
  if (!(input.submitted_by ?? '').trim()) throw new ChangeRequestError('submitted_by_required');
  if (!(CR_SOURCES as readonly string[]).includes(input.source)) throw new ChangeRequestError('source_invalid');
  if (input.risk_level != null && !RISK_LEVELS.has(input.risk_level)) throw new ChangeRequestError('risk_level_invalid');
  if (input.autonomy_level != null && !AUTONOMY_LEVELS.has(input.autonomy_level)) {
    throw new ChangeRequestError('autonomy_level_invalid');
  }
  if (!input.items.length) throw new ChangeRequestError('items_required');
  for (const item of input.items) {
    if (!(OBJECT_LEVELS as readonly string[]).includes(item.object_level)) throw new ChangeRequestError('object_level_invalid');
    if (!String(item.object_id ?? '').trim()) throw new ChangeRequestError('object_id_required');
  }
  const changeType = changeTypeFor(input.action);
  const headerLevel = input.object_level ?? input.items[0].object_level;
  const headerObject = input.external_object_id ?? input.items[0].object_id;
  if (!(OBJECT_LEVELS as readonly string[]).includes(headerLevel)) throw new ChangeRequestError('object_level_invalid');
  const parentCampaign = (input.campaign_id ?? '').trim() || null;
  const externalCampaignId = headerLevel === 'campaign' ? headerObject : parentCampaign ?? headerObject;
  const fingerprint = crFingerprint({
    client_id: clientId,
    source: input.source,
    action: input.action,
    items: input.items,
    recommendation_id: recommendationId,
    parent_cr_id: parentCrId,
    precondition: input.precondition,
    diff: input.diff,
  });
  const objectKeys = new Set([canonicalJson([headerLevel, headerObject])]);
  for (const item of input.items) objectKeys.add(canonicalJson([item.object_level, item.object_id]));
  const objects = [...objectKeys].sort().map((row) => JSON.parse(row) as [string, string]);
  const legacyCampaigns = [
    ...new Set([
      ...objects.filter(([level]) => level === 'campaign').map(([, id]) => id),
      ...(parentCampaign ? [parentCampaign] : []),
    ]),
  ].sort();

  await setTenant(client, tenantId);
  const existing = await findByKey(client, tenantId, key);
  if (existing) return replayCreate(client, tenantId, existing, key, fingerprint);

  const crId = randomUUID();
  const first = input.items[0];
  let created: ChangeRequestRow;
  await client.query('SAVEPOINT cr_insert');
  try {
    const res = await client.query(INSERT_CR_SQL, [
      crId, tenantId, clientId, input.ad_account_id ?? null, externalCampaignId, changeType,
      canonicalJson(jsonValue(first.old_value)), canonicalJson(jsonValue(first.new_value)), input.submitted_by,
      headerLevel, headerObject, input.action, input.source, recommendationId, input.risk_level ?? null,
      input.autonomy_level ?? null, input.policy_version ?? null, key, jsonb(input.precondition), jsonb(input.diff),
      input.currency ?? null, input.account_timezone ?? null, parentCrId,
    ]);
    created = res.rows[0] as ChangeRequestRow;
    await client.query('RELEASE SAVEPOINT cr_insert');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT cr_insert');
    if (!isIdempotencyViolation(err)) throw err;
    const raced = await findByKey(client, tenantId, key);
    if (!raced) throw err;
    return replayCreate(client, tenantId, raced, key, fingerprint);
  }

  for (const item of input.items) {
    await client.query(INSERT_ITEM_SQL, [tenantId, crId, item.object_id, jsonb(item.old_value), jsonb(item.new_value)]);
  }
  for (const campaign of legacyCampaigns) {
    const legacy = await client.query(LEGACY_HOLDER_SQL, [tenantId, campaign]);
    const holder = (legacy.rows[0] as { id: string } | undefined)?.id;
    if (holder) throw new ObjectLockedError('campaign', campaign, holder);
  }
  for (const [level, objectId] of objects) {
    const locked = await client.query(LOCK_SQL, [tenantId, level, objectId, crId]);
    if (locked.rows[0]) continue;
    const held = await client.query(LOCK_HOLDER_SQL, [tenantId, level, objectId]);
    const holder = (held.rows[0] as { cr_id: string } | undefined)?.cr_id;
    if (holder && holder !== crId) throw new ObjectLockedError(level, objectId, holder);
  }
  const workflowId = crWorkflowId(crId);
  const started = await client.query(START_STATE_SQL, [tenantId, workflowId, CR_WORKFLOW_TYPE]);
  if (!started.rows[0]) throw new ChangeRequestError('workflow_conflict', `workflow ${workflowId} already started`);
  await client.query(INSERT_STEP_SQL, [
    tenantId, workflowId, CR_WORKFLOW_TYPE, null, 'DRAFT', CR_START_KEY, null, null,
    canonicalJson({ fingerprint, objects }),
  ]);
  const event = {
    actor: input.submitted_by,
    action: 'change_request.created',
    objectRef: crId,
    after: { status: 'DRAFT', source: input.source, action: input.action, objects },
  };
  if (auditLogEnabled()) await appendAuditEvent(client as PoolClient, tenantId, event);
  else recordAudit({ ...event, tenantId });
  return { change_request: created, created: true };
}

/** Compare-and-set along ALLOWED_TRANSITIONS; terminal states release the CR's object locks. */
export async function transitionChangeRequestInTx(
  client: Queryable,
  input: TransitionChangeRequestInput,
  read?: EnvReader,
): Promise<TransitionChangeRequestResult> {
  requireEnabled(read);
  const tenantId = requireUuid('tenant_id', input.tenant_id) as string;
  const crId = requireUuid('cr_id', input.cr_id) as string;
  checkTransition(input.from_state, input.to_state);
  const key = (input.idempotency_key ?? '').trim();
  if (!key) throw new ChangeRequestError('idempotency_key_required');
  await setTenant(client, tenantId);
  const found = await client.query(FIND_SQL, [tenantId, crId]);
  const row = found.rows[0] as ChangeRequestRow | undefined;
  if (!row) throw new ChangeRequestError('not_found');
  const workflowId = crWorkflowId(crId);
  const step = await client.query(FIND_STEP_SQL, [tenantId, workflowId, key]);
  const prior = step.rows[0] as { from_state: string | null; to_state: string } | undefined;
  if (prior) {
    if (prior.from_state !== input.from_state || prior.to_state !== input.to_state) {
      throw new ChangeRequestError('idempotency_conflict', `step key ${key} was used for another transition`);
    }
    return { change_request: row, replayed: true };
  }
  const moved = await client.query(TRANSITION_STATE_SQL, [tenantId, workflowId, input.from_state, input.to_state]);
  if (!moved.rows[0]) throw new ChangeRequestError('status_conflict', `CR ${crId} is not ${input.from_state}`);
  await client.query(INSERT_STEP_SQL, [
    tenantId, workflowId, CR_WORKFLOW_TYPE, input.from_state, input.to_state, key, input.actor_id ?? null,
    input.reason ?? null, '{}',
  ]);
  const set = await client.query(SET_STATUS_SQL, [tenantId, crId, input.from_state, input.to_state]);
  if (!set.rows[0]) throw new ChangeRequestError('status_conflict', `CR ${crId} is ${row.status}, not ${input.from_state}`);
  if (TERMINAL_STATES.has(input.to_state)) await client.query(RELEASE_SQL, [tenantId, crId]);
  const updated = await client.query(FIND_SQL, [tenantId, crId]);
  return { change_request: (updated.rows[0] as ChangeRequestRow | undefined) ?? row, replayed: false };
}

/** Standalone use (tests, later batches): one transaction per call. */
export class ChangeRequestsRepository {
  constructor(
    private readonly pool: Pick<Pool, 'connect'>,
    private readonly read: EnvReader = (name) => process.env[name],
  ) {}

  private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async create(input: CreateChangeRequestInput): Promise<CreateChangeRequestResult> {
    requireEnabled(this.read);
    return this.tx((client) => createChangeRequestInTx(client, input, this.read));
  }

  async transition(input: TransitionChangeRequestInput): Promise<TransitionChangeRequestResult> {
    requireEnabled(this.read);
    return this.tx((client) => transitionChangeRequestInTx(client, input, this.read));
  }
}
