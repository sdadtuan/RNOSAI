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
  const live = run && (run.status === 'running');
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

      {run?.status === 'waiting_human' && run.handoff_reason ? (
        <div className="banner banner-warning" style={{ marginTop: 8 }}>
          <b>Chờ người xử lý{currentStep ? ` — ${currentStep.label}` : ''}:</b> {run.handoff_reason}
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
            {run ? (
              <Link href={`/crm/ceo/ai-agent?run=${run.id}`} className="btn btn-sm btn-secondary">
                Màn duyệt CEO
              </Link>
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
                      {s.handoff_reason && s.status !== 'done' ? (
                        <span className="muted" style={{ fontSize: '0.78rem' }}>— {s.handoff_reason}</span>
                      ) : null}
                    </span>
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
                    {currentStep?.step_key === 'ceo_package' || currentStep?.step_key === 'final_review' ? 'Gửi duyệt lại' : 'Đã xử lý xong — tiếp tục'}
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
