import {
  budgetLabel,
  channelLabels,
  DISCOVERY_CHANNEL_OPTIONS,
  DISCOVERY_INDUSTRY_FALLBACK,
  optionLabel,
  timelineLabel,
  type SalesDiscoveryBrief,
} from '../intake/sales-discovery.util';
import {
  CAMPAIGN_KPI_METRIC_KEYS,
  CAMPAIGN_KPI_METRIC_LABELS,
  type CampaignKpiTargets,
} from '../service-lifecycle/campaign-kpi.util';
import type { LeadSlaSettingsPayload } from '../lead-sla-settings/lead-sla-settings.defaults';
import { normalizeWorkPlanItems, type WorkPlanStaffRef } from './marketing-plan-impl-tasks.util';
import {
  MP_SECTION_KEYS,
  sectionFieldFilled,
  type MpSectionKey,
  type MpSectionsMap,
} from './marketing-plan-sections.util';
import type { MarketingPlanLeadPrefillPack, MpLeadPrefillFillLog, MpLeadPrefillQuoteLine } from './marketing-plan-lead-prefill.types';

function textOf(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function joinParts(parts: unknown[], sep = '\n'): string {
  return parts.map((p) => textOf(p).trim()).filter(Boolean).join(sep);
}

function bumpStatus(sections: MpSectionsMap, key: MpSectionKey): void {
  if (sections[key].status === 'empty') sections[key].status = 'draft';
}

function setTextField(
  sections: MpSectionsMap,
  key: MpSectionKey,
  field: string,
  value: string,
  source: string,
  log: MpLeadPrefillFillLog[],
): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  if (sectionFieldFilled(sections[key].content[field])) return;
  sections[key].content[field] = trimmed;
  bumpStatus(sections, key);
  log.push({ section: key, field, source });
}

function setMirrorTextFields(
  sections: MpSectionsMap,
  key: MpSectionKey,
  fields: string[],
  value: string,
  source: string,
  log: MpLeadPrefillFillLog[],
): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  const anyFilled = fields.some((f) => sectionFieldFilled(sections[key].content[f]));
  if (anyFilled) return;
  for (const field of fields) {
    sections[key].content[field] = trimmed;
    log.push({ section: key, field, source });
  }
  bumpStatus(sections, key);
}

function industryLabel(code: string): string {
  return optionLabel(DISCOVERY_INDUSTRY_FALLBACK, code);
}

function channelLabel(code: string): string {
  return optionLabel(DISCOVERY_CHANNEL_OPTIONS, code);
}

export function formatLeadSlaParagraph(sla: LeadSlaSettingsPayload | null): string {
  if (!sla) return '';
  const channels = (sla.fr1_channels ?? []).map((c) => String(c)).join(', ');
  const wh = sla.working_hours;
  const days = `T${(wh?.days ?? []).join(', T')}`;
  const case1a = sla.case_1a?.meeting_book_max_working_days;
  const lines = [
    `Phản hồi Lead lần đầu (FR1): trong ${sla.fr1_hours} giờ làm việc qua ${channels || 'kênh đã cấu hình'}.`,
    `Giờ làm việc: ${wh?.start ?? '08:30'}–${wh?.end ?? '18:30'} (${sla.timezone ?? 'Asia/Saigon'}), ${days}.`,
  ];
  if (case1a != null && case1a > 0) {
    lines.push(`Case 1a: đặt lịch hẹn tối đa trong ${case1a} ngày làm việc.`);
  }
  return lines.join('\n');
}

function scopeFromPack(pack: MarketingPlanLeadPrefillPack, brief: SalesDiscoveryBrief | null): string {
  const groups = pack.quote_group_names.filter(Boolean);
  const lineTitles = pack.quote_lines.filter((l) => l.included).map((l) => l.title).filter(Boolean);
  const fromQuote = [...new Set([...groups, ...lineTitles])].map((s) => `- ${s}`).join('\n');
  const contract = pack.contract?.title?.trim() || pack.contract?.service_slug?.trim() || '';
  const fromBrief = joinParts(
    [
      brief?.flagship_product,
      brief?.priority_product,
      brief?.services?.length ? brief.services.join(', ') : '',
    ],
    '\n',
  );
  return joinParts([contract && `Hợp đồng/dịch vụ: ${contract}`, fromQuote, fromBrief], '\n');
}

function contactsBlock(brief: SalesDiscoveryBrief): string {
  const rows = [
    brief.contact_name && `Người liên hệ: ${brief.contact_name}`,
    brief.job_title && `Chức danh: ${brief.job_title}`,
    brief.phone && `Điện thoại: ${brief.phone}`,
    brief.email && `Email: ${brief.email}`,
  ].filter(Boolean);
  return rows.join('\n');
}

function insightsFromBrief(brief: SalesDiscoveryBrief): string {
  return joinParts(
    [
      brief.biggest_problem && `Vấn đề lớn nhất: ${brief.biggest_problem}`,
      brief.current_results && `Kết quả hiện tại: ${brief.current_results}`,
      brief.difficulties && `Khó khăn: ${brief.difficulties}`,
    ],
    '\n',
  );
}

function phasesAreDefaultEmpty(phases: unknown): boolean {
  const arr = asArray(phases);
  if (!arr.length) return true;
  return !arr.some((p) => sectionFieldFilled(asRecord(p).milestones));
}

function parseTimelinePhases(timeline: string): Array<{ key: string; milestones: string }> | null {
  const text = timeline.trim();
  if (!text) return null;
  const chunks = text.split(/(?=T\d|T\s*\d|Tháng\s*\d|Giai đoạn)/i).map((c) => c.trim()).filter(Boolean);
  const keys = ['T1', 'T2–T3', 'T4–T6'];
  if (chunks.length >= 2) {
    return keys.map((key, i) => ({ key, milestones: chunks[i] ?? '' })).filter((p) => p.milestones);
  }
  if (text.length > 40) {
    const third = Math.ceil(text.length / 3);
    return [
      { key: 'T1', milestones: text.slice(0, third) },
      { key: 'T2–T3', milestones: text.slice(third, third * 2) },
      { key: 'T4–T6', milestones: text.slice(third * 2) },
    ];
  }
  return [{ key: 'T1', milestones: text }];
}

function kpiRowsFromCampaign(targets: CampaignKpiTargets): Array<Record<string, string>> {
  const rows: Array<Record<string, string>> = [];
  if (targets.goal.trim()) {
    rows.push({ name: 'Mục tiêu truyền thông', target: targets.goal, unit: '', source: 'Estimated KPI' });
  }
  for (const key of CAMPAIGN_KPI_METRIC_KEYS) {
    const val = targets[key];
    if (val == null) continue;
    rows.push({
      name: CAMPAIGN_KPI_METRIC_LABELS[key],
      target: String(val),
      unit: key === 'ctr' ? '%' : '',
      source: 'Estimated KPI',
    });
  }
  return rows;
}

function isMarkdownTableSeparator(line: string): boolean {
  const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
  if (!cells.length) return /^[\s\-:|]+$/.test(line) && line.includes('-');
  return cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isKpiTableHeader(cells: string[]): boolean {
  const joined = cells.join(' ').toLowerCase();
  return (
    joined.includes('chỉ số') ||
    joined.includes('định nghĩa') ||
    (joined.includes('metric') && joined.includes('definition'))
  );
}

export function kpiRowsFromSolutionObjectives(text: string): Array<Record<string, string>> {
  const rows: Array<Record<string, string>> = [];
  let tableHeaderSkipped = false;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.includes('|')) {
      if (isMarkdownTableSeparator(trimmed)) continue;
      const pipe = trimmed.split('|').map((c) => c.trim()).filter((c) => c.length > 0);
      if (pipe.length < 2) continue;
      if (!tableHeaderSkipped && isKpiTableHeader(pipe)) {
        tableHeaderSkipped = true;
        continue;
      }
      rows.push({ name: pipe[0], target: pipe[1], unit: pipe[2] ?? '', source: 'Solution AI' });
      continue;
    }
    if (trimmed.startsWith('---')) continue;
    const m = trimmed.match(/^[-*•]?\s*(.+?)[:\u2013\-–]\s*(.+)$/);
    if (m) rows.push({ name: m[1].trim(), target: m[2].trim(), unit: '', source: 'Solution AI' });
  }
  return rows.filter((r) => sectionFieldFilled(r.name) && !isKpiTableHeader([r.name, r.target]));
}

function workItemsFromQuote(lines: MpLeadPrefillQuoteLine[], staff: WorkPlanStaffRef[]) {
  const included = lines.filter((l) => l.included && (l.title || l.item_code));
  const raw = included.map((l) => ({
    title: l.title || l.item_code,
    item_code: l.item_code,
    group_code: l.group_code,
    group_name: l.group_name,
    qty: l.qty,
    planned_hours: l.hours > 0 ? l.hours : null,
    assignee_staff_id: l.staff_id,
  }));
  return normalizeWorkPlanItems(raw, staff);
}

function workItemsFromImpl(pack: MarketingPlanLeadPrefillPack, staff: WorkPlanStaffRef[]) {
  const raw = pack.impl_rows.map((r) => ({
    title: r.title || r.item_code,
    item_code: r.item_code,
    group_code: r.group_code,
    group_name: r.group_name,
    planned_hours: r.planned_hours,
    assignee_staff_id: r.assignee_staff_id,
    deadline: r.deadline,
  }));
  return normalizeWorkPlanItems(raw, staff);
}

function formatVnd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  return `${Math.round(n).toLocaleString('vi-VN')} đ`;
}

function periodFromPack(pack: MarketingPlanLeadPrefillPack, brief: SalesDiscoveryBrief | null): string {
  const c = pack.contract;
  if (c?.starts_on && c?.ends_on) return `${c.starts_on} – ${c.ends_on}`;
  if (c?.signed_on) return `Ký: ${c.signed_on}`;
  if (brief?.timeline_band) return timelineLabel(brief.timeline_band);
  return '';
}

function defaultFunnelText(): string {
  return ['Lead mới', 'Liên hệ / qualify', 'Đặt lịch hẹn', 'Chốt / hợp đồng'].map((s) => `- ${s}`).join('\n');
}

export function enrichMarketingPlanSectionsFromLead(
  sectionsIn: MpSectionsMap,
  pack: MarketingPlanLeadPrefillPack,
): { sections: MpSectionsMap; filled: MpLeadPrefillFillLog[] } {
  const sections = JSON.parse(JSON.stringify(sectionsIn)) as MpSectionsMap;
  const log: MpLeadPrefillFillLog[] = [];
  const brief = pack.brief;
  const sol = pack.solution?.sections;
  const clientBrief = pack.client_brief;

  if (brief) {
    const goalText = brief.marketing_goal.trim();
    if (goalText) {
      setMirrorTextFields(sections, 'brief', ['goals', 'goals_overall'], goalText, 'Sales Brief marketing_goal', log);
    } else if (sol?.objectives?.trim() && !sectionFieldFilled(sections.brief.content.goals)) {
      setMirrorTextFields(sections, 'brief', ['goals', 'goals_overall'], sol.objectives.trim(), 'Solution objectives', log);
    }

    const scopeText = scopeFromPack(pack, brief);
    if (scopeText) {
      setMirrorTextFields(
        sections,
        'brief',
        ['scope', 'scope_contract', 'scope_detail'],
        scopeText,
        'Quote/Brief scope',
        log,
      );
    }

    const project =
      pack.contract?.title?.trim() ||
      brief.company_name.trim() ||
      textOf(clientBrief.company_name).trim();
    setTextField(sections, 'brief', 'project_name', project, 'Contract/Brief', log);

    const pkg =
      pack.contract?.service_slug?.trim() ||
      pack.quote_group_names.join(', ') ||
      brief.services.join(', ');
    setTextField(sections, 'brief', 'package', pkg, 'Contract/Quote groups', log);
    setTextField(sections, 'brief', 'period', periodFromPack(pack, brief), 'Contract/Brief timeline', log);
    setTextField(sections, 'brief', 'area', brief.region, 'Sales Brief region', log);
    setTextField(sections, 'brief', 'contacts', contactsBlock(brief), 'Sales Brief contacts', log);
    const solutions =
      pack.quote_group_names.join(', ') || brief.services.join(', ') || brief.flagship_product;
    setTextField(sections, 'brief', 'solutions', solutions, 'Quote/Brief services', log);
  } else if (pack.contract) {
    const scopeText = scopeFromPack(pack, null);
    if (scopeText) {
      setMirrorTextFields(sections, 'brief', ['scope', 'scope_contract', 'scope_detail'], scopeText, 'Contract/Quote', log);
    }
    setTextField(sections, 'brief', 'project_name', pack.contract.title, 'Contract', log);
    setTextField(sections, 'brief', 'package', pack.contract.service_slug, 'Contract service', log);
    setTextField(sections, 'brief', 'period', periodFromPack(pack, null), 'Contract dates', log);
  }

  if (brief) {
    const market = joinParts(
      [
        brief.industry && industryLabel(brief.industry),
        brief.region,
        brief.flagship_product,
        brief.target_customers,
      ],
      ' · ',
    );
    setTextField(
      sections,
      'research',
      'market',
      market || sol?.client_context?.trim() || textOf(clientBrief.audience),
      'Brief/Solution/client_brief',
      log,
    );
    setTextField(sections, 'research', 'segments', brief.target_customers, 'Sales Brief', log);
    setTextField(sections, 'research', 'personas', textOf(clientBrief.audience) || brief.target_customers, 'Brief audience', log);
    setTextField(
      sections,
      'research',
      'insights',
      insightsFromBrief(brief) || sol?.client_context?.trim() || sol?.executive_summary?.trim() || '',
      'Brief/Solution',
      log,
    );
    setTextField(sections, 'research', 'competitors', textOf(clientBrief.competitors), 'client_brief', log);
    setTextField(sections, 'research', 'opportunities', brief.difficulties, 'Sales Brief difficulties', log);
    setTextField(sections, 'research', 'threats', brief.biggest_problem, 'Sales Brief problem', log);
    setTextField(
      sections,
      'research',
      'conclusion',
      insightsFromBrief(brief) || sol?.executive_summary?.trim() || '',
      'Brief/Solution',
      log,
    );

    if (!sectionFieldFilled(sections.research.content.channel_audits) && brief.channels.length) {
      const audits = brief.channels
        .filter((c) => c && c !== 'none')
        .map((c) => ({ channel: channelLabel(c), status: 'Audit', notes: '' }));
      if (audits.length) {
        sections.research.content.channel_audits = audits;
        bumpStatus(sections, 'research');
        log.push({ section: 'research', field: 'channel_audits', source: 'Sales Brief channels' });
      }
    }
  } else if (sol) {
    setTextField(sections, 'research', 'market', sol.client_context, 'Solution client_context', log);
    setTextField(sections, 'research', 'insights', sol.executive_summary, 'Solution executive_summary', log);
  }

  const direction = sol?.strategy?.trim() || sol?.executive_summary?.trim() || '';
  setTextField(sections, 'strategy', 'direction', direction, 'Solution strategy', log);
  setTextField(
    sections,
    'strategy',
    'positioning',
    sol?.strategy?.trim() || brief?.marketing_goal?.trim() || '',
    'Solution/Brief',
    log,
  );
  setTextField(sections, 'strategy', 'message', sol?.strategy?.trim() || brief?.marketing_goal?.trim() || '', 'Solution/Brief', log);
  setTextField(sections, 'strategy', 'risks', sol?.risks?.trim() || '', 'Solution risks', log);

  if (phasesAreDefaultEmpty(sections.strategy.content.phases) && sol?.timeline?.trim()) {
    const parsed = parseTimelinePhases(sol.timeline);
    if (parsed?.length) {
      sections.strategy.content.phases = parsed.map((p) => ({
        key: p.key,
        milestones: p.milestones,
        conditions: '',
        budget_estimate: '',
      }));
      bumpStatus(sections, 'strategy');
      log.push({ section: 'strategy', field: 'phases', source: 'Solution timeline' });
    }
  }

  const channelRoles = joinParts([sol?.channel_plan?.trim(), brief ? channelLabels(brief.channels) : ''], '\n\n');
  setTextField(sections, 'strategy', 'channel_roles', channelRoles, 'Solution/Brief channels', log);

  const pillars = pack.quote_group_names.join('\n') || sol?.channel_plan?.split('\n').slice(0, 5).join('\n') || '';
  setTextField(sections, 'content', 'pillars', pillars, 'Quote groups/Solution', log);

  if (!sectionFieldFilled(sections.content.content.topics)) {
    const topics = pack.quote_lines
      .filter((l) => l.included && l.title)
      .map((l) => ({
        name: l.title,
        pillar: l.group_name || l.group_code,
        channel: '',
        format: '',
        brief: '',
      }));
    if (topics.length) {
      sections.content.content.topics = topics;
      bumpStatus(sections, 'content');
      log.push({ section: 'content', field: 'topics', source: 'Quote lines' });
    }
  }

  const mediaChannels = joinParts(
    [brief ? channelLabels(brief.channels) : '', sol?.channel_plan?.trim(), sol?.budget?.trim()],
    '\n\n',
  );
  setTextField(sections, 'media', 'channels', mediaChannels, 'Brief/Solution', log);
  setTextField(sections, 'media', 'monthly_budgets', sol?.budget?.trim() || budgetLabel(brief?.budget_band ?? ''), 'Solution/Brief budget', log);

  if (!sectionFieldFilled(sections.media.content.monthly_budget_rows) && pack.quote_total_vnd > 0) {
    sections.media.content.monthly_budget_rows = [
      { label: 'Tổng báo giá (ước tính)', amount_vnd: pack.quote_total_vnd, channel: 'Tổng' },
    ];
    bumpStatus(sections, 'media');
    log.push({ section: 'media', field: 'monthly_budget_rows', source: 'Quote total' });
  }

  setTextField(sections, 'crm_conversion', 'sla', formatLeadSlaParagraph(pack.sla), 'Admin Lead SLA', log);

  if (!sectionFieldFilled(sections.crm_conversion.content.funnel)) {
    const funnelText = sol?.objectives?.trim() || defaultFunnelText();
    sections.crm_conversion.content.funnel = funnelText;
    bumpStatus(sections, 'crm_conversion');
    log.push({ section: 'crm_conversion', field: 'funnel', source: sol?.objectives ? 'Solution objectives' : 'SLA default' });
  }

  if (!sectionFieldFilled(sections.work_plan.content.items)) {
    const items =
      pack.impl_rows.length > 0
        ? workItemsFromImpl(pack, pack.staff)
        : workItemsFromQuote(pack.quote_lines, pack.staff);
    if (items.length) {
      sections.work_plan.content.items = items;
      bumpStatus(sections, 'work_plan');
      log.push({
        section: 'work_plan',
        field: 'items',
        source: pack.impl_rows.length ? 'Triển Khai plan' : 'Quote lines',
      });
    }
  }

  const budgetParts: string[] = [];
  if (pack.quote_total_vnd > 0) budgetParts.push(`Tổng báo giá (included): ${formatVnd(pack.quote_total_vnd)}`);
  if (pack.contract && pack.contract.amount_vnd > 0) {
    budgetParts.push(`Giá trị hợp đồng: ${formatVnd(pack.contract.amount_vnd)}`);
  }
  if (sol?.budget?.trim()) budgetParts.push(sol.budget.trim());
  const budgetExplain = budgetParts.join('\n');
  setTextField(sections, 'budget', 'explanation', budgetExplain, 'Quote/contract/Solution', log);
  setTextField(sections, 'budget', 'ads_inherited', budgetExplain, 'Quote/contract/Solution', log);

  if (!sectionFieldFilled(sections.budget.content.resources) && pack.quote_lines.some((l) => l.included)) {
    const byGroup = new Map<string, { hours: number; amount: number }>();
    for (const line of pack.quote_lines.filter((l) => l.included)) {
      const key = line.group_name || line.group_code || 'Khác';
      const cur = byGroup.get(key) ?? { hours: 0, amount: 0 };
      cur.hours += line.hours * line.qty;
      cur.amount += line.amount_vnd;
      byGroup.set(key, cur);
    }
    const resources = [...byGroup.entries()].map(([name, v]) => ({
      name,
      hours: String(v.hours || ''),
      amount: v.amount > 0 ? formatVnd(v.amount) : '',
    }));
    if (resources.length) {
      sections.budget.content.resources = resources;
      bumpStatus(sections, 'budget');
      log.push({ section: 'budget', field: 'resources', source: 'Quote groups' });
    }
  }

  if (!sectionFieldFilled(sections.kpi.content.kpis)) {
    let kpis: Array<Record<string, string>> = [];
    if (pack.campaign_kpi) kpis = kpiRowsFromCampaign(pack.campaign_kpi);
    if (!kpis.length && sol?.objectives?.trim()) kpis = kpiRowsFromSolutionObjectives(sol.objectives);
    if (kpis.length) {
      sections.kpi.content.kpis = kpis;
      bumpStatus(sections, 'kpi');
      log.push({ section: 'kpi', field: 'kpis', source: pack.campaign_kpi ? 'Estimated KPI' : 'Solution objectives' });
    }
  }

  for (const key of MP_SECTION_KEYS) {
    if (key === 'review') continue;
    void sections[key];
  }

  return { sections, filled: log };
}