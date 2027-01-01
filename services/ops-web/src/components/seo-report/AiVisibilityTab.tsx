'use client';

import { useEffect, useState } from 'react';
import { seoFetch } from '@/lib/seo-agent-api';
import { previousSeoReportPeriod } from '@/lib/seo/report-period';

interface VisibilityScreen {
  period: string;
  gscAi: {
    reason: string | null;
    siteClicks: number | null;
    siteImpressions: number | null;
    days?: Array<{ day: string; clicks: number | null; impressions: number | null }>;
    pages?: Array<{ page: string; clicks: number | null; impressions: number | null }>;
  };
  aiOverview: {
    reason: string | null;
    smallSample?: boolean;
    smallSampleNote?: string | null;
    rows?: Array<{
      query: string;
      hasAiOverview: boolean;
      brandMentioned: boolean | null;
      source: string;
      manualLabel: string | null;
    }>;
  };
  wf05: {
    reason: string | null;
    note?: string;
    engines?: Array<{ engine: string; results: number; brandMentioned: number; ownDomainCited: number }>;
  };
  screenshots?: Array<{ id: string; approval_status: string; entered_by: string; entered_at: string; file_name: string | null }>;
}

function missing(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return `Chưa có dữ liệu. Lý do: ${reason}`;
}

export function AiVisibilityTab({
  token,
  customerId,
  canWrite,
  canApprove,
}: {
  token: string;
  customerId: string;
  canWrite: boolean;
  canApprove: boolean;
}) {
  const [period, setPeriod] = useState(previousSeoReportPeriod());
  const [platform, setPlatform] = useState('');
  const [data, setData] = useState<VisibilityScreen | null>(null);
  const [error, setError] = useState('');
  const [fileName, setFileName] = useState('');
  const [query, setQuery] = useState('');
  const [capturedOn, setCapturedOn] = useState('');
  const [hasOverview, setHasOverview] = useState(false);
  const [brandMentioned, setBrandMentioned] = useState(false);
  const [competitors, setCompetitors] = useState('');
  const [cited, setCited] = useState('');

  async function reload() {
    const params = new URLSearchParams({ customer_id: customerId, period });
    if (platform) params.set('platform', platform);
    const out = await seoFetch<{ data: VisibilityScreen }>(token, `/api/v1/seo-agent/reports/ai-visibility?${params}`);
    setData(out.data);
  }

  useEffect(() => {
    if (!customerId || !period) return;
    void reload().catch((err: unknown) => setError(err instanceof Error ? err.message : 'Không tải MH14'));
  }, [token, customerId, period, platform]);

  return (
    <div className="stack-gap">
      <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
        <label>
          Kỳ
          <input value={period} onChange={(event) => setPeriod(event.target.value)} placeholder="YYYY-MM" />
        </label>
        <label>
          Nền tảng WF05
          <select value={platform} onChange={(event) => setPlatform(event.target.value)}>
            <option value="">Tất cả</option>
            <option value="openai">openai</option>
            <option value="gemini">gemini</option>
            <option value="perplexity">perplexity</option>
          </select>
        </label>
      </div>

      <section>
        <h2>GSC AI tạo sinh</h2>
        <p className="muted">Nguồn: GSC Search Analytics, scope generativeAi. Không cộng số theo URL vào tổng site.</p>
        {missing(data?.gscAi.reason) && <p>{missing(data?.gscAi.reason)}</p>}
        {!data?.gscAi.reason && (
          <>
            <p>Tổng site: {data?.gscAi.siteClicks ?? 'Chưa có dữ liệu'} click · {data?.gscAi.siteImpressions ?? 'Chưa có dữ liệu'} hiển thị</p>
            <ul>{(data?.gscAi.days ?? []).map((row) => <li key={row.day}>{row.day}: {row.clicks ?? '—'} / {row.impressions ?? '—'}</li>)}</ul>
            <ul>{(data?.gscAi.pages ?? []).map((row) => <li key={row.page}>{row.page}: {row.clicks ?? '—'} / {row.impressions ?? '—'}</li>)}</ul>
          </>
        )}
      </section>

      <section>
        <h2>AI Overview</h2>
        <p className="muted">Nguồn chính: SERP đã lưu. Ảnh chụp đã duyệt chỉ dùng khi truy vấn chưa có SERP trong kỳ.</p>
        {missing(data?.aiOverview.reason) && <p>{missing(data?.aiOverview.reason)}</p>}
        {data?.aiOverview.smallSample && <p>{data.aiOverview.smallSampleNote}</p>}
        <ul>
          {(data?.aiOverview.rows ?? []).map((row) => (
            <li key={`${row.query}-${row.source}`}>
              {row.query}: {row.hasAiOverview ? 'có AI Overview' : 'không có AI Overview'} · nguồn {row.source}
              {row.manualLabel ? ` · ${row.manualLabel}` : ''}
              {row.brandMentioned ? ' · nhắc thương hiệu' : ''}
            </li>
          ))}
        </ul>
        {canWrite && (
          <div className="stack-gap">
            <input value={fileName} onChange={(event) => setFileName(event.target.value)} placeholder="Tên file ảnh" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Truy vấn" />
            <input value={capturedOn} onChange={(event) => setCapturedOn(event.target.value)} placeholder="Ngày chụp YYYY-MM-DD" />
            <label><input type="checkbox" checked={hasOverview} onChange={(event) => setHasOverview(event.target.checked)} /> Có AI Overview</label>
            <label><input type="checkbox" checked={brandMentioned} onChange={(event) => setBrandMentioned(event.target.checked)} /> Thương hiệu được nhắc</label>
            <input value={competitors} onChange={(event) => setCompetitors(event.target.value)} placeholder="Đối thủ, cách nhau bởi dấu phẩy" />
            <input value={cited} onChange={(event) => setCited(event.target.value)} placeholder="URL trích dẫn, cách nhau bởi dấu phẩy" />
            <button type="button" onClick={() => void seoFetch(token, '/api/v1/seo-agent/reports/ai-overview/screenshots', {
              method: 'POST',
              body: JSON.stringify({
                customer_id: customerId,
                period,
                file_name: fileName,
                value_json: {
                  query,
                  captured_on: capturedOn,
                  has_ai_overview: hasOverview,
                  brand_mentioned: brandMentioned,
                  competitors_mentioned: competitors.split(',').map((item) => item.trim()).filter(Boolean),
                  cited_urls: cited.split(',').map((item) => item.trim()).filter(Boolean),
                },
              }),
            }).then(() => reload()).catch((err: unknown) => setError(err instanceof Error ? err.message : 'Ảnh chụp lỗi'))}>Lưu ảnh chờ duyệt</button>
          </div>
        )}
        <ul>
          {(data?.screenshots ?? []).map((row) => (
            <li key={row.id}>
              {row.approval_status} · {row.entered_by} · {row.entered_at} · nhập tay · {row.file_name}
              {canApprove && row.approval_status === 'pending' && (
                <>
                  <button type="button" onClick={() => void seoFetch(token, `/api/v1/seo-agent/reports/ai-overview/screenshots/${row.id}/approve`, { method: 'POST', body: '{}' }).then(() => reload())}>Duyệt</button>
                  <button type="button" onClick={() => void seoFetch(token, `/api/v1/seo-agent/reports/ai-overview/screenshots/${row.id}/reject`, { method: 'POST', body: '{}' }).then(() => reload())}>Từ chối</button>
                </>
              )}
              {canApprove && row.approval_status === 'approved' && (
                <button type="button" onClick={() => void seoFetch(token, `/api/v1/seo-agent/reports/ai-overview/screenshots/${row.id}/reject`, { method: 'POST', body: '{}' }).then(() => reload())}>Rút lại</button>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2>WF05 GEO</h2>
        <p className="muted">{data?.wf05.note ?? 'WF05 khác nguồn với GSC AI và AI Overview. Chỉ đọc kết quả đã lưu.'}</p>
        {missing(data?.wf05.reason) && <p>{missing(data?.wf05.reason)}</p>}
        <ul>
          {(data?.wf05.engines ?? []).map((row) => (
            <li key={row.engine}>{row.engine}: {row.results} kết quả · nhắc {row.brandMentioned} · trích dẫn {row.ownDomainCited}</li>
          ))}
        </ul>
      </section>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
