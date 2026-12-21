import { CHANGES_NOTE } from '../lib/portal/meta-changes';

export function PortalAgentSummaryCounts({ counts }: { counts: { accepted: number; pending: number } }) {
  return (
    <div className="card">
      <h2>Tháng này</h2>
      <p data-testid="portal-agent-summary-counts">
        Đề xuất đã duyệt và làm: <b>{counts.accepted}</b> · Đang xem xét: <b>{counts.pending}</b>
      </p>
      <p className="muted" data-testid="portal-agent-summary-note">
        {CHANGES_NOTE}
      </p>
    </div>
  );
}
