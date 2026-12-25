import type { ApprovalCycle, ExportPackage } from '@/lib/meta-agent/content-approval';
import { complianceRuleCodes, packageText } from '@/lib/meta-agent/content-approval';

export function ContentApprovalDetail({
  detail,
  pack,
  previews,
}: {
  detail: ApprovalCycle;
  caps?: string[];
  pack?: ExportPackage | null;
  previews?: Record<string, string>;
}) {
  const snapshot = detail.snapshot ?? {};
  const text = pack ? packageText(pack) : '';
  return (
    <section data-testid="content-approval-detail">
      <p>{detail.level} · {detail.state}</p>
      <p>{snapshot.caption}</p>
      {snapshot.script ? <p>{snapshot.script}</p> : null}
      <p>{(snapshot.hashtags ?? []).join(' ')}</p>
      <p>{snapshot.cta}</p>
      <p>{snapshot.channel} · {snapshot.planned_at}</p>
      {snapshot.format ? <p>{snapshot.format}</p> : null}
      {detail.variant_id ? <p>Biến thể {detail.variant_id}</p> : null}
      <p>{(detail.level_reasons ?? []).join(', ')}</p>
      <p>{detail.compliance?.verdict ?? ''}</p>
      {complianceRuleCodes(detail.compliance?.results).map((code) => (
        <p key={code}>{code}</p>
      ))}
      {snapshot.ai_disclosure_required ? <p>Cần khai báo AI</p> : null}
      {snapshot.illustration_note ? <p>{snapshot.illustration_note}</p> : null}
      {detail.expedited ? <p>Duyệt khẩn</p> : null}
      <ul>
        {(snapshot.assets ?? []).map((asset) => (
          <li key={asset.id}>
            {previews?.[asset.id] ? <img alt="" src={previews[asset.id]} /> : <span>{asset.id}</span>}
          </li>
        ))}
      </ul>
      <ol>
        {(detail.history ?? []).map((event) => (
          <li key={`${event.event_type}-${event.created_at}`}>{event.event_type}</li>
        ))}
      </ol>
      {pack ? (
        <div>
          <pre>{text}</pre>
          <a download="bai-dang.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(text)}`}>Tải .txt</a>
        </div>
      ) : null}
    </section>
  );
}
