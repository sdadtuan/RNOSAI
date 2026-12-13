'use client';

import type { ReactNode } from 'react';
import { severityGroupOf, severityLabel, statusClass, statusLabel, workflowName } from '@/lib/seo/vi-format';
import type { SeverityGroup } from '@/lib/seo-agent-contract';

export function SeverityBadge({ severity, group }: { severity?: string | null; group?: SeverityGroup | null }) {
  const name = group ?? severityGroupOf(severity);
  return <span className={`sev ${name}`} data-sa={`sev-${name}`}><i />{severityLabel(name)}</span>;
}

export function StatusChip({ status }: { status: string | null | undefined }) {
  return <span className={`st ${statusClass(status)}`} data-sa="status">{statusLabel(status)}</span>;
}

export function WorkflowBadge({ code }: { code: string | null | undefined }) {
  if (!code) return <span>—</span>;
  return <span className="wf" data-sa="workflow" title={workflowName(code)}>{code}</span>;
}

export function NoteSafe({ children }: { children: ReactNode }) {
  return <div className="note-safe"><span>ℹ</span><span>{children}</span></div>;
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="empty-state" data-sa="empty">{children}</div>;
}

export function ErrorCard({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="error-card" role="alert" aria-live="polite">
      <p>{message}</p>
      {onRetry ? <button type="button" className="btn btn-secondary sm" onClick={onRetry}>Thử lại</button> : null}
    </div>
  );
}

export function SkeletonRows({ count = 6 }: { count?: number }) {
  return (
    <div aria-hidden="true">
      {Array.from({ length: count }, (_, index) => <div key={index} className="skel" style={{ marginBottom: 8 }} />)}
    </div>
  );
}
