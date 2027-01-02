'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE } from '@/lib/api';
import { getAccessToken } from '@/lib/auth';
import { loadSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';

type Check = {
  id: string;
  label: string;
  status: 'pass' | 'fail' | 'unknown' | 'no_data';
  ok: boolean;
  blocking: boolean;
  reason: string;
  customers?: Array<{ customer_id: string; customer_name: string | null; active: number; total: number }>;
};
type SeoFlag = {
  name: string; phase: string; label: string; description: string; screens: string[]; workflows: string[];
  enabled: boolean; source: string; dependents: string[]; prerequisites: Check[]; blocked: boolean;
  updated_by: string | null; updated_by_email: string | null; updated_at: string | null; last_reason: string | null;
};
type Listing = { can_write: boolean; warning: string | null; flags: SeoFlag[]; legacy_flags: Array<{ name: string; value: string }> };
type AuditRow = {
  id: string; flag_name: string; old_state: { enabled?: boolean }; new_state: { enabled?: boolean };
  actor_user_id: string; actor_email: string | null; reason: string; created_at: string;
  prerequisites_snapshot?: { mode?: string; checks?: Check[] };
};
type BulkResult = { enabled: string[]; skipped: Array<{ name: string; reason: string; checks?: Check[] }> };
type Pending = { kind: 'toggle'; flag: SeoFlag } | { kind: 'all' };

const STATUS: Record<Check['status'], string> = { pass: '✅ Đạt', fail: '❌ Chưa đạt', unknown: 'Không kiểm được', no_data: 'Chưa có dữ liệu' };
const SOURCE: Record<string, string> = { db: 'lưu trong DB', env_override: 'bật bằng env', env_locked_off: 'env khoá tắt', default_off: 'mặc định tắt' };
const ERRORS: Record<string, string> = {
  env_locked_off: 'Cờ đang bị env khoá tắt.',
  already_enabled: 'Đang bật sẵn.',
  prerequisites_failed: 'Chưa đạt điều kiện bắt buộc.',
  reason_required: 'Lý do cần ít nhất 5 ký tự.',
  feature_flags_forbidden: 'Bạn không có quyền xem cờ SEO.',
  feature_flags_write_forbidden: 'Chỉ CEO được bật/tắt cờ SEO.',
  feature_flags_default_tenant_required: 'Chỉ quản lý được từ tenant mặc định.',
  default_tenant_missing: 'Chưa cấu hình tenant mặc định.',
  feature_flags_table_missing: 'Chưa có bảng lưu cờ.',
};
const LEGACY: Record<string, string> = { on: 'env bật', off: 'env tắt', unset: 'chưa đặt env', other: 'giá trị khác' };
const WARN = { background: '#fff4e0', color: '#7a4a00', border: '1px solid #f0c987', borderRadius: 6, padding: '8px 12px' };

const when = (value: string | null) => (value ? new Date(value).toLocaleString('vi-VN') : '—');
const onOff = (value?: boolean) => (value ? 'BẬT' : 'TẮT');
const explain = (code: string, checks?: Check[]) =>
  [ERRORS[code] ?? code, ...(checks ?? []).map((c) => `${c.label}: ${c.reason}`)].join(' ');

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}/api/v1/feature-flags/seo${path}`, {
    method,
    cache: 'no-store',
    headers: { Authorization: `Bearer ${getAccessToken() ?? ''}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(explain(String(data.error ?? `Lỗi ${res.status}`), data.checks));
  return data as T;
}

function CheckList({ checks }: { checks: Check[] }) {
  return (
    <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0', display: 'grid', gap: 6 }}>
      {checks.map((c) => (
        <li key={c.id} style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
          <strong>{STATUS[c.status]}</strong> · <span className="badge">{c.blocking ? 'Bắt buộc' : 'Cảnh báo'}</span> {c.label}
          <div style={{ opacity: 0.8 }}>{c.reason}</div>
          {c.customers?.length ? (
            <ul style={{ margin: '2px 0', paddingLeft: 18 }}>
              {c.customers.map((row) => (
                <li key={row.customer_id}>{row.customer_name || `Khách #${row.customer_id}`}: {row.active}/{row.total} site</li>
              ))}
            </ul>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function SeoFlagAdmin() {
  const [data, setData] = useState<Listing | null>(null);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [bulk, setBulk] = useState<BulkResult | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [reason, setReason] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [busy, setBusy] = useState(false);
  const auditSeq = useRef(0);
  const resultRef = useRef<HTMLDivElement>(null);

  const message = (e: unknown) => (e instanceof Error ? e.message : 'Có lỗi xảy ra');

  const load = useCallback(async () => {
    try {
      setData(await call<Listing>(''));
      setError('');
    } catch (e) {
      setError(message(e));
    }
  }, []);

  const loadAudit = useCallback(async (flag: string) => {
    const seq = ++auditSeq.current;
    try {
      const res = await call<{ items: AuditRow[] }>(`/audit${flag ? `?flag=${encodeURIComponent(flag)}` : ''}`);
      if (seq === auditSeq.current) setAudit(res.items ?? []);
    } catch (e) {
      if (seq === auditSeq.current) setError(message(e));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadAudit(filter); }, [filter, loadAudit]);
  useEffect(() => { if (notice || bulk) resultRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [notice, bulk]);

  function open(next: Pending) {
    setPending(next);
    setReason('');
    setDialogError('');
  }

  async function submit() {
    if (!pending || busy) return;
    setBusy(true);
    setDialogError('');
    try {
      if (pending.kind === 'all') {
        setBulk(await call<BulkResult>('/enable-all', 'POST', { reason }));
        setNotice('');
      } else {
        const { flag } = pending;
        await call(`/${encodeURIComponent(flag.name)}`, 'PUT', { enabled: !flag.enabled, reason });
        setBulk(null);
        setNotice(`Đã ${flag.enabled ? 'tắt' : 'bật'} ${flag.label}.`);
      }
      setPending(null);
      void loadSeoRuntimeFlags(true);
    } catch (e) {
      setDialogError(message(e));
    } finally {
      await Promise.all([load(), loadAudit(filter)]);
      setBusy(false);
    }
  }

  if (!data) return <p role={error ? 'alert' : 'status'}>{error || 'Đang tải cờ SEO…'}</p>;

  const labelOf = (name: string) => data.flags.find((f) => f.name === name)?.label ?? name;
  const phases = [...new Set(data.flags.map((f) => f.phase))];
  const eligible = data.flags.filter((f) => !f.enabled && !f.blocked && f.source !== 'env_locked_off');
  const target = pending?.kind === 'toggle' ? pending.flag : null;
  const dependents = target?.enabled ? data.flags.filter((f) => f.enabled && target.dependents.includes(f.name)) : [];
  const warnings = target && !target.enabled ? target.prerequisites.filter((c) => !c.blocking && !c.ok) : [];

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <section className="card">
        <h2 style={{ marginTop: 0 }}>Cờ báo cáo SEO</h2>
        <p><span className="badge">Áp dụng cho toàn hệ thống</span> {data.flags.filter((f) => f.enabled).length}/{data.flags.length} cờ đang bật. Thay đổi có hiệu lực trong tối đa 30 giây.</p>
        {data.warning ? <p role="alert" style={WARN}>{data.warning}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {data.can_write ? (
            <button type="button" className="btn btn-primary" onClick={() => open({ kind: 'all' })}>Bật tất cả đủ điều kiện ({eligible.length})</button>
          ) : <span>Chỉ đọc. Chỉ CEO được bật/tắt cờ SEO.</span>}
          <button type="button" className="btn btn-secondary" onClick={() => { void load(); void loadAudit(filter); }}>Kiểm tra lại điều kiện</button>
        </div>
        <div ref={resultRef}>
          {notice ? <p role="status">{notice}</p> : null}
          {bulk ? (
            <div role="status" style={{ marginTop: 12 }}>
              <strong>Đã bật {bulk.enabled.length} cờ</strong>
              <ul>{bulk.enabled.map((name) => <li key={name}>{labelOf(name)}</li>)}</ul>
              <strong>Bỏ qua {bulk.skipped.length} cờ</strong>
              <ul>{bulk.skipped.map((s) => <li key={s.name}>{labelOf(s.name)}: {explain(s.reason, s.checks)}</li>)}</ul>
            </div>
          ) : null}
        </div>
      </section>

      {phases.map((phase) => (
        <section key={phase}>
          <h2>{phase}</h2>
          <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 380px), 1fr))', alignItems: 'start' }}>
            {data.flags.filter((f) => f.phase === phase).map((flag) => {
              const locked = flag.source === 'env_locked_off';
              const required = flag.prerequisites.filter((c) => c.blocking);
              const optional = flag.prerequisites.filter((c) => !c.blocking);
              const unmet = optional.filter((c) => !c.ok).length;
              return (
                <article key={flag.name} className="card" aria-label={flag.label}>
                  <h3 style={{ margin: 0 }}>{flag.label}</h3>
                  <code style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{flag.name}</code>
                  <p>{flag.description}</p>
                  <p style={{ fontSize: 13 }}>Màn hình: {flag.screens.join(', ')}<br />Workflow: {flag.workflows.join(', ') || 'Không có'}</p>
                  <p>
                    <span className="badge" style={flag.enabled ? { background: '#d9f2e1', color: '#17602f' } : undefined}>{onOff(flag.enabled)}</span>{' '}
                    · {SOURCE[flag.source] ?? flag.source} (<code>{flag.source}</code>)
                  </p>
                  <p style={{ fontSize: 13 }}>
                    Lần đổi gần nhất: {flag.updated_at ? `${flag.updated_by_email || flag.updated_by || '—'} · ${when(flag.updated_at)}` : 'chưa có'}
                    {flag.last_reason ? ` · ${flag.last_reason}` : ''}
                  </p>
                  <details open={flag.blocked}>
                    <summary>Điều kiện bắt buộc: {required.filter((c) => c.ok).length}/{required.length} đạt</summary>
                    <CheckList checks={required} />
                  </details>
                  {optional.length ? (
                    <details>
                      <summary>Điều kiện cảnh báo: {unmet ? `${unmet}/${optional.length} cần lưu ý` : `${optional.length}/${optional.length} đạt`}</summary>
                      <CheckList checks={optional} />
                    </details>
                  ) : null}
                  {data.can_write ? (
                    <div style={{ marginTop: 12 }}>
                      <button
                        type="button"
                        className={flag.enabled ? 'btn btn-secondary' : 'btn btn-primary'}
                        disabled={!flag.enabled && (flag.blocked || locked)}
                        style={!flag.enabled && (flag.blocked || locked) ? { opacity: 0.4, cursor: 'not-allowed' } : undefined}
                        onClick={() => open({ kind: 'toggle', flag })}
                      >
                        {flag.enabled ? 'Tắt' : 'Bật'}
                      </button>
                      {!flag.enabled && (locked || flag.blocked) ? (
                        <p style={{ fontSize: 12, margin: '6px 0 0' }}>{locked ? ERRORS.env_locked_off : 'Chưa bật được vì thiếu điều kiện bắt buộc.'}</p>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        </section>
      ))}

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Lịch sử cờ SEO</h2>
        <select className="input" aria-label="Lọc lịch sử theo cờ SEO" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">Tất cả cờ SEO</option>
          {data.flags.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
        </select>
        {audit.length ? (
          <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 10 }}>
            {audit.map((row) => {
              const checks = row.prerequisites_snapshot?.checks ?? [];
              return (
                <li key={row.id}>
                  <strong>{labelOf(row.flag_name)}</strong>: {onOff(row.old_state?.enabled)} → {onOff(row.new_state?.enabled)}
                  {row.prerequisites_snapshot?.mode === 'enable_all' ? ' (bật tất cả)' : ''}
                  <div style={{ fontSize: 13 }}>{row.actor_email || row.actor_user_id} · {when(row.created_at)} · {row.reason}</div>
                  {checks.length ? (
                    <details><summary>Điều kiện lúc đổi ({checks.filter((c) => c.ok).length}/{checks.length} đạt)</summary><CheckList checks={checks} /></details>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : <p>Chưa có thay đổi nào.</p>}
      </section>

      {data.legacy_flags.length ? (
        <details className="card">
          <summary>Cờ module SEO cũ (chỉ đọc)</summary>
          <ul>{data.legacy_flags.map((f) => <li key={f.name}><code>{f.name}</code>: {LEGACY[f.value] ?? f.value}</li>)}</ul>
        </details>
      ) : null}

      {pending ? (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(20, 28, 20, 0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}
          onKeyDown={(e) => { if (e.key === 'Escape' && !busy) setPending(null); }}
        >
          <div className="card" role="dialog" aria-modal="true" aria-label="Xác nhận đổi cờ SEO" style={{ width: 'min(520px, 92vw)', maxHeight: '88vh', overflow: 'auto', padding: 16 }}>
            <h3 style={{ marginTop: 0 }}>{target ? `${target.enabled ? 'Tắt' : 'Bật'} ${target.label}` : 'Bật tất cả đủ điều kiện'}</h3>
            <p>Áp dụng cho toàn hệ thống.</p>
            {!target ? <p>Sẽ bật {eligible.length} cờ theo thứ tự GĐ1 → GĐ4: {eligible.map((f) => f.label).join(', ') || 'không có'}.</p> : null}
            {dependents.length ? (
              <div role="alert" style={WARN}>
                Các cờ đang bật sau phụ thuộc cờ này và vẫn giữ nguyên trạng thái:
                <ul style={{ margin: '4px 0' }}>{dependents.map((f) => <li key={f.name}>{f.label}</li>)}</ul>
              </div>
            ) : null}
            {warnings.length ? (
              <div style={WARN}>
                Còn {warnings.length} cảnh báo (không chặn bật):
                <ul style={{ margin: '4px 0' }}>{warnings.map((c) => <li key={c.id}>{c.label}: {c.reason}</li>)}</ul>
              </div>
            ) : null}
            <label style={{ display: 'grid', gap: 4, margin: '12px 0' }}>
              Lý do (tối thiểu 5 ký tự)
              <input autoFocus className="input" style={{ padding: '8px 10px', border: '1px solid #b9c2b5', borderRadius: 6 }} aria-label="Lý do" value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            {dialogError ? <p role="alert" style={{ color: '#a32020' }}>{dialogError}</p> : null}
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn btn-primary" disabled={reason.trim().length < 5 || busy} onClick={() => { void submit(); }}>Xác nhận</button>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setPending(null)}>Hủy</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
