export const MP_SECTION_KEYS = [
  'brief',
  'research',
  'strategy',
  'content',
  'media',
  'crm_conversion',
  'work_plan',
  'budget',
  'kpi',
  'review',
] as const;

export type MpSectionKey = (typeof MP_SECTION_KEYS)[number];

export const MP_SECTION_META: Record<
  MpSectionKey,
  { no: number; title: string; title_en: string; summary: string }
> = {
  brief: {
    no: 1,
    title: 'Tổng quan dự án',
    title_en: 'Project Brief',
    summary: 'Thông tin khách hàng, hợp đồng, mục tiêu, phạm vi và ràng buộc.',
  },
  research: {
    no: 2,
    title: 'Nghiên cứu và đánh giá hiện trạng',
    title_en: 'Research & Audit',
    summary: 'Thị trường, chân dung khách hàng, audit kênh, đối thủ và insight.',
  },
  strategy: {
    no: 3,
    title: 'Chiến lược và lộ trình',
    title_en: 'Strategy & Roadmap',
    summary: 'Định hướng, vai trò kênh và các giai đoạn T1 / T2–T3 / T4–T6.',
  },
  content: {
    no: 4,
    title: 'Nội dung và sản xuất',
    title_en: 'Content & Production',
    summary: 'Content pillar, topic, lịch sản xuất và lịch đăng.',
  },
  media: {
    no: 5,
    title: 'Kế hoạch quảng cáo',
    title_en: 'Media Planning',
    summary: 'Ngân sách ads theo tháng, kênh và điều kiện mở rộng.',
  },
  crm_conversion: {
    no: 6,
    title: 'CRM và chuyển đổi',
    title_en: 'CRM & Conversion',
    summary: 'Phễu, SLA, nguồn Lead và quy trình chăm sóc.',
  },
  work_plan: {
    no: 7,
    title: 'Kế hoạch công việc',
    title_en: 'Work Plan',
    summary: 'Đầu việc từ thư viện dịch vụ — chưa tạo task thật trước khi duyệt.',
  },
  budget: {
    no: 8,
    title: 'Ngân sách và nguồn lực',
    title_en: 'Budget & Resources',
    summary: 'Giờ công, chi phí nội bộ, thuê ngoài và đối chiếu năng lực.',
  },
  kpi: {
    no: 9,
    title: 'KPI và đo lường',
    title_en: 'KPI & Measurement',
    summary: 'Chỉ tiêu, công thức, nguồn đo và ngưỡng cảnh báo.',
  },
  review: {
    no: 10,
    title: 'Rà soát và phê duyệt',
    title_en: 'Review & Approval',
    summary: 'Tổng hợp, nội dung trình duyệt và lịch sử phê duyệt.',
  },
};

export const MP_WORKFLOW_STATUSES = [
  'draft',
  'in_progress',
  'pending_ceo',
  'approved',
  'returned',
] as const;

export type MpWorkflowStatus = (typeof MP_WORKFLOW_STATUSES)[number];

export const MP_WORKFLOW_LABELS: Record<string, string> = {
  draft: 'Nháp',
  in_progress: 'Đang làm',
  pending_ceo: 'Chờ CEO duyệt',
  approved: 'Đã duyệt',
  returned: 'Trả sửa',
};

export const MP_SECTION_STATUSES = ['empty', 'draft', 'done'] as const;
export type MpSectionStatus = (typeof MP_SECTION_STATUSES)[number];

export const MP_SECTION_STATUS_LABELS: Record<string, string> = {
  empty: 'Chưa nhập',
  draft: 'Đang soạn',
  done: 'Đã xong',
};

export const MP_CEO_SLA_BUSINESS_HOURS = 2;

export type MpAttachment = { name: string; url: string };

export type MpSectionState = {
  owner_staff_id: number | null;
  owner_name: string;
  status: MpSectionStatus;
  deadline: string;
  notes: string;
  attachments: MpAttachment[];
  content: Record<string, unknown>;
};

export type MpSectionsMap = Record<MpSectionKey, MpSectionState>;

export type MpRelatedLink = { href: string; label: string };

export const MP_SECTION_LINKS: Partial<Record<MpSectionKey, MpRelatedLink[]>> = {
  content: [
    { href: '/crm/creative-os', label: 'Sản xuất sáng tạo' },
    { href: '/crm/creatives', label: 'Creative Hub' },
  ],
  media: [
    { href: '/crm/campaign-writes', label: 'Campaign Write' },
    { href: '/crm/media-os', label: 'Media OS' },
  ],
  crm_conversion: [{ href: '/crm/leads', label: 'CRM Lead' }],
  work_plan: [{ href: '/crm/service-delivery', label: 'Triển khai DV' }],
  kpi: [{ href: '/crm/kpi-hub', label: 'KPI Hub' }],
  review: [
    { href: '/crm/launch-qa', label: 'Launch QA' },
    { href: '/crm/service-delivery', label: 'Triển khai DV' },
  ],
};

function textOf(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function parseJson(raw: unknown): unknown {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

export function emptySectionContent(key: MpSectionKey): Record<string, unknown> {
  switch (key) {
    case 'brief':
      return {
        goals: '',
        goals_overall: '',
        goals_gd1: '',
        goals_gd2: '',
        goals_gd3: '',
        project_name: '',
        package: '',
        period: '',
        area: '',
        solutions: '',
        scope: '',
        scope_contract: '',
        scope_detail: '',
        scope_client: '',
        conditions: [] as Array<Record<string, string>>,
        priorities: '',
        constraints: '',
        deadline_note: '',
        contacts: '',
        inherited_notes: '',
      };
    case 'research':
      return {
        market: '',
        segments: '',
        personas: '',
        channel_audits: [] as Array<Record<string, string>>,
        competitors: '',
        competitor_rows: [] as Array<Record<string, string>>,
        insights: '',
        opportunities: '',
        threats: '',
        sources: '',
        conclusion: '',
      };
    case 'strategy':
      return {
        direction: '',
        positioning: '',
        message: '',
        channel_roles: '',
        channel_strategy: [] as Array<Record<string, string>>,
        phases: [
          { key: 'T1', milestones: '', conditions: '', budget_estimate: '' },
          { key: 'T2–T3', milestones: '', conditions: '', budget_estimate: '' },
          { key: 'T4–T6', milestones: '', conditions: '', budget_estimate: '' },
        ],
        risks: '',
      };
    case 'content':
      return {
        pillars: '',
        topics: [] as Array<Record<string, string>>,
        production_calendar: '',
        publishing_calendar: '',
        production_rows: [] as Array<Record<string, string>>,
        publishing_rows: [] as Array<Record<string, string>>,
        volume_notes: '',
      };
    case 'media':
      return {
        monthly_budgets: '',
        monthly_budget_rows: [] as Array<Record<string, unknown>>,
        channels: '',
        channel_setup: [] as Array<Record<string, string>>,
        phase_allocation: '',
        open_conditions: '',
        notes: '',
      };
    case 'crm_conversion':
      return {
        funnel: {},
        lead_rules: '',
        sla: '',
        alert_conditions: '',
        sources: '',
        care_process: '',
        integrations: '',
      };
    case 'work_plan':
      return {
        items: [] as Array<Record<string, unknown>>,
      };
    case 'budget':
      return {
        ads_inherited: '',
        adjusted_hours: '',
        adjustment_reason: '',
        outsource: '',
        extras: '',
        explanation: '',
        capacity_notes: '',
        resources: [] as Array<Record<string, string>>,
        margin: '',
      };
    case 'kpi':
      return {
        kpis: [] as Array<Record<string, string>>,
        kpis_extra: [] as Array<Record<string, string>>,
        notes: '',
      };
    case 'review':
      return {
        submission_notes: '',
        explanation: '',
      };
    default:
      return {};
  }
}

export function emptySection(key: MpSectionKey): MpSectionState {
  return {
    owner_staff_id: null,
    owner_name: '',
    status: 'empty',
    deadline: '',
    notes: '',
    attachments: [],
    content: emptySectionContent(key),
  };
}

export function emptySections(): MpSectionsMap {
  const out = {} as MpSectionsMap;
  for (const key of MP_SECTION_KEYS) {
    out[key] = emptySection(key);
  }
  return out;
}

function normalizeAttachments(raw: unknown): MpAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: MpAttachment[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    const name = textOf(rec.name).trim().slice(0, 240);
    const url = textOf(rec.url).trim().slice(0, 2000);
    if (name && url) out.push({ name, url });
  }
  return out.slice(0, 20);
}

function normalizeSectionStatus(raw: unknown): MpSectionStatus {
  const s = String(raw ?? '').trim().toLowerCase();
  return (MP_SECTION_STATUSES as readonly string[]).includes(s) ? (s as MpSectionStatus) : 'empty';
}

export function normalizeSection(key: MpSectionKey, raw: unknown): MpSectionState {
  const rec = asRecord(raw);
  const base = emptySection(key);
  const ownerId = Number(rec.owner_staff_id ?? 0);
  const content = { ...base.content, ...asRecord(rec.content) };
  return {
    owner_staff_id: Number.isFinite(ownerId) && ownerId > 0 ? ownerId : null,
    owner_name: textOf(rec.owner_name).trim().slice(0, 200),
    status: normalizeSectionStatus(rec.status),
    deadline: textOf(rec.deadline).trim().slice(0, 32),
    notes: textOf(rec.notes).trim().slice(0, 8000),
    attachments: normalizeAttachments(rec.attachments),
    content,
  };
}

export function parseSectionsJson(raw: unknown): MpSectionsMap {
  const parsed = parseJson(raw);
  const rec = asRecord(parsed);
  const out = emptySections();
  for (const key of MP_SECTION_KEYS) {
    if (rec[key] != null) out[key] = normalizeSection(key, rec[key]);
  }
  return out;
}

export function sectionContentComplete(sections: MpSectionsMap, key: MpSectionKey): boolean {
  return !validateSectionsForSubmit(sections).some((m) => m.section === key);
}

export function sectionsDoneCount(sections: MpSectionsMap): number {
  return MP_SECTION_KEYS.filter((key) => sectionContentComplete(sections, key)).length;
}

export function sectionFieldFilled(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => sectionFieldFilled(item));
  }
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) => sectionFieldFilled(v));
  }
  return textOf(value).trim().length > 0;
}

/** @deprecated use sectionFieldFilled */
const filled = sectionFieldFilled;

export type MpMissingField = { section: MpSectionKey; field: string; label: string };

export function validateSectionsForSubmit(sections: MpSectionsMap): MpMissingField[] {
  const missing: MpMissingField[] = [];
  const need = (section: MpSectionKey, field: string, label: string, value: unknown) => {
    if (!sectionFieldFilled(value)) missing.push({ section, field, label });
  };

  const brief = sections.brief.content;
  need('brief', 'goals', 'Mục tiêu marketing', brief.goals);
  need('brief', 'scope', 'Phạm vi', brief.scope);

  const research = sections.research.content;
  need('research', 'market', 'Nghiên cứu thị trường', research.market);
  need('research', 'insights', 'Insight / kết luận', research.insights || research.conclusion);

  const strategy = sections.strategy.content;
  need('strategy', 'direction', 'Định hướng chiến lược', strategy.direction);
  need('strategy', 'phases', 'Lộ trình các giai đoạn', strategy.phases);

  const content = sections.content.content;
  need('content', 'pillars', 'Content pillar', content.pillars);
  need('content', 'topics', 'Danh mục topic', content.topics);

  const media = sections.media.content;
  need('media', 'monthly_budgets', 'Ngân sách theo tháng / kênh', media.monthly_budgets || media.channels);

  const crm = sections.crm_conversion.content;
  need('crm_conversion', 'funnel', 'Phễu chuyển đổi', crm.funnel);
  need('crm_conversion', 'sla', 'SLA xử lý Lead', crm.sla);

  const items = asArray(sections.work_plan.content.items);
  if (items.length === 0) {
    missing.push({ section: 'work_plan', field: 'items', label: 'Kế hoạch công việc: ít nhất một đầu việc' });
  }

  const budget = sections.budget.content;
  need('budget', 'explanation', 'Giải trình ngân sách / nguồn lực', budget.explanation || budget.ads_inherited || budget.adjusted_hours);

  const kpis = asArray(sections.kpi.content.kpis);
  if (kpis.length === 0) {
    missing.push({ section: 'kpi', field: 'kpis', label: 'KPI: ít nhất một chỉ tiêu' });
  }

  const review = sections.review.content;
  need('review', 'submission_notes', 'Nội dung trình duyệt', review.submission_notes);

  return missing;
}

export function normalizeWorkflowStatus(raw?: string | null): MpWorkflowStatus {
  const code = String(raw ?? '').trim().toLowerCase();
  return (MP_WORKFLOW_STATUSES as readonly string[]).includes(code)
    ? (code as MpWorkflowStatus)
    : 'draft';
}

export function sectionsLocked(status: string): boolean {
  const s = normalizeWorkflowStatus(status);
  return s === 'pending_ceo' || s === 'approved';
}

function joinLines(values: unknown[]): string {
  return values
    .map((v) => textOf(v).trim())
    .filter(Boolean)
    .join('\n');
}

function listToText(items: unknown[], pick: (row: Record<string, unknown>) => string): string {
  return items
    .map((item) => pick(asRecord(item)))
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith('-') ? s : `- ${s}`))
    .join('\n');
}

/** Map official/preliminary plan fields + Growth sections into the 10-section workspace. */
export function seedSectionsFromPlan(plan: Record<string, unknown> | null | undefined): MpSectionsMap {
  const sections = parseSectionsJson(plan?.mp_sections_json);
  if (!plan) return sections;

  const already = MP_SECTION_KEYS.some((key) => {
    const rec = sections[key];
    return rec.status !== 'empty' || filled(rec.notes) || filled(rec.content);
  });
  // If any section was already edited, only fill still-empty content fields.
  const growth = asRecord(parseJson(plan.growth_sections));
  const prof = asRecord(parseJson(plan.target_market_prof_json));
  const framework = asRecord(parseJson(plan.strategy_framework_json));
  const researchJson = asRecord(parseJson(plan.khtn_market_research_json));

  const fill = (key: MpSectionKey, field: string, value: unknown) => {
    if (!filled(value)) return;
    if (filled(sections[key].content[field])) return;
    sections[key].content[field] = typeof value === 'string' ? value : value;
    if (sections[key].status === 'empty') sections[key].status = 'draft';
  };

  fill('brief', 'goals', plan.north_star || plan.objectives || asRecord(growth.executive_summary).context || asRecord(growth.north_star).label);
  fill('brief', 'scope', plan.objectives);
  fill('brief', 'inherited_notes', plan.notes);
  fill(
    'brief',
    'constraints',
    joinLines([framework.constraints, asRecord(growth.executive_summary).problems && listToText(asArray(asRecord(growth.executive_summary).problems), (r) => textOf(r.label || r.problem || r))]),
  );

  fill('research', 'market', prof.market_context || framework.target_market || researchJson.summary);
  fill('research', 'segments', prof.segmentation_icp || prof.segment_priorities);
  fill(
    'research',
    'personas',
    prof.personas_roles ||
      listToText(asArray(growth.icp_segments), (r) => textOf(r.name || r.label || r.segment)),
  );
  fill('research', 'insights', prof.insights_evidence || asRecord(growth.research).customer_insight);
  fill('research', 'opportunities', prof.pains_desired_outcomes);
  fill(
    'research',
    'competitors',
    listToText(asArray(asRecord(growth.research).competitors), (r) => textOf(r.name || r)),
  );
  fill('research', 'conclusion', prof.success_hypotheses_next);

  fill('strategy', 'direction', framework.strategy || asRecord(growth.positioning).statement || plan.north_star);
  fill(
    'strategy',
    'channel_roles',
    listToText(asArray(growth.channel_mix), (r) =>
      [textOf(r.channel || r.name), textOf(r.role || r.objective)].filter(Boolean).join(' — '),
    ),
  );
  if (!filled(asArray(sections.strategy.content.phases).map((p) => asRecord(p).milestones).join(''))) {
    const roadmap = asRecord(growth.roadmap_90d);
    const phases = [
      { key: 'T1', milestones: listToText(asArray(roadmap.d1_30), (r) => textOf(r.title || r.name || r)), conditions: '', budget_estimate: '' },
      { key: 'T2–T3', milestones: listToText(asArray(roadmap.d31_60), (r) => textOf(r.title || r.name || r)), conditions: '', budget_estimate: '' },
      { key: 'T4–T6', milestones: listToText(asArray(roadmap.d61_90), (r) => textOf(r.title || r.name || r)), conditions: '', budget_estimate: '' },
    ];
    if (phases.some((p) => filled(p.milestones))) {
      sections.strategy.content.phases = phases;
      if (sections.strategy.status === 'empty') sections.strategy.status = 'draft';
    }
  }
  fill(
    'strategy',
    'risks',
    listToText(asArray(growth.risks), (r) => textOf(r.risk || r.title || r.name || r)),
  );

  fill(
    'content',
    'pillars',
    listToText(asArray(growth.content_pillars), (r) => textOf(r.name || r.pillar || r.title || r)),
  );
  if (!filled(sections.content.content.topics)) {
    const topics = asArray(growth.campaign_table).map((item) => {
      const r = asRecord(item);
      return {
        name: textOf(r.name || r.title || r.campaign),
        pillar: textOf(r.pillar),
        format: textOf(r.format || r.type),
        channel: textOf(r.channel),
        brief: textOf(r.brief || r.note),
        hook: textOf(r.hook),
        cta: textOf(r.cta),
      };
    });
    if (topics.some((t) => filled(t.name))) {
      sections.content.content.topics = topics;
      if (sections.content.status === 'empty') sections.content.status = 'draft';
    }
  }
  fill(
    'content',
    'publishing_calendar',
    listToText(asArray(growth.calendar_12w), (r) =>
      [textOf(r.week || r.label), textOf(r.focus || r.title || r.name)].filter(Boolean).join(' — '),
    ),
  );

  const budget = asRecord(growth.budget_90d);
  fill(
    'media',
    'monthly_budgets',
    listToText(asArray(budget.months), (r) =>
      [textOf(r.month || r.label), textOf(r.amount || r.budget)].filter(Boolean).join(' — '),
    ) || listToText(asArray(budget.lines), (r) => [textOf(r.name || r.channel), textOf(r.amount)].filter(Boolean).join(' — ')),
  );
  fill(
    'media',
    'channels',
    listToText(asArray(growth.channel_mix), (r) =>
      [textOf(r.channel || r.name), textOf(r.budget || r.amount)].filter(Boolean).join(' — '),
    ),
  );

  const ops = asRecord(growth.ops_checklist);
  fill('crm_conversion', 'funnel', listToText(asArray(growth.journey), (r) => textOf(r.stage || r.name || r)));
  fill('crm_conversion', 'sla', listToText(asArray(ops.sla), (r) => textOf(r.name || r.item || r)));
  fill('crm_conversion', 'care_process', listToText(asArray(growth.retain_journeys), (r) => textOf(r.name || r.title || r)));

  fill('budget', 'ads_inherited', textOf(plan.budget_planned_vnd) && Number(plan.budget_planned_vnd) > 0 ? `Ngân sách ads kế hoạch: ${Number(plan.budget_planned_vnd).toLocaleString('vi-VN')} đ` : '');
  fill('budget', 'explanation', listToText(asArray(growth.finance_board), (r) => textOf(r.name || r.note || r)));

  if (!filled(sections.kpi.content.kpis)) {
    const kpis = asArray(growth.kpi_tree).map((item) => {
      const r = asRecord(item);
      return {
        name: textOf(r.name || r.label || r.metric),
        target: textOf(r.target),
        unit: textOf(r.unit),
        formula: textOf(r.formula),
        source: textOf(r.source),
        frequency: textOf(r.frequency),
        owner: textOf(r.owner),
        alert: textOf(r.alert),
        notes: textOf(r.notes),
      };
    });
    const star = asRecord(growth.north_star);
    if (filled(star.label) && kpis.length === 0) {
      kpis.push({
        name: textOf(star.label),
        target: textOf(star.target),
        unit: textOf(star.unit),
        formula: '',
        source: textOf(star.source),
        frequency: '',
        owner: '',
        alert: '',
        notes: textOf(star.baseline) ? `Baseline: ${textOf(star.baseline)}` : '',
      });
    }
    if (kpis.some((k) => filled(k.name))) {
      sections.kpi.content.kpis = kpis;
      if (sections.kpi.status === 'empty') sections.kpi.status = 'draft';
    }
  }

  if (!already && sections.review.status === 'empty') {
    sections.review.status = 'draft';
  }

  return sections;
}

export type MarketingPlanImplGate = {
  required: boolean;
  blocking: boolean;
  workflow_status: string;
  workflow_label: string;
  plan_id: number | null;
  sections_done: number;
  sections_total: number;
  message: string | null;
};

export function evaluateImplGate(input: {
  plan_id?: number | null;
  mp_gate_required?: unknown;
  mp_workflow_status?: string | null;
  sections_done?: number;
}): MarketingPlanImplGate {
  const required = input.mp_gate_required === true || input.mp_gate_required === 't' || input.mp_gate_required === 'true';
  const status = normalizeWorkflowStatus(input.mp_workflow_status);
  const planId = input.plan_id != null && Number(input.plan_id) > 0 ? Number(input.plan_id) : null;
  const done = Number(input.sections_done ?? 0) || 0;
  if (!required || !planId) {
    return {
      required: false,
      blocking: false,
      workflow_status: status,
      workflow_label: MP_WORKFLOW_LABELS[status] ?? status,
      plan_id: planId,
      sections_done: done,
      sections_total: 10,
      message: null,
    };
  }
  if (status === 'approved') {
    return {
      required: true,
      blocking: false,
      workflow_status: status,
      workflow_label: MP_WORKFLOW_LABELS[status],
      plan_id: planId,
      sections_done: done,
      sections_total: 10,
      message: null,
    };
  }
  return {
    required: true,
    blocking: true,
    workflow_status: status,
    workflow_label: MP_WORKFLOW_LABELS[status] ?? status,
    plan_id: planId,
    sections_done: done,
    sections_total: 10,
    message:
      'Marketing Plan chưa được CEO duyệt. Hoàn thiện đủ 10 mục và chờ duyệt trước khi lập kế hoạch triển khai hoặc sinh task.',
  };
}
