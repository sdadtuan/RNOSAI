import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createReadStream } from 'fs';
import type { Response } from 'express';
import { addBusinessHours } from '../leads-funnel/business-hours.util';
import { MarketingPlansPgRepository } from './marketing-plans-pg.repository';
import { MarketingPlanWorkspacePg, patchSection } from './marketing-plan-workspace.pg';
import {
  contentDispositionAttachment,
  deleteMpSectionFile,
  marketingPlanDataRoot,
  MP_FILE_MAX_PER_SECTION,
  MpSectionFileError,
  resolveMpSectionFile,
  writeMpSectionFile,
} from './marketing-plan-section-file.util';
import { ensureWorkPlanItemUids, normalizeWorkPlanItems } from './marketing-plan-impl-tasks.util';
import { loadStaffWorkload } from '../marketing-execution/mx-staff-workload.pg';
import {
  evaluateImplGate,
  MP_CEO_SLA_BUSINESS_HOURS,
  MP_SECTION_KEYS,
  MP_SECTION_LINKS,
  MP_SECTION_META,
  MP_WORKFLOW_LABELS,
  normalizeWorkflowStatus,
  parseSectionsJson,
  seedSectionsFromPlan,
  sectionsDoneCount,
  sectionsLocked,
  type MpSectionKey,
  type MpSectionState,
  type MpWorkflowStatus,
  validateSectionsForSubmit,
} from './marketing-plan-sections.util';
import { seedAndEnrichSectionsFromPlan } from './marketing-plan-lead-prefill.pg';
import {
  CRM_MARKETING_PLAN_PRIORITY_LABELS,
  CRM_MARKETING_PLAN_STATUS_LABELS,
  MarketingPlanRow,
  normalizeMarketingPlanPriority,
  normalizeMarketingPlanStatus,
} from './marketing-plans.types';

function text(value: unknown, fallback = ''): string {
  if (value == null) return fallback;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function jsonText(value: unknown, fallback: '[]' | '{}'): string {
  if (value == null || value === '') return fallback;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

@Injectable()
export class MarketingPlanWorkspaceService {
  constructor(
    private readonly plans: MarketingPlansPgRepository,
    private readonly workspace: MarketingPlanWorkspacePg,
  ) {}

  decorateListRow(row: Record<string, unknown>): MarketingPlanRow & Record<string, unknown> {
    const status = normalizeMarketingPlanStatus(text(row.status));
    const priority = normalizeMarketingPlanPriority(text(row.priority));
    const workflow = normalizeWorkflowStatus(text(row.mp_workflow_status));
    const sections = parseSectionsJson(row.mp_sections_json);
    const done = sectionsDoneCount(sections);
    const planKind = text(row.plan_kind || 'standalone') || 'standalone';
    return {
      id: Number(row.id),
      code: text(row.code),
      name: text(row.name),
      status,
      status_label: CRM_MARKETING_PLAN_STATUS_LABELS[status] ?? status,
      priority,
      priority_label: CRM_MARKETING_PLAN_PRIORITY_LABELS[priority] ?? priority,
      fiscal_year: Number(row.fiscal_year ?? 0),
      period_label: text(row.period_label),
      north_star: text(row.north_star),
      objectives: text(row.objectives),
      pillars_json: jsonText(row.pillars_json, '[]'),
      audiences: text(row.audiences),
      channels_focus_json: jsonText(row.channels_focus_json, '[]'),
      budget_planned_vnd: Number(row.budget_planned_vnd ?? 0),
      budget_actual_vnd: Number(row.budget_actual_vnd ?? 0),
      success_metrics_json: jsonText(row.success_metrics_json, '[]'),
      risks_notes: text(row.risks_notes),
      owner_staff_id: row.owner_staff_id != null ? Number(row.owner_staff_id) : null,
      owner_name: text(row.owner_name),
      start_date: text(row.start_date),
      end_date: text(row.end_date),
      notes: text(row.notes),
      strategy_framework_json: jsonText(row.strategy_framework_json, '{}'),
      target_market_prof_json: jsonText(row.target_market_prof_json, '{}'),
      target_market_steps4_json: jsonText(row.target_market_steps4_json, '{}'),
      khtn_market_research_json: jsonText(row.khtn_market_research_json, '{}'),
      created_at: text(row.created_at),
      updated_at: text(row.updated_at),
      linked_campaign_count: row.linked_campaign_count != null ? Number(row.linked_campaign_count) : undefined,
      milestone_total: row.milestone_total != null ? Number(row.milestone_total) : undefined,
      milestone_done: row.milestone_done != null ? Number(row.milestone_done) : undefined,
      plan_kind: planKind,
      lead_id: row.lead_id != null ? Number(row.lead_id) : null,
      lead_name: text(row.lead_name),
      am_name: text(row.am_name),
      mp_workflow_status: workflow,
      mp_workflow_label: MP_WORKFLOW_LABELS[workflow] ?? workflow,
      mp_gate_required: Boolean(row.mp_gate_required),
      sections_done: done,
      sections_total: MP_SECTION_KEYS.length,
      mp_sla_due_at: row.mp_sla_due_at ? text(row.mp_sla_due_at) : null,
    };
  }

  async list(opts: { fiscalYear?: number; status?: string; q?: string; kind?: string }) {
    const rows = await this.workspace.listExtended(opts);
    return { plans: rows.map((row) => this.decorateListRow(row)) };
  }

  async detailWithWorkspace(id: number) {
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const base = this.decorateListRow(row);
    const milestones = await this.plans.listMilestones(id);
    const campaigns = await this.plans.listCampaigns(id);
    const official = text(row.plan_kind) === 'official' || (base.lead_id != null && text(row.plan_kind) !== 'standalone');
    if (!official) {
      return { ...base, milestones, campaigns, workspace: null };
    }
    const workflow = normalizeWorkflowStatus(text(row.mp_workflow_status));
    const before = JSON.stringify(parseSectionsJson(row.mp_sections_json));
    const leadId = base.lead_id != null && Number(base.lead_id) > 0 ? Number(base.lead_id) : 0;
    let sections =
      leadId > 0
        ? await seedAndEnrichSectionsFromPlan(this.workspace.db, row)
        : seedSectionsFromPlan(row);
    if (!sectionsLocked(workflow) && JSON.stringify(sections) !== before) {
      await this.workspace.saveSections(id, sections, workflow === 'draft' && sectionsDoneCount(sections) > 0 ? workflow : workflow);
    }
    const reviews = await this.workspace.listReviews(id);
    const missing = validateSectionsForSubmit(sections);
    return {
      ...base,
      milestones,
      campaigns,
      workspace: {
        sections,
        section_meta: MP_SECTION_META,
        section_links: MP_SECTION_LINKS,
        workflow_status: workflow,
        workflow_label: MP_WORKFLOW_LABELS[workflow] ?? workflow,
        version: Number(row.mp_version ?? 0),
        submitted_at: row.mp_submitted_at ? text(row.mp_submitted_at) : null,
        sla_due_at: row.mp_sla_due_at ? text(row.mp_sla_due_at) : null,
        approved_at: row.mp_approved_at ? text(row.mp_approved_at) : null,
        approved_by: text(row.mp_approved_by),
        returned_at: row.mp_returned_at ? text(row.mp_returned_at) : null,
        return_notes: text(row.mp_return_notes),
        locked: sectionsLocked(workflow),
        can_submit: !sectionsLocked(workflow) && missing.length === 0,
        missing,
        reviews,
        inherited: {
          lead_id: base.lead_id,
          lead_name: text(row.lead_name),
          am_name: text(row.am_name),
          contract_title: text(row.contract_title),
          contract_id: row.contract_id != null ? Number(row.contract_id) : null,
          service_slug: text(row.service_slug),
          north_star: text(row.north_star),
          objectives: text(row.objectives),
        },
        staff: await this.workspace.listActiveStaff(),
        files: await this.filesBySection(id),
        impl_seed: row.mp_impl_seed_json ?? null,
      },
    };
  }

  private async filesBySection(planId: number): Promise<Record<string, Awaited<ReturnType<MarketingPlanWorkspacePg['listSectionFiles']>>>> {
    const rows = await this.workspace.listSectionFiles(planId);
    const out: Record<string, typeof rows> = {};
    for (const file of rows) {
      if (!out[file.section_key]) out[file.section_key] = [];
      out[file.section_key].push(file);
    }
    return out;
  }

  async patchSection(id: number, key: string, body: Partial<MpSectionState>) {
    if (!(MP_SECTION_KEYS as readonly string[]).includes(key)) {
      throw new BadRequestException({ error: 'Mục không hợp lệ' });
    }
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const workflow = normalizeWorkflowStatus(text(row.mp_workflow_status));
    if (sectionsLocked(workflow)) {
      throw new ForbiddenException({ error: 'Marketing Plan đang chờ CEO duyệt hoặc đã duyệt, không thể sửa.' });
    }
    const current = seedSectionsFromPlan(row);
    const next = patchSection(current, key as MpSectionKey, body);
    if (key === 'work_plan') {
      next.work_plan.content = {
        ...next.work_plan.content,
        items: ensureWorkPlanItemUids(next.work_plan.content.items),
      };
    }
    await this.workspace.saveSections(id, next, workflow);
    return this.detailWithWorkspace(id);
  }

  async submitToCeo(id: number, actor: string, notes?: string) {
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const workflow = normalizeWorkflowStatus(text(row.mp_workflow_status));
    if (workflow === 'pending_ceo') {
      throw new BadRequestException({ error: 'Marketing Plan đã được gửi CEO.' });
    }
    if (workflow === 'approved') {
      throw new BadRequestException({ error: 'Marketing Plan đã được duyệt.' });
    }
    const sections = seedSectionsFromPlan(row);
    if (notes && notes.trim()) {
      sections.review.content.submission_notes = notes.trim().slice(0, 8000);
      sections.review.status = 'done';
    }
    const missing = validateSectionsForSubmit(sections);
    if (missing.length) {
      throw new BadRequestException({
        error: 'Chưa đủ điều kiện gửi CEO duyệt',
        missing,
      });
    }
    const version = Number(row.mp_version ?? 0) + 1;
    const slaDue = addBusinessHours(new Date(), MP_CEO_SLA_BUSINESS_HOURS).toISOString();
    const submittedAt = new Date().toISOString();
    await this.workspace.saveWorkflow(id, {
      workflow: 'pending_ceo',
      version,
      submitted_at: submittedAt,
      sla_due_at: slaDue,
      sla_reminded_at: null,
      sections,
    });
    await this.workspace.insertReview({
      plan_id: id,
      version,
      action: 'submit',
      actor,
      notes: notes ?? text(sections.review.content.submission_notes),
      sla_due_at: slaDue,
      snapshot: sections,
    });
    const leadName = text(row.lead_name) || text(row.name);
    await this.workspace.notifyByPositionCodes(['ceo'], {
      kind: 'marketing_plan_submit',
      title: 'Marketing Plan chờ CEO duyệt',
      body: `${leadName} — SLA 2 giờ làm việc. Mở Marketing Plan để phê duyệt hoặc trả sửa.`,
      link_href: `/crm/marketing-plan/${id}`,
      meta: { plan_id: id, lead_id: row.lead_id ?? null },
    });
    return this.detailWithWorkspace(id);
  }

  async ceoApprove(id: number, actor: string, notes?: string) {
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const workflow = normalizeWorkflowStatus(text(row.mp_workflow_status));
    if (workflow !== 'pending_ceo') {
      throw new BadRequestException({ error: 'Chỉ duyệt Marketing Plan đang chờ CEO.' });
    }
    const sections = seedSectionsFromPlan(row);
    const version = Number(row.mp_version ?? 0);
    const approvedAt = new Date().toISOString();
    await this.workspace.saveWorkflow(id, {
      workflow: 'approved',
      approved_at: approvedAt,
      approved_by: actor.slice(0, 120),
      return_notes: '',
    });
    await this.workspace.insertReview({
      plan_id: id,
      version,
      action: 'approve',
      actor,
      notes: notes ?? '',
      snapshot: sections,
    });
    const leadName = text(row.lead_name) || text(row.name);
    const leadId = row.lead_id != null ? Number(row.lead_id) : null;
    const href = `/crm/marketing-plan/${id}`;
    // Single approval gate: CEO approval locks the plan as baseline and only
    // notifies Triển Khai. Real tasks are created when the Marketing Leader
    // presses "Triển Khai" (POST /api/crm/execution/lead/:leadId/activate).
    const workItems = normalizeWorkPlanItems(sections.work_plan.content.items, []);
    const payload = {
      kind: 'marketing_plan_approved',
      title: 'Marketing Plan đã duyệt — sẵn sàng Triển Khai',
      body: leadId
        ? `${leadName} — CEO đã duyệt Marketing Plan V${Math.max(1, version)}.0 (${workItems.length} đầu việc). Marketing Leader mở Lead → Triển Khai và bấm "Triển Khai" để khởi tạo việc.`
        : `${leadName} — CEO đã duyệt Marketing Plan.`,
      link_href: leadId ? `/crm/leads/${leadId}?focus=trien-khai` : href,
      meta: { plan_id: id, lead_id: leadId, ready_for_execution: true, work_items: workItems.length },
    };
    const staffIds: number[] = [];
    if (row.owner_staff_id != null) staffIds.push(Number(row.owner_staff_id));
    for (const key of MP_SECTION_KEYS) {
      const owner = sections[key].owner_staff_id;
      if (owner) staffIds.push(owner);
    }
    await this.workspace.notifyStaffIds(staffIds, payload);
    await this.workspace.notifyByPositionCodes(['mkl', 'mkt-01', 'mkt01'], payload);
    return this.detailWithWorkspace(id);
  }

  async ceoReturn(id: number, actor: string, notes: string) {
    const reason = String(notes ?? '').trim();
    if (!reason) throw new BadRequestException({ error: 'Nhập lý do trả sửa' });
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const workflow = normalizeWorkflowStatus(text(row.mp_workflow_status));
    if (workflow !== 'pending_ceo') {
      throw new BadRequestException({ error: 'Chỉ trả sửa Marketing Plan đang chờ CEO.' });
    }
    const sections = seedSectionsFromPlan(row);
    const version = Number(row.mp_version ?? 0);
    const returnedAt = new Date().toISOString();
    await this.workspace.saveWorkflow(id, {
      workflow: 'returned',
      returned_at: returnedAt,
      return_notes: reason.slice(0, 8000),
      sla_due_at: null,
    });
    await this.workspace.insertReview({
      plan_id: id,
      version,
      action: 'return',
      actor,
      notes: reason,
      snapshot: sections,
    });
    const leadName = text(row.lead_name) || text(row.name);
    const staffIds: number[] = [];
    if (row.owner_staff_id != null) staffIds.push(Number(row.owner_staff_id));
    await this.workspace.notifyStaffIds(staffIds, {
      kind: 'marketing_plan_returned',
      title: 'CEO trả sửa Marketing Plan',
      body: `${leadName} — ${reason}`.slice(0, 2000),
      link_href: `/crm/marketing-plan/${id}`,
      meta: { plan_id: id, lead_id: row.lead_id ?? null },
    });
    await this.workspace.notifyByPositionCodes(['mkl', 'mkt-01', 'mkt01'], {
      kind: 'marketing_plan_returned',
      title: 'CEO trả sửa Marketing Plan',
      body: `${leadName} — ${reason}`.slice(0, 2000),
      link_href: `/crm/marketing-plan/${id}`,
      meta: { plan_id: id, lead_id: row.lead_id ?? null },
    });
    return this.detailWithWorkspace(id);
  }

  async uploadSectionFile(
    id: number,
    key: string,
    file: { originalname?: string; mimetype?: string; buffer?: Buffer; size?: number } | undefined,
    actor: string,
  ) {
    if (!(MP_SECTION_KEYS as readonly string[]).includes(key)) {
      throw new BadRequestException({ error: 'Mục không hợp lệ' });
    }
    if (!file?.buffer?.length) {
      throw new BadRequestException({ error: 'Chưa chọn tệp' });
    }
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const workflow = normalizeWorkflowStatus(text(row.mp_workflow_status));
    if (sectionsLocked(workflow)) {
      throw new ForbiddenException({ error: 'Marketing Plan đang chờ CEO duyệt hoặc đã duyệt, không thể sửa.' });
    }
    const count = await this.workspace.countSectionFiles(id, key);
    if (count >= MP_FILE_MAX_PER_SECTION) {
      throw new BadRequestException({ error: `Mỗi mục tối đa ${MP_FILE_MAX_PER_SECTION} tệp.` });
    }
    try {
      const stored = writeMpSectionFile({
        dataRoot: marketingPlanDataRoot(),
        planId: id,
        sectionKey: key,
        originalName: String(file.originalname ?? 'file'),
        buffer: file.buffer,
      });
      await this.workspace.insertSectionFile({
        plan_id: id,
        section_key: key,
        file_name: stored.name,
        mime_type: String(file.mimetype ?? 'application/octet-stream'),
        byte_size: stored.byte_size,
        storage_path: stored.rel,
        uploaded_by: actor,
      });
    } catch (err) {
      if (err instanceof MpSectionFileError) {
        throw new BadRequestException({ error: err.message });
      }
      throw err;
    }
    return this.detailWithWorkspace(id);
  }

  async listSectionFiles(id: number, key: string) {
    if (!(MP_SECTION_KEYS as readonly string[]).includes(key)) {
      throw new BadRequestException({ error: 'Mục không hợp lệ' });
    }
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const files = await this.workspace.listSectionFiles(id, key);
    return { files };
  }

  async streamSectionFile(id: number, fileId: number, res: Response): Promise<void> {
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const file = await this.workspace.getSectionFile(id, fileId);
    if (!file) throw new NotFoundException({ error: 'Không tìm thấy tệp' });
    const abs = resolveMpSectionFile(marketingPlanDataRoot(), id, file.section_key, file.storage_path);
    if (!abs) throw new NotFoundException({ error: 'Không tìm thấy tệp' });
    res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', contentDispositionAttachment(file.file_name));
    res.setHeader('Content-Length', String(file.byte_size || 0));
    createReadStream(abs).pipe(res);
  }

  async deleteSectionFile(id: number, fileId: number, _actor: string) {
    const row = await this.workspace.getPlanRecord(id);
    if (!row) throw new NotFoundException({ error: 'Không tìm thấy kế hoạch' });
    const workflow = normalizeWorkflowStatus(text(row.mp_workflow_status));
    if (sectionsLocked(workflow)) {
      throw new ForbiddenException({ error: 'Marketing Plan đang chờ CEO duyệt hoặc đã duyệt, không thể sửa.' });
    }
    const file = await this.workspace.getSectionFile(id, fileId);
    if (!file) throw new NotFoundException({ error: 'Không tìm thấy tệp' });
    const abs = resolveMpSectionFile(marketingPlanDataRoot(), id, file.section_key, file.storage_path);
    await this.workspace.deleteSectionFile(id, fileId);
    if (abs) deleteMpSectionFile(abs);
    return this.detailWithWorkspace(id);
  }

  async staffWorkload(excludePlanId?: number | null) {
    const staff = await loadStaffWorkload(this.workspace.db, { excludePlanId: excludePlanId ?? null });
    return { staff };
  }

  async gateForLead(leadId: number) {
    const gate = await this.workspace.officialGateForLead(leadId);
    return { gate };
  }

  async libraryItems() {
    const items = await this.workspace.listLibraryItems();
    const groups = new Map<string, { group_code: string; group_name: string; items: typeof items }>();
    for (const item of items) {
      const key = item.group_code || 'KHAC';
      if (!groups.has(key)) {
        groups.set(key, { group_code: key, group_name: item.group_name || key, items: [] });
      }
      groups.get(key)!.items.push(item);
    }
    return { groups: [...groups.values()], items };
  }

  gateError(gate: ReturnType<typeof evaluateImplGate>): never {
    throw new ForbiddenException({
      error: 'marketing_plan_gate',
      message: gate.message,
      plan_id: gate.plan_id,
    });
  }
}
