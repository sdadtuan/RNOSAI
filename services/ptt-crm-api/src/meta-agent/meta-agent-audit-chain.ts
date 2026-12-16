import { createHash, randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { maskValue } from './meta-agent-log-mask';

/**
 * Append-only audit chain for `meta_agent_audit_log`, the same record layout and hash as
 * ptt_meta/audit_log.py (canonical_record + chain_hash). tests/test_meta_agent_gd2_c20.py and the Jest
 * spec use one shared vector, so the two writers cannot drift apart without a red test.
 *
 * Values put in before/after must be strings, integers, booleans, null or nested objects of those.
 * A float would print differently in Python and Node.
 */
export const AUDIT_LOG_FLAG = 'PTT_META_AGENT_AUDIT_LOG_ENABLED';
export const GENESIS_HASH = '0'.repeat(64);
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export interface ChainEvent {
  actor: string;
  action: string;
  objectRef: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  requestId?: string | null;
}

export function auditLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY.has((env[AUDIT_LOG_FLAG] ?? '').trim().toLowerCase());
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export interface ChainRow {
  seq: number;
  tenant_id: string;
  actor: string;
  action: string;
  object_ref: string;
  before: unknown;
  after: unknown;
  request_id: string | null;
  created_at: string;
  prev_hash: string;
}

/** Same keys and ordering as Python `canonical_record`. */
export function canonicalRecord(row: ChainRow): string {
  return JSON.stringify(
    sortKeys({
      seq: row.seq,
      tenant_id: row.tenant_id,
      actor: row.actor,
      action: row.action,
      object_ref: row.object_ref,
      before: row.before ?? null,
      after: row.after ?? null,
      request_id: row.request_id ?? null,
      created_at: row.created_at,
      prev_hash: row.prev_hash,
    }),
  );
}

export function chainHash(prevHash: string, canonical: string): string {
  return createHash('sha256').update(`${prevHash}${canonical}`, 'utf8').digest('hex');
}

/** Python writes microseconds: 2026-12-16T08:00:00.123456Z. */
export function auditTimestamp(now: Date = new Date()): string {
  return now.toISOString().replace('Z', '000Z');
}

/**
 * Appends one masked event inside the CALLER's transaction, so the change and its audit row commit
 * or roll back together. The advisory lock serialises writers per tenant like the Python side.
 */
export async function appendAuditEvent(client: PoolClient, tenantId: string, event: ChainEvent): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenantId]);
  const last = await client.query(
    `SELECT seq, hash FROM meta_agent_audit_log WHERE tenant_id = $1::uuid ORDER BY seq DESC LIMIT 1`,
    [tenantId],
  );
  const tail = last.rows[0] as { seq: string | number; hash: string } | undefined;
  const prevHash = tail ? String(tail.hash) : GENESIS_HASH;
  const seq = tail ? Number(tail.seq) + 1 : 1;
  const before = event.before == null ? null : maskValue(event.before);
  const after = event.after == null ? null : maskValue(event.after);
  const row: ChainRow = {
    seq,
    tenant_id: tenantId,
    actor: event.actor,
    action: event.action,
    object_ref: event.objectRef,
    before,
    after,
    request_id: event.requestId ?? null,
    created_at: auditTimestamp(),
    prev_hash: prevHash,
  };
  const digest = chainHash(prevHash, canonicalRecord(row));
  await client.query(
    `INSERT INTO meta_agent_audit_log (
       id, tenant_id, seq, actor, action, object_ref, before_state, after_state,
       request_id, prev_hash, hash, created_at
     ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12)`,
    [
      randomUUID(),
      tenantId,
      seq,
      row.actor,
      row.action,
      row.object_ref,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
      row.request_id,
      prevHash,
      digest,
      row.created_at,
    ],
  );
}
