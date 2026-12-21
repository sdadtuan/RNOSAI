import { Injectable, Logger, Optional } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { LeadsContractPgRepository } from './leads-contract-pg.repository';
import {
  expireInvite,
  findExpiredPendingInvites,
  findImplProjectsNeedingRrStart,
  inviteNextLeaderOrEscalate,
  startLeaderRoundRobin,
  type ImplRrNotifyTarget,
  staffAuthUserIdByStaffId,
} from './impl-project-rr.pg.util';

export const IMPL_PROJECT_RR_TICK_MS = 60_000;

@Injectable()
export class ImplProjectRrService {
  private readonly logger = new Logger(ImplProjectRrService.name);

  constructor(
    private readonly pgRepo: LeadsContractPgRepository,
    @Optional() private readonly notifications?: StaffNotificationsRepository,
  ) {}

  async dispatchNotifications(targets: ImplRrNotifyTarget[]): Promise<void> {
    if (!this.notifications || targets.length === 0) return;
    for (const target of targets) {
      if (target.kind === 'ceo_escalate') {
        const ceoIds = await this.pgRepo.ceoAuthUserIds();
        for (const userId of ceoIds) {
          await this.notifications
            .create({
              user_id: userId,
              kind: 'impl_project_rr',
              title: 'Project chờ CEO phân Leader',
              body: `Lead #${target.lead_id} — không còn Leader trong pool, cần CEO phân công.`,
              link_href: `/crm/leads/${target.lead_id}`,
              meta_json: { lead_id: target.lead_id },
            })
            .catch(() => undefined);
        }
        continue;
      }
      const userId = await this.pgRepo.withClient((client) =>
        staffAuthUserIdByStaffId(client, target.staff_id),
      );
      if (!userId) continue;
      const isForced = target.kind === 'leader_forced';
      await this.notifications
        .create({
          user_id: userId,
          kind: 'impl_project_rr',
          title: isForced ? 'Đã nhận phân công Project' : 'Nhận Project',
          body: isForced
            ? `Lead #${target.lead_id} — CEO đã phân bạn làm Marketing Leader (bắt buộc nhận).`
            : `Lead #${target.lead_id} — nhận Project trong 15 phút làm việc.`,
          link_href: `/crm/leads/${target.lead_id}`,
          meta_json: { lead_id: target.lead_id, staff_id: target.staff_id },
        })
        .catch(() => undefined);
    }
  }

  /** Expire pending invites and offer the next leader or escalate to CEO. */
  async processExpiredInvites(now: Date = new Date()): Promise<{
    expired: number;
    reinvited: number;
    escalated: number;
  }> {
    const stats = { expired: 0, reinvited: 0, escalated: 0 };
    const pending = await this.pgRepo.withClient((client) => findExpiredPendingInvites(client, now));
    if (pending.length === 0) return stats;

    for (const invite of pending) {
      try {
        const outcome = await this.pgRepo.withClient(async (client) => {
          await client.query('BEGIN');
          try {
            const expiredRow = await expireInvite(client, invite.id, now.toISOString());
            if (!expiredRow) {
              await client.query('ROLLBACK');
              return null;
            }
            const proj = await client.query(`SELECT lead_id, status FROM crm_impl_projects WHERE id = $1`, [
              invite.project_id,
            ]);
            const leadId = Number(proj.rows[0]?.lead_id);
            const status = String(proj.rows[0]?.status ?? '');
            if (!leadId || status === 'DA_NHAN_LEADER') {
              await client.query('COMMIT');
              return { notifies: [] as ImplRrNotifyTarget[], invited: false };
            }
            const next = await inviteNextLeaderOrEscalate(client, invite.project_id, leadId, now);
            await client.query('COMMIT');
            return next;
          } catch (err) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw err;
          }
        });
        if (!outcome) continue;
        stats.expired += 1;
        if (outcome.invited) stats.reinvited += 1;
        else stats.escalated += 1;
        await this.dispatchNotifications(outcome.notifies);
      } catch (err) {
        this.logger.warn(
          `processExpiredInvites invite=${invite.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return stats;
  }

  /** Contract-promote optional RR start may fail; worker self-heals stalled projects. */
  async healStalledRrStarts(now: Date = new Date()): Promise<{ healed: number }> {
    const candidates = await this.pgRepo.withClient((client) => findImplProjectsNeedingRrStart(client));
    if (!candidates.length) return { healed: 0 };

    let healed = 0;
    for (const row of candidates) {
      try {
        const outcome = await this.pgRepo.withClient(async (client) => {
          await client.query('BEGIN');
          try {
            const result = await startLeaderRoundRobin(client, row.id, row.lead_id, now);
            await client.query('COMMIT');
            return result;
          } catch (err) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw err;
          }
        });
        await this.dispatchNotifications(outcome.notifies);
        if (outcome.notifies.length > 0 || outcome.project.rr_started_at) healed += 1;
      } catch (err) {
        this.logger.warn(
          `healStalledRrStarts project=${row.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { healed };
  }
}