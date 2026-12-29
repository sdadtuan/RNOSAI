import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { mkdir, readFile, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  LEAD_PARTY_LOGO_MAX_BYTES,
  isLeadPartyLogoMimeAllowed,
  leadPartyLogoExt,
} from './lead-party.util';
import { assertEligibleLeadOwner, isEligibleLeadOwner } from '../ae-team/eligible-lead-owner';
import { AiScoreAsyncService } from '../ai-intelligence/ai-score-async.service';
import { CrmRuleScoreEnqueueService } from './crm-rule-score-enqueue.service';
import { LeadMeetingPrepEnqueueService } from '../lead-meeting-prep/lead-meeting-prep-enqueue.service';
import { DomainEventService } from '../events/domain-event.service';
import { CustomerTimelineService } from '../customer-timeline/customer-timeline.service';
import { MetaConversionSideEffectsService } from '../meta-tracking/meta-conversion-side-effects.service';
import { PerformanceService } from '../performance/performance.service';
import { PgLeadsWriteRepository } from './pg-leads-write.repository';
import { CreateLeadV1Body, LeadV1, PatchLeadV1Body } from './leads.types';
import { LeadCreateEnrichmentService } from './ingest/lead-create-enrichment.service';
import { B2bFirstAssignService } from '../b2b-projects/b2b-first-assign.service';
import { B2bManualReassignService } from '../b2b-projects/b2b-manual-reassign.service';
import { B2bRoutingAbService } from '../b2b-projects/b2b-routing-ab.service';
import { B2bAdsCapiService } from '../b2b-projects/b2b-ads-capi.service';
import {
  LeadStatusGatePatchOptions,
  LeadStatusGateService,
} from './lead-status-gate.service';
import { LeadStatusGateError } from './lead-status-gate.util';
import { LeadsRepository } from './leads.repository';
import { CrmLeadsPgRepository } from '../crm-leads-legacy/crm-leads-pg.repository';
import { catalogTs } from '../catalog/catalog-slug.util';
import { LeadSlaSettingsService } from '../lead-sla-settings/lead-sla-settings.service';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { caseStaffNotify } from '../leads-funnel/case-staff-notify.util';
import { TeamSlaService } from '../team-sla/team-sla.service';
import {
  isSalesStaff,
  isStep1Status,
  listSalesOrder,
  loadPausedSales,
  pickFirstSale,
  startClaimRound,
  type ClaimRoundMode,
} from '../lead-fr-sla/lead-claim-round.util';
import { leadReturnNote } from './ingest/lead-return-note';
import { AutomationEventBus } from '../automation-engine/automation-event-bus';

@Injectable()
export class LeadsWriteService {
  constructor(
    private readonly writeRepo: PgLeadsWriteRepository,
    private readonly enrichment: LeadCreateEnrichmentService,
    private readonly events: DomainEventService,
    private readonly timeline: CustomerTimelineService,
    private readonly conversionFx: MetaConversionSideEffectsService,
    private readonly performance: PerformanceService,
    private readonly scoreAsync: AiScoreAsyncService,
    private readonly meetingPrepEnqueue: LeadMeetingPrepEnqueueService,
    private readonly statusGate: LeadStatusGateService,
    private readonly b2bFirstAssign: B2bFirstAssignService,
    private readonly b2bManualReassign: B2bManualReassignService,
    private readonly b2bRoutingAb: B2bRoutingAbService,
    private readonly b2bAdsCapi: B2bAdsCapiService,
    private readonly leadsRepo: LeadsRepository,
    private readonly assignmentLog: CrmLeadsPgRepository,
    private readonly leadSlaSettings: LeadSlaSettingsService,
    @Optional() private readonly notifications?: StaffNotificationsRepository,
    @Optional() private readonly teamSla?: TeamSlaService,
    @Optional() private readonly automationBus?: AutomationEventBus,
    @Optional() private readonly ruleScoreEnqueue?: CrmRuleScoreEnqueueService,
  ) {}


  private readonly notifyLogger = new Logger(LeadsWriteService.name);

  /** Best-effort UTM column write. Never fails lead create. Duplicate leads keep the original UTM. */
  private async writeLeadUtmBestEffort(
    leadId: number,
    body: CreateLeadV1Body,
    isDuplicate: boolean,
  ): Promise<void> {
    if (isDuplicate) return;
    try {
      const { extractLeadUtm, utmCaptureEnabled } = await import('../webhooks/utm-capture.util');
      if (!utmCaptureEnabled()) return;
      const campaignId = String(body.campaign_id ?? '').trim();
      const extracted = extractLeadUtm({
        ...(body as unknown as Record<string, unknown>),
        meta: body.meta ?? {},
        campaign_id: /^\d+$/.test(campaignId) ? campaignId : undefined,
      });
      await this.writeRepo.writeLeadUtmColumns(leadId, extracted);
    } catch (err) {
      const code = err instanceof Error ? err.name : 'utm_write_failed';
      this.notifyLogger.warn(`lead_utm_write_failed lead_id=${leadId} error=${code}`);
    }
  }

  /** Stage-1 claim round: new lead (auto) or hand-assign (manual) to a Sale. Never blocks the write. */
  async isEligibleSalesLeadOwner(staffId: number | null | undefined): Promise<boolean> {
    const id = Number(staffId);
    if (!Number.isFinite(id) || id <= 0) return false;
    const query = (sql: string, params: unknown[] = []) => this.writeRepo.query(sql, params);
    const [saleOk, eligibleOk] = await Promise.all([
      isSalesStaff(query, id).catch(() => false),
      isEligibleLeadOwner(query, id).catch(() => false),
    ]);
    return saleOk && eligibleOk;
  }

  private async startSalesClaimRound(input: {
    leadId: number;
    ownerId: number;
    fromOwnerId: number | null;
    mode: ClaimRoundMode;
    reason: string;
    actor?: string;
  }): Promise<void> {
    try {
      const query = (sql: string, params: unknown[] = []) => this.writeRepo.query(sql, params);
      if (!(await isSalesStaff(query, input.ownerId))) return;
      const claimMinutes = (await this.teamSla?.saleClaimMinutes().catch(() => 15)) ?? 15;
      await startClaimRound(query, {
        leadId: input.leadId,
        ownerId: input.ownerId,
        fromOwnerId: input.fromOwnerId,
        mode: input.mode,
        reason: input.reason.slice(0, 120),
        claimMinutes,
        notes: input.actor ? `by=${input.actor}` : '',
      });
    } catch (err) {
      this.notifyLogger.warn(
        `claim round start failed lead=${input.leadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async notifyLeadAssigned(staffId: number | null | undefined, leadId: number): Promise<void> {
    const id = Number(staffId);
    if (!this.notifications) {
      this.notifyLogger.error(
        `lead_assigned notify skipped: StaffNotificationsRepository not injected (lead=${leadId}, staff=${staffId})`,
      );
      return;
    }
    if (!Number.isFinite(id) || id <= 0) {
      this.notifyLogger.warn(
        `lead_assigned notify skipped: invalid staff id ${String(staffId)} (lead=${leadId})`,
      );
      return;
    }
    try {
      await this.notifications.notifyStaff(id, caseStaffNotify({ kind: 'lead_assigned', leadId, claimMinutes: (await this.teamSla?.saleClaimMinutes()) ?? 15 }));
    } catch (err) {
      this.notifyLogger.error(
        `lead_assigned notify failed lead=${leadId} staff=${id}: ${err instanceof Error ? err.stack || err.message : err}`,
      );
    }
  }

  async createLead(body: CreateLeadV1Body): Promise<LeadV1> {
    if (!body.full_name?.trim()) {
      throw new BadRequestException({ error: 'full_name is required' });
    }
    try {
      const enriched = await this.enrichment.enrich(body);
      const lead = await this.writeRepo.createLead(enriched);
      await this.writeLeadUtmBestEffort(lead.id, enriched, Boolean(enriched.is_duplicate));
      if (
        enriched.b2b_first_assign &&
        lead.owner_id != null &&
        !enriched.is_duplicate
      ) {
        await this.b2bFirstAssign.recordFirstAssignHop({
          leadId: lead.id,
          projectId: enriched.b2b_first_assign.projectId,
          toOwnerId: Number(lead.owner_id),
          assign: {
            ownerId: Number(lead.owner_id),
            strategy: enriched.b2b_first_assign.strategy as 'ai_analytics' | 'hybrid' | 'hybrid_timeout',
            reason: enriched.b2b_first_assign.reason,
            confidence: enriched.b2b_first_assign.confidence,
          },
        });
      }
      if (enriched.b2b_project_id && !enriched.is_duplicate) {
        const scoreRaw = enriched.meta?.lead_score;
        const score =
          typeof scoreRaw === 'number'
            ? scoreRaw
            : typeof scoreRaw === 'string' && scoreRaw.trim()
              ? Number(scoreRaw)
              : null;
        await this.b2bFirstAssign.notifyLeadArrival({
          leadId: lead.id,
          projectId: enriched.b2b_project_id,
          ownerId: lead.owner_id != null ? Number(lead.owner_id) : null,
          score: Number.isFinite(score) ? score : null,
        });
      }
      const correlationId = await this.events.emit(
        'LeadCreated',
        'lead',
        String(lead.id),
        {
          lead_id: lead.id,
          channel: body.channel?.trim() || lead.channel || 'staging',
          client_id: body.client_id ?? lead.client_id ?? null,
          external_lead_id: body.external_lead_id ?? lead.external_lead_id ?? null,
          is_duplicate: Boolean(enriched.is_duplicate),
          owner_id: lead.owner_id,
          canonical_event: 'tenant.lead.created',
        },
      );
      this.automationBus?.publish({
        name: 'lead.created',
        entityType: 'lead',
        entityId: String(lead.id),
        clientId: lead.client_id ?? null,
        payload: { lead_id: lead.id, status: lead.status, dedupe: String(lead.id) },
      });
      await this.timeline.recordLeadCreatedFromV1(lead);
      const duplicateOf = Number(enriched.meta?.duplicate_of_id);
      if (enriched.is_duplicate && Number.isFinite(duplicateOf) && duplicateOf > 0) {
        const note = leadReturnNote(lead.id);
        await this.writeRepo.insertSystemNote(duplicateOf, note, 'lead_return').catch((err) => {
          this.notifyLogger.warn(
            `lead return note failed original=${duplicateOf} returned=${lead.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        await this.timeline
          .recordLeadReturn({ leadId: duplicateOf, returnedLeadId: lead.id })
          .catch((err) => {
            this.notifyLogger.warn(
              `lead return timeline failed original=${duplicateOf} returned=${lead.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      }
      if (lead.owner_id != null && !enriched.is_duplicate) {
        const reason =
          String(enriched.meta?.assign_reason ?? '').trim() ||
          String(enriched.meta?.assign_strategy ?? '').trim() ||
          'auto_assign';
        await this.assignmentLog.logAssignment(
          lead.id,
          null,
          Number(lead.owner_id),
          reason.slice(0, 500),
          'auto_assign',
          catalogTs(),
        );
        await this.events.emit('LeadAssigned', 'lead', String(lead.id), {
          lead_id: lead.id,
          owner_id: lead.owner_id,
          assigned_by: 'auto_assign',
        });
        await this.leadSlaSettings.applyFr1OnNewAssign(lead.id).catch(() => undefined);
        await this.startSalesClaimRound({
          leadId: lead.id,
          ownerId: Number(lead.owner_id),
          fromOwnerId: null,
          mode: 'auto',
          reason: String(enriched.meta?.assign_reason ?? 'initial_assign') || 'initial_assign',
        });
        // Always notify the owner. B2B fanout may also alert project staff; a missing
        // project-staff membership (or a transient enriched.b2b_project_id) must not
        // swallow the owner's «Lead mới được giao» bell.
        await this.notifyLeadAssigned(lead.owner_id, lead.id);
      }
      await this.scoreAsync.enqueueAfterLeadCreated({
        leadId: lead.id,
        clientId: body.client_id ?? lead.client_id ?? null,
        correlationId,
      });
      await this.ruleScoreEnqueue?.enqueueAfterLeadCreated({
        leadId: lead.id,
        clientId: body.client_id ?? lead.client_id ?? null,
        correlationId,
      });
      if (!enriched.is_duplicate) {
        await this.meetingPrepEnqueue.enqueueAfterLeadCreated({
          leadId: lead.id,
          clientId: body.client_id ?? lead.client_id ?? null,
          correlationId,
        });
      }
      return lead;
    } catch (err) {
      this.rethrowPg(err);
    }
  }

  /**
   * Staff decision on a duplicate: fold it into the original (leaves active work)
   * or clear the flag so it is assigned and clocked like any other lead.
   */
  async resolveDuplicate(
    leadId: number,
    action: 'merge' | 'not_duplicate',
    actor = 'system',
  ): Promise<LeadV1> {
    const existing = await this.leadsRepo.getLeadById(leadId);
    if (!existing) throw new NotFoundException({ error: 'Not found' });
    if (!existing.is_duplicate) {
      throw new BadRequestException({ error: 'not_duplicate', message: 'Lead này không bị đánh dấu trùng.' });
    }
    const intoId = Number(existing.duplicate_of_id);
    if (action === 'merge') {
      if (!Number.isFinite(intoId) || intoId <= 0) {
        throw new BadRequestException({ error: 'duplicate_target_missing', message: 'Không xác định được lead gốc.' });
      }
      const original = await this.leadsRepo.getLeadById(intoId);
      if (!original) {
        throw new BadRequestException({ error: 'duplicate_target_missing', message: 'Không tìm thấy lead gốc.' });
      }
      await this.writeRepo.markDuplicateMerged(leadId, intoId, actor);
      const who = actor && actor !== 'system' ? ` bởi ${actor}` : '';
      await this.writeRepo
        .insertSystemNote(intoId, `Lead #${leadId} được gộp vào lead này${who}.`, 'lead_merged')
        .catch(() => undefined);
      await this.writeRepo
        .insertSystemNote(leadId, `Gộp vào Lead #${intoId}${who}.`, 'lead_merged')
        .catch(() => undefined);
      await this.timeline
        .recordLeadReturn({ leadId: intoId, returnedLeadId: leadId })
        .catch(() => undefined);
      const lead = await this.leadsRepo.getLeadById(leadId);
      if (!lead) throw new NotFoundException({ error: 'Not found' });
      return lead;
    }

    await this.writeRepo.clearDuplicateFlag(leadId, actor);
    await this.writeRepo
      .insertSystemNote(leadId, 'Đánh dấu không trùng — xử lý như lead mới.', 'duplicate_cleared')
      .catch(() => undefined);
    if (Number.isFinite(intoId) && intoId > 0) {
      await this.writeRepo
        .insertSystemNote(intoId, `Lead #${leadId} được xác nhận không trùng.`, 'duplicate_cleared')
        .catch(() => undefined);
    }
    let lead = await this.leadsRepo.getLeadById(leadId);
    if (!lead) throw new NotFoundException({ error: 'Not found' });
    const query = (sql: string, params: unknown[] = []) => this.writeRepo.query(sql, params);
    const ownerEligible =
      lead.owner_id != null
        ? await isEligibleLeadOwner(query, Number(lead.owner_id)).catch(() => false)
        : false;
    if (lead.owner_id == null || !ownerEligible) {
      const pool = await listSalesOrder(query, null).catch(() => ({ order: [] as number[], source: 'global' as const }));
      const paused = await loadPausedSales(query).catch(() => new Set<number>());
      const picked = pickFirstSale(pool.order, null, paused);
      if (picked != null) {
        lead = await this.patchLead(
          leadId,
          { owner_id: picked, assigned_by: actor || 'system', assign_reason: 'duplicate_cleared' },
          actor,
        );
        return lead;
      }
      if (lead.owner_id != null) {
        const cleared = await this.writeRepo.patchLead(leadId, { owner_id: null });
        if (cleared?.lead) lead = cleared.lead;
      }
    }
    if (lead.owner_id != null && isStep1Status(lead.status)) {
      await this.leadSlaSettings.applyFr1OnNewAssign(leadId).catch(() => undefined);
      await this.startSalesClaimRound({
        leadId,
        ownerId: Number(lead.owner_id),
        fromOwnerId: null,
        mode: 'auto',
        reason: 'duplicate_cleared',
        actor,
      });
      await this.notifyLeadAssigned(lead.owner_id, leadId);
    }
    return lead;
  }

  async logKanbanCall(
    leadId: number,
    input: { phase: 'start' | 'result'; result?: string; note: string; actor: string },
  ): Promise<void> {
    await this.writeRepo.markKanbanCall(leadId, input);
    if (input.phase === 'start') {
      await this.timeline.recordPhoneView({ leadId, actorId: input.actor });
    }
  }

  loadKanbanHoldContext(leadId: number) {
    return this.writeRepo.loadKanbanHoldContext(leadId);
  }

  saveKanbanHold(
    leadId: number,
    input: {
      holdUntil: string | null;
      holdReason: string;
      callbackAt: string | null;
      incrementAttempts: boolean;
    },
  ) {
    return this.writeRepo.saveKanbanHold(leadId, input);
  }

  async patchLead(
    leadId: number,
    body: PatchLeadV1Body,
    actor?: string,
    gateOpts: LeadStatusGatePatchOptions = {},
  ): Promise<LeadV1> {
    if (
      body.owner_id === undefined &&
      body.status === undefined &&
      body.score === undefined &&
      body.expected_value === undefined &&
      body.margin_pct === undefined &&
      body.company_name === undefined &&
      body.company_address === undefined &&
      body.industry_slug === undefined &&
      body.industry === undefined &&
      body.phone === undefined &&
      body.email === undefined &&
      body.logo_asset_id === undefined &&
      body.next_call_at === undefined
    ) {
      throw new BadRequestException({ error: 'At least one patch field required' });
    }
    try {
      await this.statusGate.assertPatchAllowed(leadId, body, gateOpts);
      const existing = await this.leadsRepo.getLeadById(leadId);
      if (!existing) {
        throw new HttpException({ error: 'Not found' }, HttpStatus.NOT_FOUND);
      }

      const ownerChanging =
        body.owner_id !== undefined &&
        body.owner_id != null &&
        Number(body.owner_id) !== Number(existing.owner_id ?? 0);
      if (ownerChanging) {
        try {
          await assertEligibleLeadOwner(
            (sql, params) => this.writeRepo.query(sql, params),
            Number(body.owner_id),
          );
        } catch (err) {
          throw new BadRequestException({
            error: 'owner_not_accepting',
            message:
              err instanceof Error
                ? err.message
                : 'Nhân viên này chưa bật nhận lead hoặc đang tạm dừng.',
          });
        }
      }
      const b2bManual =
        ownerChanging && this.b2bManualReassign.requiresSplitChoice(existing);

      if (b2bManual) {
        if (!body.split) {
          throw new BadRequestException({ error: 'split_required' });
        }
        await this.b2bManualReassign.applyManualOwnerChange({
          leadId,
          projectId: String(existing.b2b_project_id),
          fromOwnerId: existing.owner_id != null ? Number(existing.owner_id) : null,
          toOwnerId: Number(body.owner_id),
          split: body.split,
          reason:
            body.assign_reason?.trim() ||
            body.assigned_by?.trim() ||
            actor ||
            'manual_reassign',
        });
      }

      const patchBody = b2bManual
        ? {
            ...body,
            owner_id: undefined,
            split: undefined,
          }
        : body;
      const hasPatchFields =
        patchBody.owner_id !== undefined ||
        patchBody.status !== undefined ||
        patchBody.score !== undefined ||
        patchBody.expected_value !== undefined ||
        patchBody.margin_pct !== undefined ||
        patchBody.company_name !== undefined ||
        patchBody.company_address !== undefined ||
        patchBody.industry_slug !== undefined ||
        patchBody.industry !== undefined ||
        patchBody.phone !== undefined ||
        patchBody.email !== undefined ||
        patchBody.logo_asset_id !== undefined ||
        patchBody.lost_reason !== undefined ||
        patchBody.lost_reason_note !== undefined ||
        patchBody.next_call_at !== undefined ||
        patchBody.quote_url !== undefined ||
        patchBody.contact_note !== undefined;

      let result;
      if (hasPatchFields) {
        const contactNote = String(body.contact_note ?? '').trim();
        if (contactNote.length >= 3) {
          await this.writeRepo.insertContactActivity(leadId, contactNote, actor ?? '');
        }
        result = await this.writeRepo.patchLead(leadId, patchBody);
      } else if (b2bManual) {
        result = {
          lead: (await this.leadsRepo.getLeadById(leadId))!,
          assigned: true,
          scored: false,
          status_changed: false,
          previous_status: existing.status?.trim() || null,
        };
      } else {
        throw new BadRequestException({ error: 'At least one patch field required' });
      }

      if (!result) {
        throw new HttpException({ error: 'Not found' }, HttpStatus.NOT_FOUND);
      }
      if ((result.assigned || b2bManual || Boolean(body.assign_reason?.trim())) && body.owner_id != null) {
        const assignActor = body.assigned_by?.trim() || actor || 'system';
        const assignReason =
          body.assign_reason?.trim() ||
          body.audit_note?.trim() ||
          (b2bManual ? 'manual_reassign' : 'Cập nhật owner') ||
          assignActor;
        if (result.assigned || b2bManual) {
          await this.assignmentLog.logAssignment(
            leadId,
            existing.owner_id != null ? Number(existing.owner_id) : null,
            Number(body.owner_id),
            String(assignReason).slice(0, 500),
            String(assignActor).slice(0, 120),
            catalogTs(),
          );
          await this.events.emit('LeadAssigned', 'lead', String(leadId), {
            lead_id: leadId,
            owner_id: body.owner_id,
            assigned_by: body.assigned_by?.trim() || actor || null,
          });
        }
        await this.leadSlaSettings.applyFr1OnNewAssign(leadId).catch(() => undefined);
        if ((result.assigned || b2bManual) && isStep1Status(existing.status)) {
          // Hand-assign (AM / Super-Admin): fresh 15' claim; a miss returns to CHỜ AM PHÂN LEAD.
          await this.startSalesClaimRound({
            leadId,
            ownerId: Number(body.owner_id),
            fromOwnerId: existing.owner_id != null ? Number(existing.owner_id) : null,
            mode: 'manual',
            reason: String(body.assign_reason?.trim() || 'manual_assign'),
            actor: body.assigned_by?.trim() || actor || undefined,
          });
        }
        if (result.assigned || b2bManual) {
          await this.notifyLeadAssigned(body.owner_id, leadId);
        }
      }
      if (result.status_changed && body.status !== undefined) {
        await this.conversionFx.enqueueConversionEval({
          leadId,
          clientId: result.lead.client_id,
          oldStatus: result.previous_status ?? null,
          newStatus: body.status,
        });
        await this.performance.refreshZaloHubCpaOnLeadStatusChange({
          channel: result.lead.channel,
          clientId: result.lead.client_id,
          oldStatus: result.previous_status ?? null,
          newStatus: body.status,
          receivedAt: result.lead.received_at,
          createdAt: result.lead.created_at,
        });
        this.automationBus?.publish({
          name: 'lead.status_changed',
          entityType: 'lead',
          entityId: String(leadId),
          clientId: result.lead.client_id ?? null,
          payload: {
            lead_id: leadId,
            from: result.previous_status ?? null,
            to: body.status,
            dedupe: `${result.previous_status ?? ''}->${body.status}`,
          },
        });
        await this.timeline.recordStatusChange({
          leadId,
          from: result.previous_status,
          to: body.status,
          actorId: actor ?? null,
          note: statusChangeNote(body),
          clientId: result.lead.client_id,
        });
        await this.b2bRoutingAb.recordStatusOutcome({
          leadId,
          status: body.status,
        });
        void this.b2bAdsCapi.recordStatusOutcome({
          leadId,
          status: body.status,
        });
      }
      return result.lead;
    } catch (err) {
      if (err instanceof LeadStatusGateError) {
        throw new BadRequestException({ error: err.code, message: err.message });
      }
      if (err instanceof HttpException) {
        throw err;
      }
      this.rethrowPg(err);
    }
  }

  async bulkAssignLeads(
    body: { lead_ids: number[]; owner_id: number; reason?: string },
    actor?: string,
  ): Promise<{ assigned: number; skipped: number; lead_ids: number[] }> {
    const ownerId = Number(body.owner_id);
    if (!Number.isFinite(ownerId) || ownerId <= 0) {
      throw new BadRequestException({ error: 'invalid_owner_id' });
    }
    const ids = [...new Set((body.lead_ids ?? []).map((id) => Number(id)).filter((id) => id > 0))];
    if (!ids.length) {
      throw new BadRequestException({ error: 'lead_ids_required' });
    }
    if (ids.length > 200) {
      throw new BadRequestException({ error: 'too_many_leads', message: 'Max 200 leads per bulk assign' });
    }

    const assignedIds: number[] = [];
    let skipped = 0;
    const reason = body.reason?.trim() || 'Bulk assign';

    for (const leadId of ids) {
      try {
        await this.patchLead(
          leadId,
          { owner_id: ownerId, assigned_by: actor ?? 'bulk', assign_reason: reason },
          actor,
        );
        assignedIds.push(leadId);
      } catch {
        skipped += 1;
      }
    }

    return { assigned: assignedIds.length, skipped, lead_ids: assignedIds };
  }

  async uploadPartyLogo(
    leadId: number,
    file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ): Promise<LeadV1> {
    const existing = await this.leadsRepo.getLeadById(leadId);
    if (!existing) throw new NotFoundException({ error: 'Not found' });
    if (!file?.buffer?.length) {
      throw new BadRequestException({ error: 'logo_required', message: 'Chọn file logo PNG/JPEG/WebP.' });
    }
    const mime = String(file.mimetype ?? '');
    if (!isLeadPartyLogoMimeAllowed(mime)) {
      throw new BadRequestException({
        error: 'logo_mime',
        message: 'Logo chỉ nhận PNG, JPEG hoặc WebP.',
      });
    }
    if ((file.size ?? file.buffer.length) > LEAD_PARTY_LOGO_MAX_BYTES) {
      throw new BadRequestException({ error: 'logo_too_large', message: 'Logo tối đa 2 MB.' });
    }
    const ext = leadPartyLogoExt(mime);
    if (!ext) {
      throw new BadRequestException({ error: 'logo_mime', message: 'Logo chỉ nhận PNG, JPEG hoặc WebP.' });
    }
    const assetId = `${randomUUID()}.${ext}`;
    const dir = this.logoDir();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, assetId), file.buffer);
    if (existing.logo_asset_id) {
      await unlink(join(dir, existing.logo_asset_id)).catch(() => undefined);
    }
    const result = await this.writeRepo.patchLead(leadId, { logo_asset_id: assetId });
    if (!result) throw new NotFoundException({ error: 'Not found' });
    return result.lead;
  }

  async deletePartyLogo(leadId: number): Promise<LeadV1> {
    const existing = await this.leadsRepo.getLeadById(leadId);
    if (!existing) throw new NotFoundException({ error: 'Not found' });
    if (existing.logo_asset_id) {
      await unlink(join(this.logoDir(), existing.logo_asset_id)).catch(() => undefined);
    }
    const result = await this.writeRepo.patchLead(leadId, { logo_asset_id: null });
    if (!result) throw new NotFoundException({ error: 'Not found' });
    return result.lead;
  }

  async readPartyLogo(leadId: number): Promise<{ buffer: Buffer; mime: string; etag: string }> {
    const existing = await this.leadsRepo.getLeadById(leadId);
    const assetId = String(existing?.logo_asset_id ?? '').trim();
    if (!existing || !assetId) throw new NotFoundException({ error: 'logo_not_found' });
    const buffer = await readFile(join(this.logoDir(), assetId)).catch(() => null);
    if (!buffer) throw new NotFoundException({ error: 'logo_not_found' });
    const mime =
      assetId.endsWith('.png') ? 'image/png' : assetId.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    const etag = createHash('sha1').update(buffer).digest('hex');
    return { buffer, mime, etag };
  }

  private logoDir(): string {
    return process.env.PTT_LEAD_PARTY_LOGO_DIR?.trim() || join(tmpdir(), 'ptt-lead-party-logos');
  }

  private rethrowPg(err: unknown): never {
    const message = err instanceof Error ? err.message : String(err);
    if (/connect|ECONNREFUSED|timeout/i.test(message)) {
      throw new ServiceUnavailableException({ error: 'PostgreSQL unavailable', upstream: 'pg' });
    }
    throw err;
  }
}

function statusChangeNote(body: PatchLeadV1Body): string {
  const parts = [
    String(body.audit_note ?? '').trim(),
    body.lost_reason ? `Lý do: ${String(body.lost_reason).trim()}` : '',
    String(body.lost_reason_note ?? '').trim(),
    body.next_call_at ? `Hẹn gọi lại: ${String(body.next_call_at).trim()}` : '',
    body.quote_url ? `Báo giá: ${String(body.quote_url).trim()}` : '',
    body.contact_note ? `Liên hệ: ${String(body.contact_note).trim()}` : '',
  ].filter((part) => part.length > 0);
  return parts.join(' — ').slice(0, 2000);
}
