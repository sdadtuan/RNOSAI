import type { SalesDiscoveryBrief } from '../intake/sales-discovery.util';
import type { SolutionAiPacked } from '../leads-funnel/solution-ai-draft.util';
import type { LeadSlaSettingsPayload } from '../lead-sla-settings/lead-sla-settings.defaults';
import type { CampaignKpiTargets } from '../service-lifecycle/campaign-kpi.util';
import type { WorkPlanStaffRef } from './marketing-plan-impl-tasks.util';

export type MpLeadPrefillQuoteLine = {
  item_code: string;
  title: string;
  group_code: string;
  group_name: string;
  qty: number;
  hours: number;
  staff_id: number | null;
  amount_vnd: number;
  included: boolean;
};

export type MpLeadPrefillContract = {
  title: string;
  status: string;
  amount_vnd: number;
  signed_on: string;
  starts_on: string;
  ends_on: string;
  service_slug: string;
};

export type MpLeadPrefillImplRow = {
  item_code: string;
  title: string;
  group_code: string;
  group_name: string;
  planned_hours: number | null;
  deadline: string;
  assignee_staff_id: number | null;
  source: string;
};

export type MarketingPlanLeadPrefillPack = {
  lead_id: number;
  brief: SalesDiscoveryBrief | null;
  solution: SolutionAiPacked | null;
  client_brief: Record<string, unknown>;
  quote_lines: MpLeadPrefillQuoteLine[];
  quote_total_vnd: number;
  quote_group_names: string[];
  contract: MpLeadPrefillContract | null;
  impl_rows: MpLeadPrefillImplRow[];
  campaign_kpi: CampaignKpiTargets | null;
  sla: LeadSlaSettingsPayload | null;
  staff: WorkPlanStaffRef[];
};

export type MpLeadPrefillFillLog = { section: string; field: string; source: string };