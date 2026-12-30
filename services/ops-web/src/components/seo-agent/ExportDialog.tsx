'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { fetchSeoProjects, searchSeoCustomers } from '@/lib/seo-agent-api';
import { downloadSeoFile } from '@/lib/seo-agent-api';
import type { SeoCustomerHit, SeoProjectHit } from '@/lib/seo-agent-contract';
import { avatarCode, customerSlug, isoDateInSaigon, shiftIsoDate } from '@/lib/seo/vi-format';

const TYPES = [
  { id: 'proposals', label: 'Đề xuất', hint: 'brief, bản nháp, schema, link…' },
  { id: 'alerts', label: 'Cảnh báo', hint: 'WF01, WF04…' },
  { id: 'weekly', label: 'Báo cáo tuần', hint: 'WF08' },
  { id: 'ranks', label: 'Thứ hạng', hint: 'WF15 · rank_history' },
  { id: 'clusters', label: 'Cụm từ khoá', hint: 'WF12 · keyword_clusters' },
  { id: 'links', label: 'Link nội bộ', hint: 'WF14' },
] as const;

const STATUSES = [
  { id: 'pending', label: 'Chờ duyệt' },
  { id: 'approved', label: 'Đã duyệt' },
  { id: 'rejected', label: 'Từ chối' },
  { id: 'expired', label: 'Hết hạn' },
  { id: 'open', label: 'Thông tin' },
] as const;

interface ExportDialogProps {
  token: string;
  open: boolean;
  onClose: () => void;
  initialCustomerId?: string;
  siteId?: string;
  page?: boolean;
}

export function ExportDialog({ token, open, onClose, initialCustomerId = '', siteId = '', page = false }: ExportDialogProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const today = isoDateInSaigon();
  const [customers, setCustomers] = useState<SeoCustomerHit[]>([]);
  const [customerId, setCustomerId] = useState(initialCustomerId);
  const [projects, setProjects] = useState<SeoProjectHit[]>([]);
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [from, setFrom] = useState(shiftIsoDate(today, -7));
  const [to, setTo] = useState(today);
  const [types, setTypes] = useState<string[]>(TYPES.map((item) => item.id));
  const [statuses, setStatuses] = useState<string[]>(['pending', 'approved', 'rejected', 'expired', 'open']);
  const [history, setHistory] = useState(true);
  const [chart, setChart] = useState(true);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    returnFocus.current = document.activeElement as HTMLElement | null;
    void searchSeoCustomers(token, '').then((out) => {
      setCustomers(out.data.map((row) => ({ id: row.id, name: row.name, code: row.code ?? null })));
    }).catch(() => setCustomers([]));
    const node = panelRef.current;
    node?.querySelector<HTMLElement>('select, button, input')?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !page) onClose();
      if (event.key !== 'Tab' || !node) return;
      const items = Array.from(node.querySelectorAll<HTMLElement>('button, [href], input, select, textarea')).filter((item) => !item.hasAttribute('disabled'));
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      returnFocus.current?.focus();
    };
  }, [open, onClose, page, token]);

  useEffect(() => {
    if (!customerId) { setProjects([]); setProjectIds([]); return; }
    void fetchSeoProjects(token, customerId).then((out) => {
      setProjects(out.data.projects);
      setProjectIds(out.data.projects.map((row) => row.id));
    }).catch(() => { setProjects([]); setProjectIds([]); });
  }, [token, customerId]);

  if (!open && !page) return null;

  const customer = customers.find((row) => row.id === customerId);
  const slug = customerSlug(customer?.name || 'khach-hang');
  const filename = `SEO-Agent_${slug}_${from}_${to}.xlsx`;
  const tabs = ['Tổng hợp', ...(types.includes('proposals') ? ['Đề xuất'] : ['Đề xuất']), 'Cảnh báo', 'Thứ hạng', 'Cụm từ khoá', 'Link nội bộ'];
  if (history) tabs.push('Lịch sử duyệt');
  if (types.includes('weekly')) tabs.push('Báo cáo tuần');
  const tabLine = `${tabs.length} tab: ${tabs.join(' · ')}`;

  const toggle = (list: string[], id: string, set: (next: string[]) => void) => {
    set(list.includes(id) ? list.filter((item) => item !== id) : [...list, id]);
  };

  const submit = async () => {
    if (!customerId) return;
    setBusy(true);
    setError('');
    const params = new URLSearchParams({
      customer_id: customerId,
      from,
      to,
      types: types.join(','),
      statuses: statuses.join(','),
    });
    if (projectIds.length) params.set('project_ids', projectIds.join(','));
    if (siteId) params.set('site_id', siteId);
    if (history) params.set('include_history', '1');
    if (chart) params.set('include_summary_chart', '1');
    try {
      await downloadSeoFile(token, `/api/v1/seo-agent/export.xlsx?${params.toString()}`, filename);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không xuất được tệp.');
    } finally {
      setBusy(false);
    }
  };

  const body = (
    <div className={page ? 'card2' : 'modal'} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={panelRef} data-sa="export-dialog">
      <div className="modal-h">
        <div>
          <h2 id={titleId}>Xuất Excel</h2>
          <div className="hint">Xuất dữ liệu SEO Agent ra tệp .xlsx</div>
        </div>
        {page ? null : <button type="button" className="modal-x" aria-label="Đóng" onClick={onClose}>×</button>}
      </div>
      <div className="modal-b">
        <div className="fgrid">
          <div>
            <label className="fl" htmlFor="export-customer">Khách hàng</label>
            <select id="export-customer" className="fi" value={customerId} onChange={(event) => setCustomerId(event.target.value)} required>
              <option value="">Chọn khách hàng</option>
              {customers.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select>
            {customer ? <div className="fi ro" style={{ marginTop: 6 }}><span className="av">{avatarCode(customer.code)}</span>{customer.name}</div> : null}
          </div>
          <div>
            <label className="fl">Khoảng ngày</label>
            <div className="fgrid">
              <input className="fi" type="date" aria-label="Từ ngày" value={from} onChange={(event) => setFrom(event.target.value)} />
              <input className="fi" type="date" aria-label="Đến ngày" value={to} onChange={(event) => setTo(event.target.value)} />
            </div>
          </div>
        </div>
        <label className="fl" style={{ marginTop: '0.7rem' }}>Dự án <span className="hint"> (chọn nhiều)</span></label>
        <div className="msel">
          {projects.filter((row) => projectIds.includes(row.id)).map((row) => (
            <button type="button" key={row.id} className="chip2 on" onClick={() => setProjectIds((current) => current.filter((id) => id !== row.id))}>✓ {row.name} ×</button>
          ))}
          <button type="button" className="chip2" onClick={() => setAdding((value) => !value)}>＋ Thêm dự án</button>
        </div>
        {adding ? (
          <ul className="scope-list" style={{ position: 'relative', marginTop: 6 }}>
            {projects.filter((row) => !projectIds.includes(row.id)).map((row) => (
              <li key={row.id}><button type="button" className="combo-opt" onClick={() => setProjectIds((current) => [...current, row.id])}>{row.name}</button></li>
            ))}
          </ul>
        ) : null}
        <label className="fl" style={{ marginTop: '0.7rem' }}>Loại dữ liệu</label>
        <div className="ckgrid">
          {TYPES.map((item) => (
            <label key={item.id} className="ck2"><input type="checkbox" checked={types.includes(item.id)} onChange={() => toggle(types, item.id, setTypes)} /><span>{item.label}</span><small>{item.hint}</small></label>
          ))}
        </div>
        <div className="fgrid" style={{ marginTop: '0.7rem' }}>
          <div>
            <span className="fl">Trạng thái</span>
            <div className="msel">
              {STATUSES.map((item) => (
                <button type="button" key={item.id} className={`chip2${statuses.includes(item.id) ? ' on' : ''}`} onClick={() => toggle(statuses, item.id, setStatuses)}>{statuses.includes(item.id) ? '✓ ' : ''}{item.label}</button>
              ))}
            </div>
          </div>
          <div>
            <span className="fl">Tuỳ chọn</span>
            <label className="ck2"><input type="checkbox" checked={history} onChange={() => setHistory((value) => !value)} /> Kèm lịch sử duyệt</label>
            <label className="ck2" style={{ marginTop: 6 }}><input type="checkbox" checked={chart} onChange={() => setChart((value) => !value)} /> Thêm tab Tổng hợp kèm biểu đồ</label>
          </div>
        </div>
        <div className="preview-file" data-sa="export-name">
          <span className="xl">XLSX</span>
          <div style={{ flex: 1 }}><b>{filename}</b><small>{tabLine}</small></div>
        </div>
        {error ? <p className="error-card" role="alert" aria-live="polite">{error}</p> : null}
      </div>
      <div className="modal-f">
        <span className="hint" style={{ marginRight: 'auto' }}>Chỉ xuất dữ liệu thuộc khách hàng và dự án đã chọn.</span>
        {page ? null : <button type="button" className="btn btn-secondary" onClick={onClose}>Huỷ</button>}
        <button type="button" className="btn" disabled={!customerId || busy} onClick={() => void submit()}>{busy ? 'Đang xuất…' : '⇩ Xuất .xlsx'}</button>
      </div>
    </div>
  );

  if (page) return body;
  return <><div className="backdrop" onClick={onClose} />{body}</>;
}
