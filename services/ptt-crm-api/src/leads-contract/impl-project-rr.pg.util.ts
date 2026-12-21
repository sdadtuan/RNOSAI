import type { PoolClient } from 'pg';
import { CRM_STAFF_ACTIVE_SQL, CRM_STAFF_CAN_RECEIVE_PROJECT_SQL } from '../crm-staff/crm-staff-boolean-sql.util';
import { FIND_IMPL_PROJECTS_NEEDING_RR_START_SQL } from './impl-project-rr-heal.sql';
import { formatImplPlanTimestamp } from './impl-plan-date.util';
import { mapImplProjectRow, type ImplProjectRow } from './impl-project-pg.util';
import {
  implPlanSlaDueAt,
  leaderInviteExpiresAt,
  pickNextLeaderStaff,
  resolveCanAccept,
  type ImplInviteRow,
} from './impl-project-rr.util';
import { businessCalendar } from '../leads-funnel/business-hours.util';

export type ImplRrNotifyTarget =
  | { kind: 'leader_invite'; staff_id: number; lead_id: number }
  | { kind: 'leader_forced'; staff_id: number; lead_id: number }
  | { kind: 'ceo_escalate'; lead_id: number };

export type ImplRrStartResult = {
  project: ImplProjectRow;
  notifies: ImplRrNotifyTarget[];
};

function mapInviteRow(row: Record<string, unknown>): ImplInviteRow {
  return {
    id: Number(row.id),
    project_id: Number(row.project_id),
    staff_id: Number(row.staff_id),
    round_order: Number(row.round_order),
    status: String(row.status) as ImplInviteRow['status'],
    invited_at: formatImplPlanTimestamp(row.invited_at) ?? '',
    expires_at: formatImplPlanTimestamp(row.expires_at) ?? '',
    responded_at: formatImplPlanTimestamp(row.responded_at),
  };
}

export async function findImplProjectsNeedingRrStart(
  client: PoolClient,
  limit = 25,
): Promise<Array<{ id: number; lead_id: number }>> {
  const result = await client.query(FIND_IMPL_PROJECTS_NEEDING_RR_START_SQL, [limit]);
  return result.rows
    .map((row) => ({ id: Number(row.id), lead_id: Number(row.lead_id) }))
    .filter((row) => Number.isFinite(row.id) && row.id > 0 && Number.isFinite(row.lead_id) && row.lead_id > 0);
}

export async function listLeaderPool(client: PoolClient): Promise<number[]> {
  const result = await client.query(
    `SELECT id
       FROM crm_staff
      WHERE ${CRM_STAFF_ACTIVE_SQL}
        AND ${CRM_STAFF_CAN_RECEIVE_PROJECT_SQL}
      ORDER BY id`,
  );
  return result.rows.map((r) => Number(r.id)).filter((id) => Number.isFinite(id) && id > 0);
}

export async function listInvitedStaffIds(client: PoolClient, projectId: number): Promise<number[]> {
  const result = await client.query(
    `SELECT DISTINCT staff_id FROM crm_impl_project_invites WHERE project_id = $1`,
    [projectId],
  );
  return result.rows.map((r) => Number(r.staff_id));
}

async function nextRoundOrder(client: PoolClient, projectId: number): Promise<number> {
  const result = await client.query(
    `SELECT COALESCE(MAX(round_order), 0) + 1 AS n FROM crm_impl_project_invites WHERE project_id = $1`,
    [projectId],
  );
  return Number(result.rows[0]?.n ?? 1);
}

async function cancelPendingInvites(client: PoolClient, projectId: number, ts: string): Promise<void> {
  await client.query(
    `UPDATE crm_impl_project_invites
        SET status = 'cancelled', responded_at = $2::timestamptz
      WHERE project_id = $1 AND status = 'pending'`,
    [projectId, ts],
  );
  await client.query(
    `UPDATE crm_impl_projects SET current_invite_id = NULL, updated_at = $2::timestamptz WHERE id = $1`,
    [projectId, ts],
  );
}

async function insertPendingInvite(
  client: PoolClient,
  projectId: number,
  staffId: number,
  roundOrder: number,
  invitedAt: Date,
  expiresAt: Date,
): Promise<ImplInviteRow> {
  const invitedIso = invitedAt.toISOString();
  const expiresIso = expiresAt.toISOString();
  const result = await client.query(
    `INSERT INTO crm_impl_project_invites
       (project_id, staff_id, round_order, status, invited_at, expires_at, created_at)
     VALUES ($1, $2, $3, 'pending', $4::timestamptz, $5::timestamptz, $4::timestamptz)
     RETURNING *`,
    [projectId, staffId, roundOrder, invitedIso, expiresIso],
  );
  const invite = mapInviteRow(result.rows[0] as Record<string, unknown>);
  await client.query(
    `UPDATE crm_impl_projects
        SET current_invite_id = $2,
            rr_started_at = COALESCE(rr_started_at, $3::timestamptz),
            status = 'CHO_TRIEN_KHAI',
            updated_at = $3::timestamptz
      WHERE id = $1`,
    [projectId, invite.id, invitedIso],
  );
  return invite;
}

async function escalateProjectToCeo(
  client: PoolClient,
  projectId: number,
  ts: string,
): Promise<ImplProjectRow> {
  await cancelPendingInvites(client, projectId, ts);
  const result = await client.query(
    `UPDATE crm_impl_projects
        SET status = 'CHO_CEO_PHAN_CONG',
            current_invite_id = NULL,
            updated_at = $2::timestamptz
      WHERE id = $1
      RETURNING *`,
    [projectId, ts],
  );
  return mapImplProjectRow(result.rows[0] as Record<string, unknown>);
}

/** Start Flow B RR immediately after contract promote creates the project row. */
export async function startLeaderRoundRobin(
  client: PoolClient,
  projectId: number,
  leadId: number,
  now: Date = new Date(),
): Promise<ImplRrStartResult> {
  const cal = businessCalendar('marketing');
  const pool = await listLeaderPool(client);
  const notifies: ImplRrNotifyTarget[] = [];
  const projResult = await client.query(`SELECT * FROM crm_impl_projects WHERE id = $1 FOR UPDATE`, [projectId]);
  const proj = projResult.rows[0] as Record<string, unknown> | undefined;
  if (!proj) throw new Error('Không tìm thấy project Triển khai');

  if (String(proj.status) === 'DA_NHAN_LEADER' || proj.marketing_leader_id != null) {
    return { project: mapImplProjectRow(proj), notifies };
  }

  const nextStaff = pickNextLeaderStaff(pool, []);
  const ts = now.toISOString();
  if (nextStaff == null) {
    const updated = await escalateProjectToCeo(client, projectId, ts);
    notifies.push({ kind: 'ceo_escalate', lead_id: leadId });
    return { project: updated, notifies };
  }

  const invite = await insertPendingInvite(
    client,
    projectId,
    nextStaff,
    1,
    now,
    leaderInviteExpiresAt(now, cal),
  );
  notifies.push({ kind: 'leader_invite', staff_id: nextStaff, lead_id: leadId });
  const refreshed = await client.query(`SELECT * FROM crm_impl_projects WHERE id = $1`, [projectId]);
  return {
    project: mapImplProjectRow(refreshed.rows[0] as Record<string, unknown>),
    notifies,
  };
}

export async function inviteNextLeaderOrEscalate(
  client: PoolClient,
  projectId: number,
  leadId: number,
  now: Date = new Date(),
): Promise<{ project: ImplProjectRow; notifies: ImplRrNotifyTarget[]; invited: boolean }> {
  const cal = businessCalendar('marketing');
  const pool = await listLeaderPool(client);
  const invited = await listInvitedStaffIds(client, projectId);
  const nextStaff = pickNextLeaderStaff(pool, invited);
  const ts = now.toISOString();
  const notifies: ImplRrNotifyTarget[] = [];

  if (nextStaff == null) {
    const project = await escalateProjectToCeo(client, projectId, ts);
    notifies.push({ kind: 'ceo_escalate', lead_id: leadId });
    return { project, notifies, invited: false };
  }

  const roundOrder = await nextRoundOrder(client, projectId);
  await insertPendingInvite(client, projectId, nextStaff, roundOrder, now, leaderInviteExpiresAt(now, cal));
  notifies.push({ kind: 'leader_invite', staff_id: nextStaff, lead_id: leadId });
  const refreshed = await client.query(`SELECT * FROM crm_impl_projects WHERE id = $1`, [projectId]);
  return {
    project: mapImplProjectRow(refreshed.rows[0] as Record<string, unknown>),
    notifies,
    invited: true,
  };
}

export async function findExpiredPendingInvites(
  client: PoolClient,
  now: Date,
  limit = 50,
): Promise<ImplInviteRow[]> {
  const result = await client.query(
    `SELECT i.*
       FROM crm_impl_project_invites i
       JOIN crm_impl_projects p ON p.id = i.project_id
      WHERE i.status = 'pending'
        AND i.expires_at <= $1::timestamptz
        AND p.status = 'CHO_TRIEN_KHAI'
      ORDER BY i.expires_at
      LIMIT $2`,
    [now.toISOString(), limit],
  );
  return result.rows.map((r) => mapInviteRow(r as Record<string, unknown>));
}

export async function expireInvite(
  client: PoolClient,
  inviteId: number,
  ts: string,
): Promise<ImplInviteRow | null> {
  const result = await client.query(
    `UPDATE crm_impl_project_invites
        SET status = 'expired', responded_at = $2::timestamptz
      WHERE id = $1 AND status = 'pending'
      RETURNING *`,
    [inviteId, ts],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return row ? mapInviteRow(row) : null;
}

export async function acceptImplProjectLeader(
  client: PoolClient,
  leadId: number,
  staffId: number,
  now: Date = new Date(),
): Promise<{ project: ImplProjectRow; notifies: ImplRrNotifyTarget[] }> {
  const cal = businessCalendar('marketing');
  const ts = now.toISOString();
  const planDue = implPlanSlaDueAt(now, cal).toISOString();

  const projLock = await client.query(
    `SELECT * FROM crm_impl_projects WHERE lead_id = $1 FOR UPDATE`,
    [leadId],
  );
  const proj = projLock.rows[0] as Record<string, unknown> | undefined;
  if (!proj) throw new Error('Chưa có project Triển khai');

  const inviteResult = await client.query(
    `SELECT * FROM crm_impl_project_invites
      WHERE project_id = $1 AND status = 'pending'
      ORDER BY id DESC LIMIT 1 FOR UPDATE`,
    [Number(proj.id)],
  );
  const invite = inviteResult.rows[0] as Record<string, unknown> | undefined;
  if (!invite) throw new Error('Không có lời mời đang chờ');
  if (Number(invite.staff_id) !== staffId) throw new Error('Bạn không phải người được mời');
  const exp = new Date(String(invite.expires_at));
  if (exp.getTime() <= now.getTime()) throw new Error('Lời mời đã hết hạn');

  await client.query(
    `UPDATE crm_impl_project_invites
        SET status = 'accepted', responded_at = $2::timestamptz
      WHERE id = $1`,
    [Number(invite.id), ts],
  );

  const updated = await client.query(
    `UPDATE crm_impl_projects
        SET marketing_leader_id = $2,
            accepted_at = $3::timestamptz,
            assigned_at = $3::timestamptz,
            status = 'DA_NHAN_LEADER',
            plan_sla_due_at = $4::timestamptz,
            current_invite_id = NULL,
            updated_at = $3::timestamptz
      WHERE id = $1
      RETURNING *`,
    [Number(proj.id), staffId, ts, planDue],
  );

  return {
    project: mapImplProjectRow(updated.rows[0] as Record<string, unknown>),
    notifies: [],
  };
}

export async function ceoAssignImplProjectLeader(
  client: PoolClient,
  leadId: number,
  staffId: number,
  ceoStaffId: number | null,
  now: Date = new Date(),
): Promise<{ project: ImplProjectRow; notifies: ImplRrNotifyTarget[] }> {
  const cal = businessCalendar('marketing');
  const ts = now.toISOString();
  const planDue = implPlanSlaDueAt(now, cal).toISOString();

  const staffCheck = await client.query(
    `SELECT id FROM crm_staff
      WHERE id = $1 AND ${CRM_STAFF_ACTIVE_SQL} LIMIT 1`,
    [staffId],
  );
  if (!staffCheck.rows[0]) throw new Error('Nhân sự không hợp lệ hoặc đã nghỉ');

  const projLock = await client.query(
    `SELECT * FROM crm_impl_projects WHERE lead_id = $1 FOR UPDATE`,
    [leadId],
  );
  const proj = projLock.rows[0] as Record<string, unknown> | undefined;
  if (!proj) throw new Error('Chưa có project Triển khai');

  await cancelPendingInvites(client, Number(proj.id), ts);

  const updated = await client.query(
    `UPDATE crm_impl_projects
        SET marketing_leader_id = $2,
            assigned_at = $3::timestamptz,
            ceo_assigned_by = $4,
            ceo_assigned_at = $3::timestamptz,
            accepted_at = NULL,
            status = 'DA_NHAN_LEADER',
            plan_sla_due_at = $5::timestamptz,
            current_invite_id = NULL,
            updated_at = $3::timestamptz
      WHERE id = $1
      RETURNING *`,
    [Number(proj.id), staffId, ts, ceoStaffId, planDue],
  );

  return {
    project: mapImplProjectRow(updated.rows[0] as Record<string, unknown>),
    notifies: [{ kind: 'leader_forced', staff_id: staffId, lead_id: leadId }],
  };
}

export type ImplProjectDetail = {
  project: ImplProjectRow & {
    marketing_leader_name: string | null;
    accepted_at: string | null;
    ceo_assigned_at: string | null;
  };
  current_invite: {
    id: number;
    staff_id: number;
    staff_name: string | null;
    invited_at: string;
    expires_at: string;
  } | null;
  invite_history: Array<{
    id: number;
    staff_id: number;
    staff_name: string | null;
    status: string;
    round_order: number;
    invited_at: string;
    expires_at: string;
    responded_at: string | null;
  }>;
  can_accept: boolean;
  can_ceo_assign: boolean;
  leader_candidates: Array<{ id: number; name: string }>;
};

export async function loadImplProjectDetail(
  client: PoolClient,
  leadId: number,
  actorStaffId: number | null,
  actorIsCeo: boolean,
  now: Date = new Date(),
): Promise<ImplProjectDetail | null> {
  const projResult = await client.query(
    `SELECT p.*, s.name AS marketing_leader_name
       FROM crm_impl_projects p
       LEFT JOIN crm_staff s ON s.id = p.marketing_leader_id
      WHERE p.lead_id = $1
      LIMIT 1`,
    [leadId],
  );
  const row = projResult.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;

  const base = mapImplProjectRow(row);
  const project = {
    ...base,
    marketing_leader_name: row.marketing_leader_name != null ? String(row.marketing_leader_name) : null,
    accepted_at: row.accepted_at != null ? String(row.accepted_at) : null,
    ceo_assigned_at: row.ceo_assigned_at != null ? String(row.ceo_assigned_at) : null,
  };

  const inviteResult = await client.query(
    `SELECT i.*, s.name AS staff_name
       FROM crm_impl_project_invites i
       LEFT JOIN crm_staff s ON s.id = i.staff_id
      WHERE i.project_id = $1
      ORDER BY i.round_order, i.id`,
    [base.id],
  );

  const invite_history = inviteResult.rows.map((r) => ({
    id: Number(r.id),
    staff_id: Number(r.staff_id),
    staff_name: r.staff_name != null ? String(r.staff_name) : null,
    status: String(r.status),
    round_order: Number(r.round_order),
    invited_at: String(r.invited_at ?? ''),
    expires_at: String(r.expires_at ?? ''),
    responded_at: r.responded_at != null ? String(r.responded_at) : null,
  }));

  const pending = invite_history.find((row) => row.status === 'pending');
  const current_invite: ImplProjectDetail['current_invite'] = pending
    ? {
        id: pending.id,
        staff_id: pending.staff_id,
        staff_name: pending.staff_name,
        invited_at: pending.invited_at,
        expires_at: pending.expires_at,
      }
    : null;

  const can_accept = resolveCanAccept(
    current_invite?.staff_id,
    current_invite ? 'pending' : null,
    current_invite?.expires_at,
    actorStaffId,
    now,
  );

  const can_ceo_assign = actorIsCeo && resolveCanCeoAssignForDetail(project.status);

  const poolResult = await client.query(
    `SELECT id, COALESCE(NULLIF(trim(name), ''), email, 'NV #' || id::text) AS name
       FROM crm_staff
      WHERE ${CRM_STAFF_ACTIVE_SQL}
        AND ${CRM_STAFF_CAN_RECEIVE_PROJECT_SQL}
      ORDER BY id`,
  );
  const leader_candidates = can_ceo_assign
    ? poolResult.rows.map((r) => ({ id: Number(r.id), name: String(r.name) }))
    : [];

  return {
    project,
    current_invite,
    invite_history,
    can_accept,
    can_ceo_assign,
    leader_candidates,
  };
}

function resolveCanCeoAssignForDetail(status: string): boolean {
  return status === 'CHO_CEO_PHAN_CONG' || status === 'CHO_TRIEN_KHAI' || status === 'DA_NHAN_LEADER';
}

export async function staffIdByEmail(client: PoolClient, email: string): Promise<number | null> {
  const value = String(email ?? '').trim();
  if (!value) return null;
  const result = await client.query(
    `SELECT id FROM crm_staff WHERE lower(trim(email)) = lower(trim($1)) LIMIT 1`,
    [value],
  );
  const id = Number(result.rows[0]?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
}

export async function staffAuthUserIdByStaffId(
  client: PoolClient,
  staffId: number,
): Promise<string | null> {
  const result = await client.query(
    `SELECT u.id::text AS user_id
       FROM crm_staff s
       JOIN staff_users u ON lower(trim(u.email)) = lower(trim(s.email))
      WHERE s.id = $1 AND u.active IS TRUE
      LIMIT 1`,
    [staffId],
  );
  return result.rows[0]?.user_id ? String(result.rows[0].user_id) : null;
}