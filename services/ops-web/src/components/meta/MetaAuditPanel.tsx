'use client';

import { cooldownLabel, learningLabel } from '@/lib/meta/audit-display';

export interface AuditFindingView {
  code: string;
  severity: string;
  evidence: string;
  remedy: string;
}

export interface LearningView {
  externalId: string;
  status: string | null;
  cooldownUntil: string | null;
}

export function MetaAuditPanel({
  enabled,
  findings,
  learning,
}: {
  enabled: boolean;
  findings: AuditFindingView[];
  learning: LearningView[];
}) {
  if (!enabled) return null;
  return (
    <section aria-label="Audit chỉ đọc">
      <h2>Audit chiến dịch</h2>
      <p>Chỉ đọc. Không sửa gì trên Meta.</p>
      {findings.length === 0 ? <p>Chưa có phát hiện.</p> : null}
      <ul>
        {findings.map((row) => (
          <li key={`${row.code}-${row.evidence}`}>
            {row.code} {row.severity}: {row.evidence}. {row.remedy}
          </li>
        ))}
      </ul>
      <h3>Learning</h3>
      <ul>
        {learning.map((row) => (
          <li key={row.externalId}>
            {row.externalId}: {learningLabel(row.status)}. {cooldownLabel(row.cooldownUntil)}
          </li>
        ))}
      </ul>
    </section>
  );
}
