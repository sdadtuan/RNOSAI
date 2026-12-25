import type { PortalApproval } from '@/lib/portal/content-approvals';

export function PortalContentApprovalDetail({
  detail,
  previews,
}: {
  detail: PortalApproval;
  previews?: Record<string, string>;
}) {
  return (
    <section data-testid="portal-content-approval-detail">
      <p>{detail.caption}</p>
      {detail.script ? <p>{detail.script}</p> : null}
      <p>{(detail.hashtags ?? []).join(' ')}</p>
      <p>{detail.cta}</p>
      <p>{detail.channel} · {detail.planned_at}</p>
      {detail.ai_disclosure_required ? <p>Nội dung có gắn nhãn AI</p> : null}
      {detail.illustration_note ? <p>{detail.illustration_note}</p> : null}
      {detail.expedited ? <p>Duyệt khẩn{detail.total_due_at ? ` · ${detail.total_due_at}` : ''}</p> : null}
      <ul>
        {(detail.assets ?? []).map((asset) => (
          <li key={asset.id}>
            {previews?.[asset.id] ? <img alt="" src={previews[asset.id]} /> : <span>{asset.mime}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
