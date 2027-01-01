/** Full monthly SEO report snapshot. Every figure comes from a shared CRM reader. */

export const FULL_REPORT_SCHEMA_VERSION = 1;

export type ReportValueStatus = 'ok' | 'missing';

export interface ReportManualMark {
  label: 'nhập tay';
  enteredBy: string;
  enteredAt: string;
}

export interface ReportValue {
  key: string;
  label: string;
  value: number | string | null;
  display: string;
  sourceScreen: string;
  sourceRoute: string;
  sourceTable: string;
  sourceRecord: string | null;
  period: string;
  actualRange: string | null;
  updatedAt: string | null;
  manual: ReportManualMark | null;
  status: ReportValueStatus;
  reason: string | null;
}

export interface SnapshotSource {
  key: string;
  screen: string;
  route: string;
  table: string;
  period: string;
  actualRange: string | null;
  updatedAt: string | null;
  status: string;
  reason: string | null;
  payload: unknown;
}

export interface FullReportSnapshot {
  schemaVersion: number;
  customerId: string;
  customerName: string | null;
  period: string;
  periodStart: string;
  periodEnd: string;
  timezone: 'Asia/Saigon';
  closedAt: string;
  sources: SnapshotSource[];
  values: ReportValue[];
  narrative: {
    status: 'approved' | 'missing';
    label: string | null;
    text: string | null;
    reason: string | null;
    unverified: string[];
  };
  indexRate: {
    rate: number | null;
    complete: boolean;
    label: string | null;
    reason: string | null;
    display: string;
  };
  contentQuality: {
    score: number | null;
    pages: number | null;
    reason: string | null;
  };
  health: {
    score: number | null;
    existing: number | null;
    content: number | null;
    note: string | null;
    weights: { existing: number; content: number };
  };
  acceptance: Array<{
    id: string;
    url: string;
    checkItem: string;
    passed: boolean;
    note: string;
    checkedBy: string;
    checkedAt: string;
  }>;
}

export interface SnapshotVersionRow {
  id: string;
  customerId: string;
  period: string;
  version: number;
  schemaVersion: number;
  data: FullReportSnapshot;
  dataHash: string;
  status: 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'superseded';
  createdBy: string;
  createdAt: string;
  submittedBy: string | null;
  submittedAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
  rejectReason: string | null;
  withdrawnBy: string | null;
  withdrawnAt: string | null;
  withdrawReason: string | null;
}

export function missingDisplay(reason: string): string {
  const clean = reason.replace(/^Chưa có dữ liệu\.\s*Lý do:\s*/i, '').replace(/\.$/, '');
  return `Chưa có dữ liệu. Lý do: ${clean}.`;
}
