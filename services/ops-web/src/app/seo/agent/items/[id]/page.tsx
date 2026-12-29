'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { canConfigureSeoSettings, canViewSeoHub, isSeoApprover } from '@/lib/seo/caps';
import { editMonthlyNarrative } from '@/lib/seo-agent-api';
import { isUnavailable, type ItemEvent, type LinkRow, type SeoItem } from '@/lib/seo-agent-contract';
import { loadItemEvents, loadItemLinks, loadSeoItem } from '@/lib/seo-agent-adapter';
import { MarkdownLite } from '@/lib/seo/markdown-lite';
import { formatDetailTime, formatListTime, typeLabel, workflowName } from '@/lib/seo/vi-format';
import { SeoScopeBar } from '@/components/seo-agent/SeoScopeBar';
import { useSeoScope } from '@/components/seo-agent/useSeoScope';
import { seoScopedHref } from '@/lib/seo-uat-batch3';
import { displaySeoAlertTitle } from '@/lib/seo-uat-batch5';
import { seoAgentCustomerHref, seoAgentCustomerPrimary, seoAgentCustomerSecondary } from '@/lib/seo-agent-customer';
import { DecisionPanel } from '@/components/seo-agent/DecisionPanel';
import { JsonLdBlock } from '@/components/seo-agent/JsonLdBlock';
import { EmptyState, ErrorCard, SeverityBadge, SkeletonRows, WorkflowBadge } from '@/components/seo-agent/bits';
import { ExportDialog } from '@/components/seo-agent/ExportDialog';
import { csvIssueUrls } from '@/lib/seo-uat-consolidated';
import { seoIssueLabel, seoIssueSuggestion } from '@/lib/seo-issue-labels';

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

function InfoCard({ item, extra }: { item: SeoItem; extra?: Array<[string, string]> }) {
  return (
    <div className="card2">
      <div className="ch"><h3>Thông tin</h3></div>
      <div className="cb">
        <dl className="kv">
          <dt>Mã tham chiếu</dt><dd>{item.external_ref ? <span className="ref" style={{ display: 'inline' }}>{item.external_ref}</span> : '—'}</dd>
          <dt>Loại</dt><dd>{item.kind === 'alert' || item.proposal_type === 'alert' ? 'Cảnh báo' : `Đề xuất · ${typeLabel(item.proposal_type)}`}</dd>
          <dt>Khách hàng</dt><dd>{seoAgentCustomerHref(item) ? <Link href={seoAgentCustomerHref(item) as string}>{seoAgentCustomerPrimary(item)}</Link> : seoAgentCustomerPrimary(item)}</dd>
          <dt>Dự án SEO</dt><dd>{seoAgentCustomerSecondary(item) || '—'}</dd>
          <dt>Site</dt><dd>{item.site?.domain || item.domain || '—'}</dd>
          <dt>Workflow</dt><dd>{workflowName(item.workflow_code)}</dd>
          <dt>Mức độ</dt><dd><SeverityBadge severity={item.severity} group={item.severity_group} /></dd>
          {(extra ?? []).map(([label, value]) => <span key={label} style={{ display: 'contents' }}><dt>{label}</dt><dd>{value}</dd></span>)}
          <dt>Tạo lúc</dt><dd>{formatDetailTime(item.created_at)}</dd>
          <dt>Hết hạn</dt><dd>{formatDetailTime(item.expires_at)}</dd>
          <dt>Người quyết định</dt><dd>{item.decided_by || '—'}</dd>
        </dl>
      </div>
    </div>
  );
}

function Timeline({ events, missing }: { events: ItemEvent[] | null; missing: string }) {
  const label: Record<string, string> = {
    created: 'Tạo',
    viewed: 'Đã mở xem',
    approved: 'Duyệt',
    approved_partial: 'Duyệt một phần',
    rejected: 'Từ chối',
    expired: 'Hết hạn',
    note: 'Ghi chú',
  };
  return (
    <div className="card2">
      <div className="ch"><h3>Lịch sử sự kiện</h3></div>
      <div className="cb">
        {missing ? <p className="hint">{missing}</p> : null}
        {!missing && events && events.length === 0 ? <EmptyState>Chưa có sự kiện.</EmptyState> : null}
        <ul className="tl">
          {(events ?? []).map((event) => (
            <li key={event.id} className={event.action === 'created' ? '' : 'muted-dot'}>
              <div className="e">{label[event.action] ?? 'Ghi chú'}{event.actor ? ` · ${event.actor}` : ''}</div>
              {event.note ? <div>{event.note}</div> : null}
              <div className="t">{formatListTime(event.created_at)}</div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function SchemaBody({ item }: { item: SeoItem }) {
  const reason = (item.payload.reason ?? {}) as { text?: string; codes?: string[] };
  const validation = (item.payload.validation ?? {}) as { passed?: number; total?: number; checks?: Array<{ key?: string; label?: string; ok?: boolean; level?: string; detail?: string }> };
  const checks = validation.checks ?? [];
  return (
    <>
      <div className="card2"><div className="ch"><h3>Tóm tắt đề xuất</h3><WorkflowBadge code={item.workflow_code} /></div><div className="cb" style={{ fontSize: '0.83rem', lineHeight: 1.5 }}>{item.summary || 'Chưa có tóm tắt.'}</div></div>
      <div className="card2"><div className="ch"><h3>Lý do (từ WF06 – audit GEO/thực thể)</h3></div><div className="cb">{reason.text ? <p>{reason.text}</p> : <p className="hint">Chưa có lý do.</p>}{reason.codes?.length ? <p className="ref">{reason.codes.join(' · ')}</p> : null}</div></div>
      <JsonLdBlock value={item.payload.jsonld ?? {}} />
      <div className="card2">
        <div className="ch"><h3>Checklist kiểm tra hợp lệ</h3>{validation.total != null ? <span className="st approved" data-sa="checklist">{validation.passed ?? 0}/{validation.total} đạt</span> : null}</div>
        <div className="cb">
          {checks.length === 0 ? <p className="hint">Chưa có checklist.</p> : (
            <ul className="check">
              {checks.map((check) => (
                <li key={check.key || check.label} data-sa="check-row"><span className={check.level === 'warn' || check.ok === false ? 'warn' : 'ok'}>{check.level === 'warn' || check.ok === false ? '!' : '✓'}</span>{check.label}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </>
  );
}

function BriefCard({ payload, draftLink }: { payload: Record<string, unknown>; draftLink?: string | null }) {
  const cluster = (payload.cluster ?? {}) as { label?: string; keywords?: string[]; main_keyword?: string; intent?: string; target_url?: string };
  return (
    <div className="card2 brief">
      <div className="ch"><h3>Brief nội dung</h3><WorkflowBadge code="WF11" /></div>
      <div className="cb">
        <dl>
          <dt>Cụm từ khoá</dt><dd>{(cluster.keywords ?? []).map((word) => <span key={word} className="tag">{word}</span>)}{cluster.label && !(cluster.keywords ?? []).length ? cluster.label : null}</dd>
          <dt>Từ khoá chính</dt><dd><b>{cluster.main_keyword || '—'}</b></dd>
          <dt>Ý định tìm kiếm</dt><dd>{cluster.intent ? <span className="intent">{cluster.intent}</span> : '—'}</dd>
          <dt>Trang đích đề xuất</dt><dd><span className="ref" style={{ display: 'inline' }}>{cluster.target_url || '—'}</span></dd>
          <dt>Dàn ý</dt><dd><ol>{asArray<string>(payload.outline).map((line) => <li key={line}>{line}</li>)}</ol></dd>
          <dt>FAQ cần trả lời</dt><dd><ul>{asArray<string>(payload.faq).map((line) => <li key={line}>{line}</li>)}</ul></dd>
          <dt>Link nội bộ gợi ý</dt><dd><ul>{asArray<string>(payload.internal_links).map((line) => <li key={line}>{line}</li>)}</ul></dd>
          {asArray<string>(payload.to_verify).length ? <><dt>Cần xác minh</dt><dd><ul>{asArray<string>(payload.to_verify).map((line) => <li key={line}>{line}</li>)}</ul></dd></> : null}
        </dl>
        {draftLink ? <p><Link href={draftLink}>Bản nháp: {String(payload.draft_ref || 'content_draft')} →</Link></p> : null}
      </div>
    </div>
  );
}

function DraftBody({ item, side, search }: { item: SeoItem; side: ReactNode; search: string }) {
  const payload = item.payload;
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const markdown = String(payload.draft_md ?? '');
  const briefId = item.parent_item_id || (payload.brief_item_id as string | undefined);
  return (
    <div className="grid-draft" data-sa="screen-03">
      <BriefCard payload={payload} draftLink={typeof payload.draft_item_id === 'string' ? seoScopedHref(`/seo/agent/items/${payload.draft_item_id}`, search) : null} />
      <div className="card2">
        <div className="ch">
          <h3>Bản nháp nội dung</h3>
          <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="hint">{payload.word_count != null ? `≈ ${String(payload.word_count)} từ` : ''}{payload.read_minutes != null ? ` · đã đọc ~${String(payload.read_minutes)} phút` : ''}</span>
            <button type="button" className="copybtn" onClick={() => setRaw((value) => !value)}>{raw ? 'Xem bài' : 'Xem Markdown'}</button>
            <button type="button" className="copybtn" onClick={() => { void navigator.clipboard.writeText(markdown).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); }); }}>{copied ? 'Đã copy' : '⧉ Copy'}</button>
          </div>
        </div>
        <div className="cb">
          {briefId ? <p><Link href={`/seo/agent/items/${briefId}`}>Brief gốc: {String(payload.brief_ref || briefId)} →</Link></p> : null}
          {raw ? <pre className="code"><code>{markdown}</code></pre> : <MarkdownLite source={markdown} />}
        </div>
        <div className="pager"><span>Bản nháp chỉ để duyệt nội dung, không tự đăng lên website.</span></div>
      </div>
      {side}
    </div>
  );
}

function LinksBody({
  token, item, excluded, setExcluded, onChoice,
}: {
  token: string;
  item: SeoItem;
  excluded: Set<string>;
  setExcluded: Dispatch<SetStateAction<Set<string>>>;
  onChoice?: (choice: { count: number; selected_ids?: string[]; excluded_ids?: string[] }) => void;
}) {
  const [page, setPage] = useState<{ rows: LinkRow[]; meta: { total: number; selected_total: number; target_pages: number; limit: number; offset: number } } | null>(null);
  const [missing, setMissing] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const seenOff = useRef(new Set<string>());
  const limit = 8;

  const load = () => {
    void loadItemLinks(token, item.id, { limit, offset, q }).then((out) => {
      if (isUnavailable(out)) { setMissing(out.message); setPage(null); return; }
      setMissing('');
      setPage(out);
      setExcluded((current) => {
        const next = new Set(current);
        out.rows.forEach((row) => {
          if (!row.selected && !seenOff.current.has(row.id)) next.add(row.id);
          seenOff.current.add(row.id);
        });
        return next;
      });
    }).catch((err: unknown) => setMissing(err instanceof Error ? err.message : 'Không tải được link.'));
  };
  useEffect(() => { load(); }, [token, item.id, offset, q]);
  const [catalog, setCatalog] = useState<LinkRow[]>([]);
  useEffect(() => {
    let stop = false;
    void (async () => {
      const collected: LinkRow[] = [];
      let start = 0;
      let total = 1;
      while (start < total && !stop) {
        const out = await loadItemLinks(token, item.id, { limit: 100, offset: start, q: '' });
        if (isUnavailable(out)) break;
        total = out.meta.total;
        collected.push(...out.rows);
        if (!out.rows.length) break;
        start += 100;
      }
      if (stop) return;
      setCatalog(collected);
      setExcluded((current) => {
        const next = new Set(current);
        collected.forEach((row) => {
          if (!row.selected && !seenOff.current.has(row.id)) next.add(row.id);
          seenOff.current.add(row.id);
        });
        return next;
      });
    })();
    return () => { stop = true; };
  }, [token, item.id, setExcluded]);

  const rows = page?.rows ?? [];
  const chosen = (row: LinkRow) => !excluded.has(row.id);
  const visibleChosen = rows.filter(chosen).length;
  const copy = () => {
    const text = rows.filter(chosen).map((row) => `${row.target_url} ← ${row.source_url} | ${row.anchor_text}`).join('\n');
    void navigator.clipboard.writeText(text);
  };
  const pages = Math.max(1, Math.ceil((page?.meta.total ?? 0) / limit));
  const universe = catalog.length ? catalog : rows;
  const selectedTotal = page?.meta.selected_total ?? universe.filter((row) => row.selected).length;
  const turnedOff = universe.filter((row) => row.selected && excluded.has(row.id)).length;
  const turnedOn = universe.filter((row) => !row.selected && !excluded.has(row.id)).length;
  const selectedCount = Math.max(0, selectedTotal - turnedOff + turnedOn);
  useEffect(() => {
    if (!onChoice) return;
    const excludedIds = universe.filter((row) => excluded.has(row.id)).map((row) => row.id);
    const selectedIds = universe.filter((row) => !excluded.has(row.id)).map((row) => row.id);
    if (selectedIds.length < excludedIds.length) onChoice({ count: selectedCount, selected_ids: selectedIds });
    else onChoice({ count: selectedCount, excluded_ids: excludedIds });
  }, [selectedCount, excluded, universe, onChoice]);

  return (
    <div data-sa="screen-04">
      <div className="card2 table-scroll">
        <div className="ch">
          <h3>Đề xuất link nội bộ</h3>
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="hint">Đã chọn <b>{visibleChosen}</b>/{rows.length} đề xuất hiển thị</span>
            <button type="button" className="copybtn" onClick={() => setExcluded(new Set())}>Chọn tất cả</button>
            <button type="button" className="copybtn" onClick={copy}>⧉ Copy danh sách</button>
          </div>
        </div>
        <div className="cb" style={{ paddingTop: 0 }}>
          <input className="fi" aria-label="Tìm link" placeholder="Tìm URL hoặc anchor" value={q} onChange={(event) => { setQ(event.target.value); setOffset(0); }} />
        </div>
        {missing ? <p className="hint">{missing}</p> : null}
        <table className="sa-table">
          <thead><tr><th></th><th>Trang mồ côi (đích)</th><th></th><th>Trang nguồn đề xuất</th><th>Anchor text</th><th>Độ liên quan</th></tr></thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={row.id}>
                <td><input type="checkbox" aria-label={`Chọn ${row.anchor_text}`} checked={chosen(row)} onChange={(event) => {
                  const next = new Set(excluded);
                  if (event.target.checked) next.delete(row.id); else next.add(row.id);
                  setExcluded(next);
                }} /></td>
                <td>{row.same_target && index > 0 ? <span className="hint">↳ cùng trang</span> : <span className="ref" style={{ display: 'inline', color: 'var(--text)' }}>{row.target_url}</span>}</td>
                <td style={{ color: 'var(--muted)' }}>→</td>
                <td><span className="ref" style={{ display: 'inline', color: 'var(--forest)' }}>{row.source_url}</span></td>
                <td>{row.anchor_text}</td>
                <td><div className="rel" data-sa="link-bar"><div className="bar"><i style={{ width: `${Math.round(row.relevance * 100)}%` }} /></div><b>{Math.round(row.relevance * 100)}%</b></div></td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="pager">
          <span>Hiển thị {rows.length} / {page?.meta.total ?? 0} đề xuất link cho {String(page?.meta.target_pages ?? item.payload.orphan_count ?? '—')} trang mồ côi</span>
          <span>Trang {Math.floor(offset / limit) + 1} / {pages}</span>
          <span className="pager-btns">
            <button type="button" className="btn btn-secondary sm" disabled={offset === 0} onClick={() => setOffset((value) => Math.max(0, value - limit))}>Trước</button>
            <button type="button" className="btn btn-secondary sm" disabled={offset + limit >= (page?.meta.total ?? 0)} onClick={() => setOffset((value) => value + limit)}>Sau</button>
          </span>
        </div>
      </div>
      <div className="card2" style={{ marginTop: '0.6rem' }}>
        <div className="ch"><h3>Cách xác định</h3><WorkflowBadge code="WF14" /></div>
        <div className="cb">Trang mồ côi = trang không có link nội bộ nào trỏ tới, lấy từ dữ liệu crawl WF01. WF14 tìm các trang nguồn liên quan và gợi ý anchor text. Độ liên quan là độ tương đồng nội dung.</div>
      </div>
      <button type="button" className="btn btn-secondary sm" style={{ marginTop: 8 }} onClick={() => setExportOpen(true)}>⇩ Xuất Excel</button>
      <ExportDialog token={token} open={exportOpen} onClose={() => setExportOpen(false)} initialCustomerId={item.customer_id} />
    </div>
  );
}

function GenericBody({ item }: { item: SeoItem }) {
  const type = item.proposal_type;
  if (type === 'technical_fix') {
    const groups = asArray<{ code?: string; severity?: string; count?: number; sample_urls?: string[]; urls?: string[]; suggestion?: string }>(item.payload.issue_groups);
    const allUrls = groups.flatMap((group) => group.urls?.length ? group.urls : (group.sample_urls ?? []));
    return (
      <div className="card2 table-scroll"><div className="ch"><h3>Nhóm lỗi kỹ thuật</h3></div>
        <table className="sa-table"><thead><tr><th>Mã</th><th>Diễn giải</th><th>Mức độ</th><th>Số trang</th><th>Gợi ý</th><th>URL</th></tr></thead>
          <tbody>{groups.map((group) => {
            const shownUrls = group.urls?.length ? group.urls : (group.sample_urls ?? []);
            const sampleCount = group.sample_urls?.length ?? 0;
            const incomplete = (group.count ?? 0) > shownUrls.length || ((group.count ?? 0) > sampleCount && !(group.urls?.length));
            return (
              <tr key={group.code}>
                <td>{group.code}</td>
                <td>{seoIssueLabel(group.code).labelVi}</td>
                <td><SeverityBadge severity={group.severity} /></td>
                <td>{group.count ?? '—'}</td>
                <td>{seoIssueSuggestion(group.code, group.suggestion)}</td>
                <td>
                  {shownUrls.join(', ')}
                  {incomplete ? <div className="muted">(hiển thị {shownUrls.length}/{group.count} URL mẫu — chạy lại WF01 để xem đầy đủ)</div> : null}
                </td>
              </tr>
            );
          })}</tbody>
        </table>
        {allUrls.length ? (
          <button type="button" className="btn btn-secondary sm" onClick={() => {
            const blob = new Blob([csvIssueUrls(allUrls)], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'seo-issue-urls.csv';
            link.click();
            URL.revokeObjectURL(url);
          }}>Xuất CSV danh sách URL</button>
        ) : null}
        {groups.length === 0 ? <EmptyState>Chưa có nhóm lỗi.</EmptyState> : null}
      </div>
    );
  }
  if (type === 'onpage') {
    const pages = asArray<{ url?: string; issues?: Array<{ field?: string; current?: string; suggested?: string; reason?: string }> }>(item.payload.pages);
    return (
      <div>{pages.map((page) => (
        <div key={page.url} className="card2" style={{ marginBottom: 8 }}>
          <div className="ch"><h3>{page.url}</h3></div>
          <table className="sa-table"><thead><tr><th>Trường</th><th>Hiện tại</th><th>Đề xuất</th><th>Lý do</th></tr></thead>
            <tbody>{(page.issues ?? []).map((issue) => <tr key={issue.field}><td>{issue.field}</td><td>{issue.current}</td><td>{issue.suggested}</td><td>{issue.reason}</td></tr>)}</tbody>
          </table>
        </div>
      ))}{pages.length === 0 ? <EmptyState>Chưa có trang on-page.</EmptyState> : null}</div>
    );
  }
  if (type === 'keyword_cluster') {
    const clusters = asArray<Record<string, unknown>>(item.payload.clusters);
    return (
      <div className="card2 table-scroll"><div className="ch"><h3>Cụm từ khoá</h3></div>
        <table className="sa-table"><thead><tr><th>Cụm</th><th>Từ khoá chính</th><th>Ý định</th><th>Số từ</th><th>Lượt tìm</th><th>Trang đích</th><th>Hành động</th></tr></thead>
          <tbody>{clusters.map((row) => <tr key={String(row.cluster_key)}><td>{String(row.label ?? '')}</td><td>{String(row.main_keyword ?? '')}</td><td>{row.intent === 'commercial' ? 'Thương mại' : row.intent === 'informational' ? 'Thông tin' : String(row.intent ?? '')}</td><td>{String(row.keyword_count ?? '')}</td><td>{String(row.total_volume ?? '')}</td><td>{String(row.target_url ?? '')}</td><td>{row.action === 'create' ? 'Tạo mới' : 'Tối ưu'}</td></tr>)}</tbody>
        </table>
      </div>
    );
  }
  if (type === 'alert') {
    const payload = item.payload;
    return <div className="card2"><div className="ch"><h3>Chi tiết cảnh báo</h3></div><div className="cb"><p>{displaySeoAlertTitle(item.summary || item.title)}</p><dl className="kv">{['metric', 'before', 'after', 'delta_pct', 'detail'].filter((key) => payload[key] != null).map((key) => <span key={key} style={{ display: 'contents' }}><dt>{key === 'delta_pct' ? 'Thay đổi' : key === 'detail' ? 'Chi tiết' : key === 'metric' ? 'Chỉ số' : key === 'before' ? 'Trước' : 'Sau'}</dt><dd>{String(payload[key])}</dd></span>)}</dl></div></div>;
  }
  const entries = Object.entries(item.payload).filter(([, value]) => value == null || ['string', 'number', 'boolean'].includes(typeof value));
  return <div className="card2"><div className="ch"><h3>Nội dung</h3></div><div className="cb"><dl className="kv">{entries.map(([key, value]) => <span key={key} style={{ display: 'contents' }}><dt>{key}</dt><dd>{String(value)}</dd></span>)}{entries.length === 0 ? <dd>Chưa có trường hiển thị.</dd> : null}</dl></div></div>;
}

const lines = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/** Monthly report commentary written by AI. Staff may edit it while it is pending; CEO / MKL / Account Manager approve it through the normal panel. */
function NarrativeBody({ token, item, canEdit, onSaved }: { token: string; item: SeoItem; canEdit: boolean; onSaved: () => void }) {
  const sections = (item.payload.sections ?? {}) as Record<string, unknown>;
  const pdf = (sections.pdf ?? {}) as { done?: unknown; next?: unknown; conclusions?: Record<string, string> };
  const unverified = lines(item.payload.unverified_numbers);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [form, setForm] = useState({ summary: '', cwv: '', support: '', done: '', next: '', gsc: '', cwvConclusion: '', issues: '', geo: '' });
  const startEdit = () => {
    const c = pdf.conclusions ?? {};
    setForm({
      summary: lines(sections.summary_lines).join('\n'), cwv: lines(sections.cwv_comments).join('\n'), support: lines(sections.client_support).join('\n'),
      done: lines(pdf.done).join('\n'), next: lines(pdf.next).join('\n'),
      gsc: c.gsc ?? '', cwvConclusion: c.cwv ?? '', issues: c.issues ?? '', geo: c.geo ?? '',
    });
    setMessage('');
    setEditing(true);
  };
  const split = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
  const save = async () => {
    setBusy(true);
    setMessage('');
    try {
      const conclusions: Record<string, string> = {};
      if (form.gsc.trim()) conclusions.gsc = form.gsc.trim();
      if (form.cwvConclusion.trim()) conclusions.cwv = form.cwvConclusion.trim();
      if (form.issues.trim()) conclusions.issues = form.issues.trim();
      if (form.geo.trim()) conclusions.geo = form.geo.trim();
      await editMonthlyNarrative(token, item.id, {
        ...sections,
        summary_lines: split(form.summary), cwv_comments: split(form.cwv), client_support: split(form.support),
        pdf: { done: split(form.done), next: split(form.next), conclusions },
      });
      setEditing(false);
      onSaved();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Không lưu được bản nháp.');
    } finally { setBusy(false); }
  };
  const block = (title: string, rows: string[]) => (rows.length ? <><h4 style={{ margin: '0.7rem 0 0.2rem' }}>{title}</h4><ul>{rows.map((row, i) => <li key={i}>{row}</li>)}</ul></> : null);
  const field = (label: string, key: keyof typeof form, rows = 3) => (
    <label style={{ display: 'block', marginTop: '0.6rem' }}>
      <span className="hint">{label}</span>
      <textarea className="input" style={{ width: '100%' }} rows={rows} value={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.value })} />
    </label>
  );
  const conclusions = pdf.conclusions ?? {};
  return (
    <div className="card2">
      <div className="ch"><h3>Nhận xét báo cáo tháng {String(item.payload.report_month ?? '')}</h3></div>
      <div className="cb" style={{ fontSize: '0.83rem', lineHeight: 1.5 }}>
        {unverified.length > 0 ? <p className="hint" role="alert">⚠ Có số chưa đối chiếu được với số liệu hệ thống: {unverified.join(', ')}. Hãy kiểm tra trước khi duyệt.</p> : <p className="hint">Mọi con số trong nhận xét đều khớp số liệu hệ thống.</p>}
        {!editing ? (
          <>
            {block('Tóm tắt', lines(sections.summary_lines))}
            {block('Nhận xét Core Web Vitals', lines(sections.cwv_comments))}
            {block('Việc đã làm (PDF khách)', lines(pdf.done))}
            {block('Việc tháng tới (PDF khách)', lines(pdf.next))}
            {block('Kết luận từng trang PDF', Object.values(conclusions).map(String))}
            {block('Cần khách hỗ trợ', lines(sections.client_support))}
            {canEdit && item.status === 'pending' ? <p><button type="button" className="btn btn-secondary sm" onClick={startEdit}>Sửa bản nháp</button></p> : null}
          </>
        ) : (
          <>
            {field('Tóm tắt (mỗi dòng một ý)', 'summary')}
            {field('Nhận xét Core Web Vitals', 'cwv')}
            {field('Việc đã làm (PDF khách, tối đa 3 dòng)', 'done')}
            {field('Việc tháng tới (PDF khách, tối đa 3 dòng)', 'next')}
            {field('Kết luận trang Search Console', 'gsc', 2)}
            {field('Kết luận trang tốc độ', 'cwvConclusion', 2)}
            {field('Kết luận trang lỗi kỹ thuật', 'issues', 2)}
            {field('Kết luận trang AI/GEO', 'geo', 2)}
            {field('Cần khách hỗ trợ', 'support')}
            <p className="hint">Mục tiêu KPI và kế hoạch tháng tới giữ nguyên như bản AI soạn. Sau khi lưu, hệ thống kiểm lại mọi con số.</p>
            {message ? <p className="hint" role="alert">{message}</p> : null}
            <p><button type="button" className="btn sm" disabled={busy} onClick={() => void save()}>{busy ? 'Đang lưu…' : 'Lưu bản nháp'}</button>{' '}<button type="button" className="btn btn-secondary sm" disabled={busy} onClick={() => setEditing(false)}>Huỷ</button></p>
          </>
        )}
      </div>
    </div>
  );
}

function ItemInner() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const { scope, setScope } = useSeoScope();
  const searchParams = useSearchParams();
  const [item, setItem] = useState<SeoItem | null>(null);
  const [missing, setMissing] = useState('');
  const [events, setEvents] = useState<ItemEvent[] | null>(null);
  const [eventsMissing, setEventsMissing] = useState('');
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [linkChoice, setLinkChoice] = useState<{ count: number; selected_ids?: string[]; excluded_ids?: string[] }>({ count: 0 });
  const onLinkChoice = useCallback((choice: { count: number; selected_ids?: string[]; excluded_ids?: string[] }) => {
    setLinkChoice((current) => (
      current.count === choice.count
      && current.selected_ids?.join() === choice.selected_ids?.join()
      && current.excluded_ids?.join() === choice.excluded_ids?.join()
        ? current
        : choice
    ));
  }, []);
  const [reloadKey, setReloadKey] = useState(0);
  const approver = isSeoApprover(user);
  const canEditNarrative = canConfigureSeoSettings(user);

  useEffect(() => {
    if (!token || !params.id) return;
    setItem(null);
    setMissing('');
    void loadSeoItem(token, params.id).then((out) => {
      if (isUnavailable(out)) { setMissing(out.message); return; }
      if (out.proposal_type === 'report') {
        const reportId = String(out.payload.report_id || out.id);
        router.replace(`/seo/agent/reports/${reportId}`);
        return;
      }
      setItem(out);
    }).catch((err: unknown) => setMissing(err instanceof Error ? err.message : 'Không tải được đề xuất.'));
    void loadItemEvents(token, params.id).then((out) => {
      if (isUnavailable(out)) { setEventsMissing(out.message); setEvents([]); return; }
      setEvents(out);
    }).catch(() => setEventsMissing('Không tải được lịch sử.'));
  }, [token, params.id, reloadKey, router]);

  const selectedCount = linkChoice.count;

  return (
    <SeoPageShell user={user} onLogout={logout} title="Chi tiết đề xuất" hideToolbar breadcrumb={[{ label: 'SEO / AEO', href: '/seo/hub' }, { label: 'SEO Agent', href: '/seo/agent' }, { label: item?.external_ref || 'Chi tiết' }]} breadcrumbExtra={token ? <SeoScopeBar token={token} value={scope} onChange={setScope} /> : null}>
      <div className="seo-agent-page" data-sa="screen-detail">
        {loading ? <SkeletonRows count={4} /> : null}
        {error ? <ErrorCard message={error} /> : null}
        {missing ? <ErrorCard message={missing} onRetry={() => setReloadKey((value) => value + 1)} /> : null}
        {!item && !missing && token ? <SkeletonRows count={4} /> : null}
        {item ? (
          <>
            <div className="sa-head">
              <div>
                <h1 data-sa="title">{displaySeoAlertTitle(item.title)}</h1>
                <p className="sub" data-sa="subtitle">{seoAgentCustomerPrimary(item)}{seoAgentCustomerSecondary(item) ? ` · ${seoAgentCustomerSecondary(item)}` : ''} · {item.kind === 'alert' || item.proposal_type === 'alert' ? 'Cảnh báo' : 'Đề xuất'} · {typeLabel(item.proposal_type)} · {item.site?.domain || item.domain || '—'} · <WorkflowBadge code={item.workflow_code} /> · <SeverityBadge severity={item.severity} group={item.severity_group} /></p>
              </div>
              <div className="sa-actions"><Link className="btn btn-secondary sm" href={seoScopedHref('/seo/agent', searchParams.toString())}>← Danh sách</Link></div>
            </div>
            {item.proposal_type === 'content_draft' && token ? (
              <DraftBody item={item} search={searchParams.toString()} side={<div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}><DecisionPanel token={token} item={item} approver={approver} approveLabel="✓ Duyệt bản nháp" onDecided={setItem} /><InfoCard item={item} /><Timeline events={events} missing={eventsMissing} /></div>} />
            ) : item.proposal_type === 'content_brief' ? (
              <div className="grid-detail">
                <BriefCard payload={item.payload} draftLink={typeof item.payload.draft_item_id === 'string' ? seoScopedHref(`/seo/agent/items/${item.payload.draft_item_id}`, searchParams.toString()) : null} />
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
                  {token ? <DecisionPanel token={token} item={item} approver={approver} onDecided={setItem} /> : null}
                  <InfoCard item={item} />
                  <Timeline events={events} missing={eventsMissing} />
                </div>
              </div>
            ) : (
              <div className="grid-detail">
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
                  {item.proposal_type === 'schema_jsonld' ? <SchemaBody item={item} /> : null}
                  {item.proposal_type === 'report_narrative' && token ? <NarrativeBody token={token} item={item} canEdit={canEditNarrative} onSaved={() => setReloadKey((value) => value + 1)} /> : null}
                  {item.proposal_type === 'internal_links' && token ? <LinksBody token={token} item={item} excluded={excluded} setExcluded={setExcluded} onChoice={onLinkChoice} /> : null}
                  {!['schema_jsonld', 'internal_links', 'report_narrative'].includes(item.proposal_type) ? <GenericBody item={item} /> : null}
                  {item.proposal_type === 'internal_links' ? <Timeline events={events} missing={eventsMissing} /> : null}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
                  {token ? (
                    <DecisionPanel
                      token={token}
                      item={item}
                      approver={approver}
                      approveLabel={item.proposal_type === 'internal_links' ? `✓ Duyệt ${selectedCount} mục đã chọn` : '✓ Duyệt'}
                      approveDisabled={item.proposal_type === 'internal_links' && selectedCount === 0}
                      extra={item.proposal_type === 'internal_links' ? { selected_ids: linkChoice.selected_ids, excluded_ids: linkChoice.excluded_ids } : undefined}
                      onDecided={setItem}
                    />
                  ) : null}
                  <InfoCard item={item} extra={item.proposal_type === 'internal_links' ? [['Trang mồ côi', String(item.payload.orphan_count ?? '—')]] : undefined} />
                  {item.proposal_type !== 'internal_links' ? <Timeline events={events} missing={eventsMissing} /> : null}
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </SeoPageShell>
  );
}

export default function SeoItemPage() {
  return <Suspense fallback={<SkeletonRows />}><ItemInner /></Suspense>;
}
