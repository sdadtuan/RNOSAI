export type CampaignWriteStatus =
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'executed'
  | 'execution_failed'
  | 'withdrawn';

/** GĐ3 ChangeRequest states (spec v2.6 section 3.8). Written only when PTT_META_AGENT_CR_CORE_ENABLED is on. */
export type ChangeRequestStatus =
  | 'DRAFT'
  | 'POLICY_CHECK'
  | 'REJECTED_BY_POLICY'
  | 'PENDING_APPROVAL'
  | 'EXPIRED'
  | 'REJECTED'
  | 'APPROVED'
  | 'SCHEDULED'
  | 'ON_HOLD'
  | 'CANCELLED'
  | 'QUEUED'
  | 'EXECUTING'
  | 'SUCCESS'
  | 'PARTIAL'
  | 'FAILED'
  | 'MONITORING'
  | 'VERIFIED'
  | 'ROLLED_BACK';

/** Any value the campaign_write_requests.status CHECK accepts: legacy rows and GĐ3 rows. */
export type CampaignWriteAnyStatus = CampaignWriteStatus | ChangeRequestStatus;

export type CampaignChangeType =
  | 'daily_budget'
  | 'status'
  | 'name'
  | 'create_campaign'
  | 'create_adset'
  | 'create_ad'
  | 'update_ad_creative'
  | 'update_ad_copy';

export interface SubmitCampaignWriteBody {
  client_id: string;
  channel?: string;
  external_account_id?: string;
  external_campaign_id: string;
  external_campaign_name?: string;
  change_type?: CampaignChangeType;
  old_value?: Record<string, unknown>;
  new_value: Record<string, unknown>;
  submitted_by?: string;
}

export interface ApproveCampaignWriteBody {
  approved_by?: string;
  note?: string;
}

export interface CampaignWriteRow {
  id: string;
  client_id: string;
  channel: string;
  external_account_id: string | null;
  external_campaign_id: string;
  external_campaign_name: string | null;
  change_type: CampaignChangeType;
  old_value: Record<string, unknown>;
  new_value: Record<string, unknown>;
  status: CampaignWriteStatus;
  submitted_by: string;
  approved_by: string | null;
  approved_at: string | null;
  executed_at: string | null;
  execution_error: string | null;
  temporal_workflow_id: string | null;
  created_at: string;
}
