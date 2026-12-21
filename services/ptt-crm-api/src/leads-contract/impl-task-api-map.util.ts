import { formatImplPlanTimestamp } from './impl-plan-date.util';
import {
  activationSlaApprovalAnchor,
  resolveActivationDueIso,
  slaActivationIndicator,
} from './impl-task.util';

/** Map raw PG project/plan timestamps to API ISO fields + activation_sla. */
export function mapImplTaskActivationContext(
  now: Date,
  input: {
    activation_due_at?: unknown;
    tasks_activated_at?: unknown;
    baselineReviewedAt?: unknown;
    effectiveReviewedAt?: unknown;
    effectiveStatus?: string | null;
  },
): {
  activation_due_at: string | null;
  tasks_activated_at: string | null;
  activation_sla: ReturnType<typeof slaActivationIndicator>;
} {
  const baselineIso = formatImplPlanTimestamp(input.baselineReviewedAt);
  const effectiveIso =
    input.effectiveStatus === 'approved' && input.effectiveReviewedAt != null
      ? formatImplPlanTimestamp(input.effectiveReviewedAt)
      : null;
  const approvalAnchor = activationSlaApprovalAnchor(baselineIso, effectiveIso);
  const storedDueIso = formatImplPlanTimestamp(input.activation_due_at);
  const tasksActivatedIso = formatImplPlanTimestamp(input.tasks_activated_at);
  const activationDueIso = resolveActivationDueIso(storedDueIso, approvalAnchor);
  const activationSla = slaActivationIndicator(now, activationDueIso, tasksActivatedIso);
  return {
    activation_due_at: activationDueIso ?? storedDueIso,
    tasks_activated_at: tasksActivatedIso,
    activation_sla: activationSla,
  };
}

export function mapImplTaskLogRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    task_id: Number(row.task_id),
    staff_id: row.staff_id != null ? Number(row.staff_id) : null,
    log_type: String(row.log_type ?? ''),
    hours: row.hours != null ? Number(row.hours) : null,
    note: row.note != null ? String(row.note) : null,
    url: row.url != null ? String(row.url) : null,
    file_name: row.file_name != null ? String(row.file_name) : null,
    file_path: row.file_path != null ? String(row.file_path) : null,
    staff_name: row.staff_name != null ? String(row.staff_name) : null,
    created_at: formatImplPlanTimestamp(row.created_at) ?? '',
  };
}

export function mapImplTaskSubmissionRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    task_id: Number(row.task_id),
    version_no: Number(row.version_no),
    submitted_by: row.submitted_by != null ? Number(row.submitted_by) : null,
    submitted_at: formatImplPlanTimestamp(row.submitted_at),
    evidence_note: row.evidence_note != null ? String(row.evidence_note) : null,
    evidence_links: asStringList(row.evidence_links),
    attachments: asObjectList(row.attachments),
    review_due_at: formatImplPlanTimestamp(row.review_due_at),
    review_status: String(row.review_status ?? ''),
    reviewed_by: row.reviewed_by != null ? Number(row.reviewed_by) : null,
    reviewed_at: formatImplPlanTimestamp(row.reviewed_at),
    return_reason: row.return_reason != null ? String(row.return_reason) : null,
    review_overdue_warned_at: formatImplPlanTimestamp(row.review_overdue_warned_at),
  };
}

function asJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function asStringList(value: unknown): string[] {
  const parsed = asJson(value);
  const list = Array.isArray(parsed) ? parsed : [];
  return list.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function asObjectList(value: unknown): Array<{ name: string; mime: string | null }> {
  const parsed = asJson(value);
  const list = Array.isArray(parsed) ? parsed : [];
  return list.map((item) => {
    const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    return {
      name: row.name != null ? String(row.name) : 'file',
      mime: row.mime != null ? String(row.mime) : null,
    };
  });
}