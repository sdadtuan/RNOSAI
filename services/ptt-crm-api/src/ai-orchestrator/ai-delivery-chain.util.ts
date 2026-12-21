import type { ImplPlanRowInput } from '../leads-contract/impl-plan-version.util';
import type { MpSectionKey, MpSectionsMap, MpSectionState } from '../marketing-plans/marketing-plan-sections.util';
import { sectionFieldFilled } from '../marketing-plans/marketing-plan-sections.util';

/** Persona key for the AI Marketing Leader row in crm_staff. */
export const AI_LEADER_PERSONA = 'marketing-leader';

export type ContractApprovalWaitState = 'approved' | 'rejected' | 'waiting_gdkd' | 'not_submitted';

/** State of the contract approval in the GDKD queue. */
export function contractApprovalWaitState(
  contract: { status?: string | null } | null | undefined,
  approval: { status?: string | null } | null | undefined,
): ContractApprovalWaitState {
  const cStatus = String(contract?.status ?? '').trim().toLowerCase();
  const aStatus = String(approval?.status ?? '').trim().toLowerCase();
  if (cStatus === 'active' || aStatus === 'approved') return 'approved';
  if (aStatus === 'pending') return 'waiting_gdkd';
  if (aStatus === 'rejected') return 'rejected';
  return 'not_submitted';
}

export type MarketingPlanWaitState = 'approved' | 'returned' | 'waiting_ceo' | 'editable';

/** State of the official Marketing Plan in the CEO review workflow. */
export function marketingPlanWaitState(workflowStatus: string | null | undefined): MarketingPlanWaitState {
  const s = String(workflowStatus ?? '').trim().toLowerCase();
  if (s === 'approved') return 'approved';
  if (s === 'pending_ceo') return 'waiting_ceo';
  if (s === 'returned') return 'returned';
  return 'editable';
}

export type ImplPlanWaitState = 'approved' | 'returned' | 'waiting_ceo' | 'editable' | 'none';

export interface ImplPlanBundleLike {
  editable?: { id: number; status: string } | null;
  submitted?: { id: number; status: string } | null;
  returned?: { id: number; status: string; review_comment?: string | null } | null;
  effective?: { id: number; status: string } | null;
  versions?: Array<{ id: number; status: string; review_comment?: string | null }>;
}

/** State of the Triển khai implementation plan version workflow. */
export function normalizeImplPlanBundle(raw: Record<string, unknown> | null | undefined) {
  const top = rec(raw);
  const plan = top.plan && typeof top.plan === 'object' && !Array.isArray(top.plan) ? rec(top.plan) : top;
  const versions = arr(plan.versions).map((v) => rec(v));
  const effId = Number(plan.effective_version_id ?? top.effective_version_id ?? 0) || null;
  const cur = plan.current_version && typeof plan.current_version === 'object' ? rec(plan.current_version) : null;
  const editable =
    (plan.editable && typeof plan.editable === 'object' ? rec(plan.editable) : null) ??
    versions.find((v) => String(v.status ?? '') === 'draft') ??
    (cur && String(cur.status ?? '') === 'draft' ? cur : null);
  const submitted =
    (plan.submitted && typeof plan.submitted === 'object' ? rec(plan.submitted) : null) ??
    versions.find((v) => String(v.status ?? '') === 'submitted') ??
    null;
  const returned =
    (plan.returned && typeof plan.returned === 'object' ? rec(plan.returned) : null) ??
    versions.filter((v) => String(v.status ?? '') === 'returned').sort((a, b) => Number(b.id) - Number(a.id))[0] ??
    null;
  const effective =
    (plan.effective && typeof plan.effective === 'object' ? rec(plan.effective) : null) ??
    (effId ? versions.find((v) => Number(v.id) === effId) ?? null : null);
  const rows = arr(plan.rows).map((r) => rec(r));
  return { effective_version_id: effId, versions, editable, submitted, returned, effective, rows };
}

export function implPlanWaitState(bundle: ImplPlanBundleLike | null | undefined): ImplPlanWaitState {
  if (!bundle) return 'none';
  if (bundle.effective?.status === 'approved' && !bundle.editable && !bundle.submitted) {
    const newest = (bundle.versions ?? []).reduce<{ id: number; status: string } | null>(
      (best, v) => (!best || v.id > best.id ? v : best),
      null,
    );
    if (!newest || newest.status === 'approved') return 'approved';
  }
  if (bundle.submitted?.status === 'submitted') return 'waiting_ceo';
  if (bundle.editable?.status === 'draft') return 'editable';
  const versions = bundle.versions ?? [];
  const newest = versions.reduce<{ id: number; status: string } | null>(
    (best, v) => (!best || v.id > best.id ? v : best),
    null,
  );
  if (newest?.status === 'returned' || bundle.returned?.status === 'returned') return 'returned';
  if (bundle.effective?.status === 'approved') return 'approved';
  return 'none';
}

function txt(v: unknown, max = 4000): string {
  return String(v ?? '').trim().slice(0, max);
}
function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * Build patches for the 10 official Marketing Plan sections so every required field for submitToCeo
 * is filled. Existing non-empty fields are preserved unless forceUpdate is true (CEO return rework).
 */
export function buildOfficialMpSectionPatches(input: {
  aiOutput: Record<string, unknown>;
  brief: Record<string, unknown>;
  solution: Record<string, unknown>;
  quote: Record<string, unknown>;
  existingSections: MpSectionsMap;
  returnNotes?: string;
  forceUpdate?: boolean;
}): Partial<Record<MpSectionKey, Partial<MpSectionState>>> {
  const ai = input.aiOutput;
  const brief = input.brief;
  const sol = input.solution;
  const quote = input.quote;
  const ex = input.existingSections;
  const force = input.forceUpdate === true;
  const patches: Partial<Record<MpSectionKey, Partial<MpSectionState>>> = {};

  const put = (key: MpSectionKey, updates: Record<string, unknown>) => {
    const cur = ex[key]?.content ?? {};
    const merged: Record<string, unknown> = {};
    for (const [f, val] of Object.entries(updates)) {
      if (!sectionFieldFilled(val)) continue;
      if (force || !sectionFieldFilled(cur[f])) merged[f] = val;
    }
    if (Object.keys(merged).length) {
      patches[key] = { status: 'done', content: merged };
    }
  };

  const goals = txt(ai.goals) || txt(brief.goals) || txt(sol.summary) || 'Đạt mục tiêu tăng trưởng khách hàng theo hợp đồng đã ký.';
  const scope = txt(ai.scope) || txt(sol.deliverables) || txt(quote.narrative) || 'Triển khai các hạng mục dịch vụ theo báo giá và hợp đồng đã duyệt.';
  put('brief', { goals, scope, priorities: txt(ai.priorities), constraints: txt(ai.constraints) });

  const market = txt(ai.market) || txt(brief.industry) || 'Phân tích thị trường mục tiêu và hành vi khách hàng theo ngành hàng của dự án.';
  const insights = txt(ai.insights) || txt(sol.insight) || 'Khách hàng ưu tiên giải pháp rõ ràng, minh bạch hiệu quả và phản hồi nhanh.';
  put('research', { market, insights, competitors: txt(ai.competitors), segments: txt(ai.segments) });

  const direction = txt(ai.direction) || txt(sol.approach) || txt(sol.summary) || 'Tập trung triển khai đa kênh đồng bộ nội dung, quảng cáo và chuyển đổi CRM.';
  const aiPhases = arr(ai.phases).map((p) => {
    const r = rec(p);
    return {
      key: txt(r.key, 30) || 'T1',
      milestones: txt(r.milestones, 1000),
      conditions: txt(r.conditions, 500),
      budget_estimate: txt(r.budget_estimate, 200),
    };
  }).filter((p) => p.milestones);
  const phases = aiPhases.length ? aiPhases : [
    { key: 'T1', milestones: 'Thiết lập nền tảng, bộ nhận diện nội dung và chiến dịch khởi động.', conditions: 'Khách hàng bàn giao tài nguyên đầu vào', budget_estimate: '' },
    { key: 'T2–T3', milestones: 'Tối ưu chiến dịch, mở rộng tệp khách hàng tiềm năng và theo dõi KPI.', conditions: 'Đạt chỉ tiêu giai đoạn T1', budget_estimate: '' },
  ];
  put('strategy', { direction, phases, positioning: txt(ai.positioning), message: txt(ai.message) });

  const pillars = txt(ai.pillars) || 'Giáo dục thị trường — Bằng chứng xã hội / Case study — Giới thiệu sản phẩm & Ưu đãi chuyển đổi.';
  const aiTopics = arr(ai.topics).map((t) => {
    const r = rec(t);
    return {
      pillar: txt(r.pillar, 120) || 'Chính',
      topic: txt(r.topic ?? r.title, 300),
      format: txt(r.format, 80) || 'Bài viết / Visual',
    };
  }).filter((t) => t.topic);
  const topics = aiTopics.length ? aiTopics : [
    { pillar: 'Giải pháp', topic: 'Giới thiệu giá trị cốt lõi và điểm khác biệt của sản phẩm/dịch vụ', format: 'Bài viết + Hình ảnh' },
    { pillar: 'Chuyển đổi', topic: 'Ưu đãi trải nghiệm và hướng dẫn đăng ký tư vấn', format: 'Short post / Ads' },
  ];
  put('content', { pillars, topics, production_calendar: txt(ai.production_calendar) });

  const totalVnd = Number(quote.total_vnd ?? 0);
  const monthlyBudgets =
    txt(ai.monthly_budgets) ||
    (totalVnd > 0
      ? `Ngân sách dịch vụ theo hợp đồng: ${totalVnd.toLocaleString('vi-VN')}đ. Phân bổ tối ưu theo từng tháng triển khai.`
      : 'Phân bổ ngân sách quảng cáo theo kênh ưu tiên và giai đoạn chiến dịch.');
  const channels = txt(ai.channels) || 'Facebook / TikTok / Google / Zalo OA (theo phạm vi hợp đồng).';
  put('media', { monthly_budgets: monthlyBudgets, channels });

  const funnel = Object.keys(rec(ai.funnel)).length
    ? rec(ai.funnel)
    : { awareness: 'Tiếp cận khách hàng mục tiêu', consideration: 'Tương tác & tư vấn', conversion: 'Chốt đơn / đăng ký trên CRM' };
  const sla = txt(ai.sla) || 'Phản hồi lead mới trong vòng 15 phút trong giờ làm việc; cập nhật trạng thái CRM trong ngày.';
  put('crm_conversion', { funnel, sla, care_process: txt(ai.care_process) });

  const existingWorkItems = arr(ex.work_plan?.content?.items);
  if (force || existingWorkItems.length === 0) {
    const quoteLines = arr(quote.lines).map((l, idx) => {
      const r = rec(l);
      const code = txt(r.item_code, 60);
      const title = txt(r.name, 200) || code || `Đầu việc #${idx + 1}`;
      return {
        uid: `ai-wp-${idx + 1}`,
        item_code: code || null,
        title,
        qty: Math.max(1, Number(r.qty ?? 1) || 1),
        notes: 'Khởi tạo từ bảng báo giá đã duyệt.',
        acceptance: `Hoàn thành đúng khối lượng và tiêu chuẩn chất lượng cho: ${title}.`,
      };
    });
    const aiWork = arr(ai.work_items).map((w, idx) => {
      const r = rec(w);
      return {
        uid: `ai-wp-${idx + 1}`,
        title: txt(r.title, 200),
        qty: Math.max(1, Number(r.qty ?? 1) || 1),
        acceptance: txt(r.acceptance, 400) || 'Đạt tiêu chuẩn nghiệm thu dự án.',
      };
    }).filter((w) => w.title);
    const items = quoteLines.length ? quoteLines : aiWork.length ? aiWork : [
      { uid: 'ai-wp-1', title: 'Triển khai kế hoạch Marketing theo hợp đồng', qty: 1, acceptance: 'Hoàn thành đúng tiến độ và KPI cam kết.' },
    ];
    patches.work_plan = { status: 'done', content: { items } };
  }

  const explanation =
    txt(ai.budget_explanation) ||
    (totalVnd > 0
      ? `Tổng giá trị triển khai ${totalVnd.toLocaleString('vi-VN')}đ khớp bảng báo giá và hợp đồng đã ký; phân bổ nhân sự theo từng vai trò.`
      : 'Nguồn lực và ngân sách khớp phạm vi hợp đồng đã duyệt.');
  put('budget', { explanation });

  const aiKpis = arr(ai.kpis).map((k) => {
    const r = rec(k);
    return {
      name: txt(r.name ?? r.metric, 160),
      target: txt(r.target, 160),
      source: txt(r.source, 120) || 'Báo cáo CRM / nền tảng ads',
    };
  }).filter((k) => k.name);
  const kpis = aiKpis.length ? aiKpis : [
    { name: 'Tiến độ bàn giao hạng mục', target: '100% đúng hạn theo Kế hoạch Triển khai', source: 'PTT CRM' },
    { name: 'Chất lượng sản phẩm nội dung & chiến dịch', target: 'Đạt chuẩn nghiệm thu CEO', source: 'PTT CRM' },
  ];
  put('kpi', { kpis });

  const submissionNotes =
    txt(ai.submission_notes) ||
    (input.returnNotes
      ? `AI Marketing Leader đã cập nhật Marketing Plan theo góp ý trả sửa của CEO: "${input.returnNotes.slice(0, 400)}". Kính trình CEO phê duyệt.`
      : 'AI Marketing Leader đã hoàn thiện Marketing Plan chính thức dựa trên Brief, Solution và Báo giá đã duyệt. Kính trình CEO phê duyệt.');
  put('review', { submission_notes: submissionNotes });

  return patches;
}

export interface ImplPlanRowLike {
  id?: number;
  sort_order?: number;
  group_code?: string | null;
  group_name?: string | null;
  item_code?: string | null;
  title: string;
  qty?: number;
  role_id?: string | null;
  assignee_staff_id?: number | null;
  deadline?: string | null;
  deadline_at?: string | null;
  due_locked?: boolean;
  acceptance_criteria?: string | null;
  notes?: string | null;
  planned_hours?: number | null;
  source?: string;
}

export interface ProposalRowSlotLike {
  row_id?: number | null;
  suggested_slots?: Array<{ staff_id?: number | null }>;
}

/**
 * Fill assignees (preferring enabled AI staff for the row's quote_role_id, else fallback to the
 * proposal's suggested human slot), positive planned_hours, and Vietnamese acceptance criteria.
 */
export function fillImplPlanRows(input: {
  rows: ImplPlanRowLike[];
  aiStaffByRole: Map<string, number>;
  proposalRows?: ProposalRowSlotLike[];
}): { rows: ImplPlanRowInput[]; unassigned: string[] } {
  const slotByRowId = new Map<number, number>();
  for (const pr of input.proposalRows ?? []) {
    const rid = Number(pr.row_id ?? 0);
    const sid = Number(pr.suggested_slots?.[0]?.staff_id ?? 0);
    if (rid > 0 && sid > 0) slotByRowId.set(rid, sid);
  }
  const unassigned: string[] = [];
  const out: ImplPlanRowInput[] = input.rows.map((r, idx) => {
    const role = String(r.role_id ?? '').trim().toUpperCase();
    let assignee = r.assignee_staff_id ? Number(r.assignee_staff_id) : null;
    if (!assignee && role && input.aiStaffByRole.has(role)) {
      assignee = input.aiStaffByRole.get(role) ?? null;
    }
    if (!assignee && r.id && slotByRowId.has(Number(r.id))) {
      assignee = slotByRowId.get(Number(r.id)) ?? null;
    }
    if (!assignee) {
      unassigned.push(`Dòng ${idx + 1} (${r.title || r.item_code || 'chưa rõ'})${role ? ' — vai trò ' + role : ''}`);
    }
    const hoursRaw = Number(r.planned_hours ?? 0);
    const plannedHours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 2;
    const acceptance =
      String(r.acceptance_criteria ?? '').trim() ||
      `Hoàn thành sản phẩm "${String(r.title ?? '').trim() || r.item_code || 'đầu việc'}" đúng yêu cầu brief và đạt chuẩn nghiệm thu CEO.`;
    return {
      id: r.id,
      sort_order: r.sort_order ?? idx,
      group_code: r.group_code ?? null,
      group_name: r.group_name ?? null,
      item_code: r.item_code ?? null,
      title: String(r.title ?? '').trim() || String(r.item_code ?? `Đầu việc #${idx + 1}`),
      qty: Number(r.qty) > 0 ? Number(r.qty) : 1,
      role_id: r.role_id ?? null,
      assignee_staff_id: assignee,
      deadline: r.deadline ?? null,
      deadline_at: r.deadline_at ?? null,
      due_locked: Boolean(r.due_locked),
      acceptance_criteria: acceptance,
      notes: r.notes ?? null,
      planned_hours: plannedHours,
      source: r.source ?? 'quote',
    };
  });
  return { rows: out, unassigned };
}
