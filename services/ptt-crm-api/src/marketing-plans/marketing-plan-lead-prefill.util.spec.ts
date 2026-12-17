import { emptySalesDiscoveryBrief } from '../intake/sales-discovery.util';
import { packSolutionAi } from '../leads-funnel/solution-ai-draft.util';
import { defaultLeadSlaSettingsPayload } from '../lead-sla-settings/lead-sla-settings.defaults';
import { emptySections, seedSectionsFromPlan, sectionFieldFilled, validateSectionsForSubmit } from './marketing-plan-sections.util';
import { enrichMarketingPlanSectionsFromLead, kpiRowsFromSolutionObjectives } from './marketing-plan-lead-prefill.util';
import type { MarketingPlanLeadPrefillPack } from './marketing-plan-lead-prefill.types';

function basePack(overrides: Partial<MarketingPlanLeadPrefillPack> = {}): MarketingPlanLeadPrefillPack {
  return {
    lead_id: 900000187,
    brief: { ...emptySalesDiscoveryBrief(), company_name: 'Acme', marketing_goal: 'Tăng lead', region: 'HCM', channels: ['facebook', 'google'] },
    solution: packSolutionAi({
      status: 'ready',
      source: 'llm',
      sections: {
        executive_summary: '',
        client_context: 'Bối cảnh KH',
        objectives: 'Mục tiêu AI',
        strategy: 'Chiến lược omnichannel',
        channel_plan: 'Facebook ads',
        timeline: 'T1: setup\nT2: scale',
        budget: '58% FB / 42% Google',
        team: '',
        risks: 'Ngân sách',
        next_steps: '',
      },
    }),
    client_brief: { audience: 'SMB', competitors: 'Đối thủ A' },
    quote_lines: [
      {
        item_code: 'BOT-001',
        title: 'AI Chatbot',
        group_code: 'BOT',
        group_name: 'AI Chatbot',
        qty: 1,
        hours: 20,
        staff_id: 1,
        amount_vnd: 5_000_000,
        included: true,
      },
    ],
    quote_total_vnd: 5_000_000,
    quote_group_names: ['AI Chatbot'],
    contract: { title: 'HD Acme', status: 'active', amount_vnd: 0, signed_on: '2026-01-01', starts_on: '', ends_on: '', service_slug: 'meta-lead-gen' },
    impl_rows: [],
    campaign_kpi: null,
    sla: defaultLeadSlaSettingsPayload(),
    staff: [{ id: 1, name: 'Tester' }],
    ...overrides,
  };
}

describe('enrichMarketingPlanSectionsFromLead', () => {
  it('fills empty workspace fields from lead pack', () => {
    const plan = { mp_sections_json: {}, lead_id: 900000187 };
    const seeded = seedSectionsFromPlan(plan);
    const { sections, filled } = enrichMarketingPlanSectionsFromLead(seeded, basePack());
    expect(filled.length).toBeGreaterThan(5);
    expect(sectionFieldFilled(sections.brief.content.goals)).toBe(true);
    expect(sectionFieldFilled(sections.brief.content.scope)).toBe(true);
    expect(sectionFieldFilled(sections.research.content.market)).toBe(true);
    expect(sectionFieldFilled(sections.crm_conversion.content.sla)).toBe(true);
    expect(validateSectionsForSubmit(sections).filter((m) => m.field !== 'submission_notes').length).toBeLessThan(
      validateSectionsForSubmit(seeded).filter((m) => m.field !== 'submission_notes').length,
    );
  });

  it('never overwrites existing user content', () => {
    const sections = emptySections();
    sections.brief.content.goals_overall = '312313123';
    sections.brief.content.goals = '312313123';
    sections.brief.status = 'done';
    const { sections: next, filled } = enrichMarketingPlanSectionsFromLead(sections, basePack());
    expect(next.brief.content.goals_overall).toBe('312313123');
    expect(next.brief.content.goals).toBe('312313123');
    expect(filled.some((f) => f.field === 'goals_overall' || f.field === 'goals')).toBe(false);
  });

  it('parses KPI rows from markdown table in Solution objectives', () => {
    const objectives = [
      '| Chỉ số | Định nghĩa | Công cụ | Nhịp |',
      '|--------|------------|---------|------|',
      '| Tin nhắn thành lịch hẹn | Tỷ lệ chuyển đổi tin → lịch | CRM | Tuần |',
    ].join('\n');
    const rows = kpiRowsFromSolutionObjectives(objectives);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0].name).toBe('Tin nhắn thành lịch hẹn');
    expect(rows[0].target).toContain('chuyển đổi');
    const pack = basePack();
    const baseSol = pack.solution!;
    const packWithTable = basePack({
      solution: packSolutionAi({
        status: baseSol.status,
        source: baseSol.source,
        sections: { ...baseSol.sections, objectives },
      }),
    });
    const seeded = seedSectionsFromPlan({ mp_sections_json: {} });
    const { sections } = enrichMarketingPlanSectionsFromLead(seeded, packWithTable);
    const kpis = sections.kpi.content.kpis as Array<{ name: string }>;
    expect(kpis.some((k) => k.name === 'Tin nhắn thành lịch hẹn')).toBe(true);
  });

  it('prefers impl rows for work_plan when present', () => {
    const seeded = seedSectionsFromPlan({ mp_sections_json: {} });
    const pack = basePack({
      impl_rows: [
        {
          item_code: 'SEO-001',
          title: 'Audit SEO',
          group_code: 'SEO',
          group_name: 'SEO',
          planned_hours: 8,
          deadline: '2026-03-01',
          assignee_staff_id: 1,
          source: 'quote',
        },
      ],
    });
    const { sections } = enrichMarketingPlanSectionsFromLead(seeded, pack);
    const items = sections.work_plan.content.items as unknown[];
    expect(items.length).toBe(1);
    expect((items[0] as { title: string }).title).toBe('Audit SEO');
  });
});