'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  AI_MODE_OPTIONS,
  aiOrchApi,
  formatVnd,
  type AiDealState,
  type AiMode,
} from '@/lib/crm/ai-orchestrator-api';
import { AiAgentBadge } from './AiAgentBadge';


/** Turn raw error codes / English fragments into plain Vietnamese for the deal card. */
export function plainReasonVi(reason: string | null | undefined): string {
  let r = String(reason ?? '');
  const map: Array<[RegExp, string]> = [
    [/Không tạo được báo giá từ bảng giá:\s*qt_unresolved_staff/g, 'Không lưu được báo giá: chưa xác định được nhân viên tạo báo giá (lỗi phân quyền hệ thống)'],
    [/idempotency_key_required/g, 'thiếu mã chống tạo trùng khi lưu báo giá (lỗi hệ thống)'],
    [/qt_unresolved_staff/g, 'chưa xác định được nhân viên tạo (lỗi phân quyền hệ thống)'],
    [/LLM HTTP 429:[^\n]*exceeded your current quota[^\n]*/g, 'AI đã hết hạn mức/quota'],
    [/LLM HTTP 429/g, 'AI bị giới hạn tần suất (429)'],
    [/LLM HTTP 503[^\n]*/g, 'AI đang quá tải (503), vui lòng thử lại sau'],
    [/LLM HTTP 50[024][^\n]*/g, 'Máy chủ AI gặp lỗi tạm thời'],
    [/LLM HTTP 40[13][^\n]*/g, 'API key của AI không hợp lệ hoặc không có quyền'],
    [/LLM HTTP 402[^\n]*/g, 'Tài khoản AI chưa có thanh toán/hết tiền'],
    [/no credits remaining[^\n]*/g, 'tài khoản AI hết tiền'],
  ];
  for (const [re, to] of map) r = r.replace(re, to);
  return r.replace(/\s+/g, ' ').trim();
}

const DRAFT_LABELS: Record<string, string> = {
  brief: 'Brief', solution: 'Giải pháp', quote: 'Báo giá', quote_draft: 'Bản nháp báo giá AI (chưa lưu vào CRM)',
  contract: 'Hợp đồng', contract_draft: 'Bản nháp hợp đồng AI (chưa lưu vào CRM)', marketing_plan: 'Marketing Plan',
  qa: 'Kiểm tra QA', summary: 'Tóm tắt',
};
const META_KEYS = new Set(['model', 'stub', 'provider', 'provider_label', 'fallback', 'failovers', 'llm_used', 'retry', 'save_error']);

type StepLike = { step_key: string; status: string; output_json: Record<string, unknown>; handoff_reason: string | null; error_text: string | null };

function StepDetails({ step, runContext, leadId }: { step: StepLike; runContext: Record<string, unknown>; leadId?: number }) {
  const o = (step.output_json ?? {}) as Record<string, unknown>;
  const draft: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (!META_KEYS.has(k)) draft[k] = v;
  const ctxKey: Record<string, string> = { brief: 'brief', solution: 'solution', quote: 'quote', contract: 'contract', marketing_plan_draft: 'mp_draft', qa_check: 'qa', exec_summary: 'summary' };
  const ck = ctxKey[step.step_key];
  if (!Object.keys(draft).length && ck && runContext?.[ck] && step.status !== 'pending') draft[ck] = runContext[ck];
  const hasDraft = Object.keys(draft).length > 0;
  const q = (o.quote ?? runContext?.quote) as Record<string, unknown> | undefined;
  const c = (o.contract ?? runContext?.contract) as Record<string, unknown> | undefined;
  const proposalId = Number(q?.proposal_id ?? 0);
  const contractId = Number(c?.contract_id ?? 0);
  const planId = Number(o.plan_id ?? (step.step_key === 'marketing_plan' ? runContext?.mp_plan_id : 0) ?? 0);
  const links: Array<{ href: string; label: string }> = [];
  if (step.step_key === 'quote' && proposalId > 0) links.push({ href: '/crm/proposals/' + proposalId, label: 'Mở báo giá #' + proposalId });
  if (['solution', 'solution_submit', 'solution_review', 'quote', 'quote_submit', 'quote_review'].includes(step.step_key) && step.status !== 'pending') {
    if (leadId) links.push({ href: '/crm/leads/' + leadId, label: 'Mở màn Solution / Báo giá của deal' });
  }
  if (step.step_key === 'contract' && contractId > 0) links.push({ href: '/crm/account-management/contracts/' + contractId, label: 'Mở hợp đồng #' + contractId });
  if ((step.step_key === 'marketing_plan' || step.step_key === 'marketing_plan_draft') && planId > 0) links.push({ href: '/crm/marketing-plan/' + planId, label: 'Mở Marketing Plan #' + planId });
  const reason = step.status !== 'done' ? step.handoff_reason || step.error_text : null;
  const failovers = Array.isArray(o.failovers) ? (o.failovers as Array<Record<string, unknown>>) : [];
  if (!reason && !hasDraft && !links.length && !failovers.length) return null;
  return (
    <div style={{ margin: '2px 0 4px 0', display: 'grid', gap: 2 }}>
      {reason ? <div style={{ fontSize: '0.8rem', color: '#b42318' }}>Lý do: {plainReasonVi(reason)}</div> : null}
      {failovers.length ? (
        <div className="muted" style={{ fontSize: '0.76rem' }}>
          Đã chuyển AI dự phòng: {failovers.map((f) => String(f.from ?? '') + (f.class === 'billing_auth' ? ' (lỗi key/hết tiền)' : ' (lỗi tạm thời)')).join(', ')}
        </div>
      ) : null}
      {links.length ? (
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {links.map((l) => (
            <Link key={l.href} href={l.href} style={{ fontSize: '0.8rem' }}>{l.label} →</Link>
          ))}
        </div>
      ) : null}
      {hasDraft ? (
        <details>
          <summary style={{ cursor: 'pointer', fontSize: '0.8rem' }}>Xem bản nháp AI</summary>
          <div style={{ background: '#f8fafc', border: '1px solid #e5e7eb', borderRadius: 6, padding: 8, marginTop: 4, maxHeight: 360, overflow: 'auto' }}>
            {Object.entries(draft).map(([k, v]) => (
              <div key={k} style={{ marginBottom: 6 }}>
                <div style={{ fontWeight: 600, fontSize: '0.78rem' }}>{DRAFT_LABELS[k] ?? k}</div>
                <ReadableJson value={v} />
              </div>
            ))}
            {typeof o.save_error === 'string' ? <div style={{ fontSize: '0.76rem', color: '#b42318' }}>Lỗi khi lưu vào CRM: {plainReasonVi(o.save_error)}</div> : null}
          </div>
        </details>
      ) : null}
    </div>
  );
}

function ReadableJson({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value === null || value === undefined || value === '') return <span className="muted" style={{ fontSize: '0.78rem' }}>—</span>;
  if (typeof value !== 'object') return <span style={{ fontSize: '0.8rem', whiteSpace: 'pre-wrap' }}>{typeof value === 'boolean' ? (value ? 'Có' : 'Không') : String(value)}</span>;
  if (Array.isArray(value)) {
    if (!value.length) return <span className="muted" style={{ fontSize: '0.78rem' }}>(trống)</span>;
    return (
      <ul style={{ margin: '2px 0', paddingLeft: 18 }}>
        {value.map((v, i) => (
          <li key={i}><ReadableJson value={v} depth={depth + 1} /></li>
        ))}
      </ul>
    );
  }
  return (
    <div style={{ paddingLeft: depth ? 8 : 0 }}>
      {Object.entries(value as Record<string, unknown>).map(([k, v]) => (
        <div key={k} style={{ fontSize: '0.8rem' }}>
          <span style={{ fontWeight: 500 }}>{k}: </span>
          <ReadableJson value={v} depth={depth + 1} />
        </div>
      ))}
    </div>
  );
}

/** "AI Agent quản lý" panel on the deal (lead) page: per-deal mode override, run progress, handoff actions. */
export function AiOrchestratorDealCard({ token, leadId }: { token: string; leadId: number }) {
  const [state, setState] = useState<AiDealState | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await aiOrchApi.dealState(token, leadId);
      setState(s);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [token, leadId]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = state?.run ?? null;
  // Refresh often while the AI works; while it waits for Sales/CEO the card refreshes when reopened.
  const live = run && run.status === 'running' && !run.waiting_on;
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void load(), 8000);
    return () => clearInterval(t);
  }, [live, load]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await fn();
      setNote('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!state && !error) return null;
  const overrideMode = state?.override?.mode ?? '';
  const activeRun = run && run.status !== 'completed' && run.status !== 'cancelled';
  const currentStep = run?.steps.find((s) => s.step_key === run.current_step) ?? null;

  return (
    <section
      className="card-inner"
      data-testid="ai-orchestrator-deal-card"
      style={{ marginTop: '0.75rem', border: '1px solid #e4e7ec', borderRadius: 10, padding: '0.75rem 1rem' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong>🤖 AI Agent quản lý</strong>
        {run ? <AiAgentBadge badge={run.badge} label={run.badge_label} /> : <AiAgentBadge badge="pending" label="Chưa chạy" />}
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          Chế độ deal: <b>{AI_MODE_OPTIONS.find((m) => m.key === state?.deal_mode)?.label ?? '—'}</b>
          {state?.override?.mode ? ' (ghi đè riêng deal)' : ' (theo cài đặt chung)'}
        </span>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-sm" onClick={() => setOpen((v) => !v)}>
          {open ? 'Thu gọn' : 'Chi tiết'}
        </button>
      </div>

      {error ? (
        <div className="banner banner-error" style={{ marginTop: 8 }}>
          {error}
        </div>
      ) : null}

      {run?.status === 'running' && currentStep?.status === 'ai_running' && (currentStep.output_json as { retry?: { label?: string } })?.retry?.label ? (
        <div className="banner banner-warning" style={{ marginTop: 8 }}>
          {(currentStep.output_json as { retry?: { label?: string } }).retry?.label}
        </div>
      ) : null}

      {run?.waiting_on ? (
        <div className="banner banner-info" style={{ marginTop: 8 }} data-testid="ai-orch-waiting-on">
          <b>Bước hiện tại: {currentStep?.label ?? run.waiting_on.label}</b> — đang chờ <b>{run.waiting_on.who}</b>: {run.waiting_on.label}.{' '}
          <Link href={run.waiting_on.href}>Mở màn xử lý →</Link>
        </div>
      ) : null}

      {run?.context_json?.files ? (
        <div className="muted" style={{ marginTop: 6, fontSize: '0.82rem' }} data-testid="ai-orch-files">
          Hồ sơ: Solution {(() => { const f = run.context_json.files as Record<string, unknown>; return f.solution || f.solution_pdf ? '✓' : '—'; })()} · Báo giá Excel{' '}
          {(run.context_json.files as Record<string, unknown>).quote_xlsx ? '✓' : '—'} · Hợp đồng DOCX{' '}
          {(run.context_json.files as Record<string, unknown>).contract_docx ? '✓' : '—'}{' '}
          <Link href={'/crm/leads/' + leadId}>(xem trong hồ sơ deal)</Link>
        </div>
      ) : null}

      {run?.status === 'waiting_human' && run.handoff_reason ? (
        <div className="banner banner-warning" style={{ marginTop: 8 }}>
          <b>Chờ người xử lý{currentStep ? ` — ${currentStep.label}` : ''}:</b> {plainReasonVi(run.handoff_reason)}
        </div>
      ) : null}

      {open ? (
        <div style={{ marginTop: 10 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ fontSize: '0.85rem' }}>
              Ghi đè chế độ cho deal này:{' '}
              <select
                value={overrideMode}
                disabled={busy}
                onChange={(e) => {
                  const v = e.target.value as AiMode | '';
                  void act(() => aiOrchApi.saveOverride(token, leadId, { mode: v || null }));
                }}
              >
                <option value="">Theo cài đặt chung</option>
                {AI_MODE_OPTIONS.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            {!activeRun ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || state?.deal_mode === 'manual'}
                title={state?.deal_mode === 'manual' ? 'Deal đang Thủ công' : 'Chạy AI Agent cho deal này ngay'}
                onClick={() => void act(() => aiOrchApi.start(token, leadId))}
              >
                Khởi chạy AI Agent
              </button>
            ) : null}
          </div>

          {run ? (
            <>
              <ol style={{ margin: '0.75rem 0 0', paddingLeft: '1.2rem', display: 'grid', gap: 4 }}>
                {run.steps.map((s) => (
                  <li key={s.step_key} style={{ fontSize: '0.88rem' }}>
                    <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span style={{ minWidth: 190, fontWeight: s.step_key === run.current_step ? 700 : 400 }}>{s.label}</span>
                      <AiAgentBadge badge={s.badge} label={s.badge_label} compact />
                      {s.mode && s.stage ? (
                        <span className="muted" style={{ fontSize: '0.75rem' }}>
                          {AI_MODE_OPTIONS.find((m) => m.key === s.mode)?.label}
                        </span>
                      ) : null}
                      {(() => {
                        const o = (s.output_json ?? {}) as { llm_used?: { provider?: string; model?: string; label?: string }; provider?: string; provider_label?: string; model?: string; failovers?: unknown[] };
                        const prov = o.llm_used?.provider ?? o.provider;
                        const model = o.llm_used?.model ?? o.model;
                        if (!prov && !model) return null;
                        const label = o.llm_used?.label ?? o.provider_label ?? (prov === 'openai' ? 'ChatGPT' : prov === 'gemini' ? 'Gemini' : prov === 'custom' ? 'AI khác' : prov ?? '');
                        const fo = Array.isArray(o.failovers) ? o.failovers.length : 0;
                        return (
                          <span className="muted" style={{ fontSize: '0.75rem' }} title={fo ? 'Đã chuyển dự phòng ' + fo + ' lần' : undefined}>
                            {label}{model ? ' · ' + model : ''}{fo ? ' (dự phòng)' : ''}
                          </span>
                        );
                      })()}
                      {s.status === 'ai_running' && typeof (s.output_json as Record<string, unknown>)?.retry === 'object' && (s.output_json as { retry?: { label?: string; next_at?: string } }).retry ? (
                        <span style={{ fontSize: '0.78rem', color: '#b54708' }}>
                          — {(s.output_json as { retry?: { label?: string } }).retry?.label ?? 'Đang thử lại do AI quá tải'}
                          {(s.output_json as { retry?: { next_at?: string } }).retry?.next_at
                            ? ' (lúc ' + new Date(String((s.output_json as { retry?: { next_at?: string } }).retry?.next_at)).toLocaleTimeString('vi-VN') + ')'
                            : ''}
                        </span>
                      ) : null}
                      {s.handoff_reason && s.status !== 'done' ? (
                        <span className="muted" style={{ fontSize: '0.78rem' }}>— {s.handoff_reason}</span>
                      ) : null}
                    </span>
                    <StepDetails step={s} leadId={leadId} runContext={(run.context_json ?? {}) as Record<string, unknown>} />
                  </li>
                ))}
              </ol>
              {run.context_json?.quote ? (
                <p style={{ margin: '0.5rem 0 0', fontSize: '0.85rem' }}>
                  Báo giá (từ bảng giá CRM): <b>{formatVnd((run.context_json.quote as Record<string, unknown>).total_vnd)}</b>
                </p>
              ) : null}
              {run.status === 'waiting_human' ? (
                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Ghi chú (tuỳ chọn)"
                    style={{ minWidth: 240 }}
                  />
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void act(() => aiOrchApi.resume(token, run.id, note))}>
                    Đã xử lý xong — tiếp tục
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void act(() => aiOrchApi.retry(token, run.id))}>
                    Cho AI làm lại bước này
                  </button>
                </div>
              ) : null}
              {activeRun ? (
                <div style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm('Dừng AI Agent cho deal này?')) void act(() => aiOrchApi.cancel(token, run.id, note));
                    }}
                  >
                    Dừng AI Agent
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <p className="muted" style={{ margin: '0.5rem 0 0', fontSize: '0.85rem' }}>
              AI Agent tự chạy khi deal chuyển sang trạng thái: {state?.settings.trigger_statuses.join(', ')} (nếu chế độ khác Thủ công).
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}
