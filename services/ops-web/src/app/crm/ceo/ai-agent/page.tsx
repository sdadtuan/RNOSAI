'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { StaffPageShell } from '@/components/layout';
import { AiAgentBadge } from '@/components/crm/ai-orchestrator/AiAgentBadge';
import { useStaffAuth } from '@/components/crm/ai-orchestrator/useCeoAuth';
import { aiOrchApi, formatVnd, type AiRun, type AiRunEvent, type AiRunListItem } from '@/lib/crm/ai-orchestrator-api';

const FILTERS: Array<{ key: string; label: string }> = [
  { key: 'waiting_ceo', label: 'Chờ CEO duyệt gói' },
  { key: 'waiting_final_review', label: 'Chờ duyệt cuối' },
  { key: 'waiting_human', label: 'Chờ người xử lý' },
  { key: 'running', label: 'AI đang xử lý' },
  { key: '', label: 'Tất cả' },
];

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function list(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))) : [];
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ border: '1px solid #e4e7ec', borderRadius: 10, padding: '0.75rem 1rem', marginTop: 12 }}>
      <h3 style={{ margin: '0 0 0.5rem' }}>{title}</h3>
      {children}
    </section>
  );
}

function Bullets({ items }: { items: string[] }) {
  if (!items.length) return <p className="muted">—</p>;
  return (
    <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
      {items.map((t, i) => (
        <li key={i}>{t}</li>
      ))}
    </ul>
  );
}

function RunDetail({ token, runId, onChanged }: { token: string; runId: number; onChanged: () => void }) {
  const [run, setRun] = useState<AiRun | null>(null);
  const [events, setEvents] = useState<AiRunEvent[]>([]);
  const [notes, setNotes] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await aiOrchApi.runDetail(token, runId);
      setRun(d.run);
      setEvents(d.events);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [token, runId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setErr('');
    try {
      await fn();
      setNotes('');
      await load();
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!run) return err ? <div className="banner banner-error">{err}</div> : <p className="muted">Đang tải…</p>;
  const ctx = run.context_json ?? {};
  const brief = rec(ctx.brief);
  const solution = rec(ctx.solution);
  const quote = rec(ctx.quote);
  const contract = rec(ctx.contract);
  const summary = rec(ctx.summary);
  const qa = rec(ctx.qa);
  const mp = rec(ctx.mp_draft);
  const content = rec(ctx.content);
  const quoteLines = Array.isArray(quote.lines) ? (quote.lines as Array<Record<string, unknown>>) : [];

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0 }}>
          Run #{run.id} — <Link href={`/crm/leads/${run.lead_id}`}>Lead #{run.lead_id}</Link>
        </h2>
        <AiAgentBadge badge={run.badge} label={run.badge_label} />
        <span className="muted" style={{ fontSize: '0.8rem' }}>
          Chính sách duyệt: {run.approval_policy === 'ceo_only' ? 'Thẳng CEO (bỏ AM / Leader / GDKD)' : 'Chuỗi duyệt chuẩn'}
        </span>
      </div>
      {err ? <div className="banner banner-error" style={{ marginTop: 8 }}>{err}</div> : null}
      {run.handoff_reason && run.status === 'waiting_human' ? (
        <div className="banner banner-warning" style={{ marginTop: 8 }}>
          <b>Chờ người xử lý:</b> {run.handoff_reason}
        </div>
      ) : null}

      {run.status === 'waiting_ceo' || run.status === 'waiting_final_review' ? (
        <Section title={run.status === 'waiting_ceo' ? 'CEO duyệt gói (giải pháp + báo giá + hợp đồng + KH Marketing)' : 'Duyệt cuối (content / hình ảnh / video)'}>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Ghi chú / lý do (bắt buộc khi từ chối)"
            rows={3}
            style={{ width: '100%' }}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() =>
                void act(() =>
                  run.status === 'waiting_ceo'
                    ? aiOrchApi.ceoDecision(token, run.id, 'approve', notes)
                    : aiOrchApi.finalDecision(token, run.id, 'approve', notes),
                )
              }
            >
              {run.status === 'waiting_ceo' ? 'Duyệt — triển khai Marketing' : 'Duyệt — hoàn thành dự án'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy || !notes.trim()}
              title={!notes.trim() ? 'Nhập lý do từ chối' : ''}
              onClick={() =>
                void act(() =>
                  run.status === 'waiting_ceo'
                    ? aiOrchApi.ceoDecision(token, run.id, 'reject', notes)
                    : aiOrchApi.finalDecision(token, run.id, 'reject', notes),
                )
              }
            >
              Từ chối — trả về người xử lý
            </button>
          </div>
        </Section>
      ) : null}

      <Section title="Tóm tắt trình CEO">
        {summary.headline ? <p style={{ fontWeight: 700 }}>{String(summary.headline)}</p> : null}
        <div style={{ whiteSpace: 'pre-wrap' }}>{String(summary.summary_markdown ?? '—')}</div>
        {list(summary.decision_points).length ? (
          <>
            <h4>Điểm cần quyết định</h4>
            <Bullets items={list(summary.decision_points)} />
          </>
        ) : null}
        {list(summary.risks).length ? (
          <>
            <h4>Rủi ro</h4>
            <Bullets items={list(summary.risks)} />
          </>
        ) : null}
        {summary.recommendation ? <p><b>Đề xuất:</b> {String(summary.recommendation)}</p> : null}
      </Section>

      <Section title="Brief khách hàng">
        <p><b>{String(brief.customer_name ?? '')}</b> {brief.industry ? `— ${String(brief.industry)}` : ''}</p>
        <Bullets items={[...list(brief.needs), ...list(brief.goals)]} />
      </Section>

      <Section title="Giải pháp">
        <p><b>{String(solution.title ?? '')}</b></p>
        <div style={{ whiteSpace: 'pre-wrap' }}>{String(solution.executive_overview ?? '')}</div>
        <Bullets items={list(solution.scope_items)} />
      </Section>

      <Section title="Báo giá (giá lấy từ bảng giá CRM)">
        <p>
          Tổng: <b>{formatVnd(quote.total_vnd)}</b> · Gói: {String(quote.package_tier ?? '—')}
          {quote.proposal_id ? (
            <>
              {' '}· <Link href={`/crm/proposals/${String(quote.proposal_id)}`}>Mở báo giá #{String(quote.proposal_id)}</Link>
            </>
          ) : null}
        </p>
        {quoteLines.length ? (
          <table className="table" style={{ width: '100%', fontSize: '0.85rem' }}>
            <thead>
              <tr>
                <th align="left">Dịch vụ</th>
                <th align="left">Gói</th>
                <th align="right">Thành tiền</th>
              </tr>
            </thead>
            <tbody>
              {quoteLines.map((l, i) => (
                <tr key={i}>
                  <td>{String(l.dv_code ?? l.service_slug ?? '')}</td>
                  <td>{String(l.package_tier ?? '')}</td>
                  <td align="right">{formatVnd(l.final_price_vnd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {quote.rationale ? <p className="muted">{String(quote.rationale)}</p> : null}
      </Section>

      <Section title="Hợp đồng (từ mẫu HĐ chuẩn)">
        <p>
          <b>{String(contract.contract_title ?? '')}</b> {contract.contract_id ? `· HĐ #${String(contract.contract_id)}` : ''}
        </p>
        <Bullets items={list(contract.key_terms)} />
        {contract.payment_terms ? <p><b>Thanh toán:</b> {String(contract.payment_terms)}</p> : null}
        {list(contract.risks).length ? (
          <>
            <h4>Rủi ro pháp lý</h4>
            <Bullets items={list(contract.risks)} />
          </>
        ) : null}
      </Section>

      <Section title="Kế hoạch Marketing (nháp AI)">
        <p><b>Mục tiêu:</b> {String(rec(mp.brief).goals ?? '—')}</p>
        <p><b>Chiến lược:</b> {String(rec(mp.strategy).direction ?? '—')}</p>
        <p><b>Content pillar:</b> {String(rec(mp.content).pillars ?? '—')}</p>
        {ctx.mp_plan_id ? <Link href={`/crm/marketing-plan/${String(ctx.mp_plan_id)}`}>Mở Marketing Plan chính thức</Link> : null}
      </Section>

      <Section title="AI tự kiểm tra">
        <p>Kết quả: {qa.pass === false ? 'Có vấn đề' : qa.pass === true ? 'Đạt' : '—'} {qa.score != null ? `· Điểm ${String(qa.score)}` : ''}</p>
        <Bullets items={[...list(qa.blocking_issues), ...list(qa.warnings)]} />
      </Section>

      {Array.isArray(content.items) && content.items.length ? (
        <Section title="Sản phẩm content / hình ảnh / video">
          <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
            {(content.items as Array<Record<string, unknown>>).map((it) => (
              <li key={String(it.id)}>
                #{String(it.id)} · {String(it.channel)} / {String(it.format)} · draft: {String(it.draft_status ?? '—')} · copy: {String(it.copy_status ?? '—')}
              </li>
            ))}
          </ul>
          <p className="muted" style={{ fontSize: '0.8rem' }}>Xem / chỉnh chi tiết trong Content OS của lifecycle #{String(ctx.lifecycle_id ?? '—')}.</p>
        </Section>
      ) : null}

      <Section title="Các bước">
        <ol style={{ margin: 0, paddingLeft: '1.2rem' }}>
          {run.steps.map((s) => (
            <li key={s.step_key} style={{ marginBottom: 2 }}>
              {s.label} <AiAgentBadge badge={s.badge} label={s.badge_label} compact />{' '}
              {s.handoff_reason && s.status !== 'done' ? <span className="muted">— {s.handoff_reason}</span> : null}
            </li>
          ))}
        </ol>
      </Section>

      <Section title="Nhật ký">
        <ul style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.85rem' }}>
          {events.map((e) => (
            <li key={e.id}>
              <span className="muted">{new Date(e.created_at).toLocaleString('vi-VN')}</span> · {e.actor} · {e.message}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

function AiAgentCeoInner() {
  const { user, token, logout } = useStaffAuth('/crm/ceo/ai-agent');
  const params = useSearchParams();
  const router = useRouter();
  const selected = Number(params.get('run') ?? 0) || null;
  const [filter, setFilter] = useState('waiting_ceo');
  const [rows, setRows] = useState<AiRunListItem[]>([]);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    try {
      setRows(await aiOrchApi.listRuns(token, filter || undefined));
      setErr('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [token, filter]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <StaffPageShell user={user} onLogout={logout} breadcrumb={[{ label: 'CEO', href: '/crm/ceo' }, { label: 'AI Agent quản lý' }]} width="wide">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>AI Agent quản lý — màn duyệt</h1>
        <span style={{ flex: 1 }} />
        <Link href="/crm/ceo/ai-agent/settings" className="btn btn-secondary btn-sm">
          Cài đặt chế độ AI
        </Link>
      </div>
      <div style={{ display: 'flex', gap: 6, margin: '0.75rem 0', flexWrap: 'wrap' }}>
        {FILTERS.map((f) => (
          <button key={f.key} type="button" className={`btn btn-sm ${filter === f.key ? 'btn-primary' : ''}`} onClick={() => setFilter(f.key)}>
            {f.label}
          </button>
        ))}
      </div>
      {err ? <div className="banner banner-error">{err}</div> : null}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(260px, 360px) 1fr', gap: 16, alignItems: 'start' }}>
        <div style={{ display: 'grid', gap: 6 }}>
          {rows.length === 0 ? <p className="muted">Không có deal nào.</p> : null}
          {rows.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => router.replace(`/crm/ceo/ai-agent?run=${r.id}`)}
              style={{
                textAlign: 'left',
                border: `1px solid ${selected === r.id ? '#6941c6' : '#e4e7ec'}`,
                borderRadius: 8,
                padding: '0.5rem 0.75rem',
                background: '#fff',
                cursor: 'pointer',
              }}
            >
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <b>#{r.lead_id}</b> {r.lead_name}
                <span style={{ flex: 1 }} />
                <AiAgentBadge badge={r.badge} label={r.badge_label} compact />
              </div>
              <div className="muted" style={{ fontSize: '0.8rem' }}>
                {r.current_step_label ?? '—'} · {formatVnd(r.quote_total_vnd)}
              </div>
              {r.summary_headline ? <div style={{ fontSize: '0.8rem' }}>{r.summary_headline}</div> : null}
            </button>
          ))}
        </div>
        <div>{selected && token ? <RunDetail key={selected} token={token} runId={selected} onChanged={() => void load()} /> : <p className="muted">Chọn một deal để xem gói.</p>}</div>
      </div>
    </StaffPageShell>
  );
}

export default function AiAgentCeoPage() {
  return (
    <Suspense fallback={<p className="muted">Đang tải…</p>}>
      <AiAgentCeoInner />
    </Suspense>
  );
}
