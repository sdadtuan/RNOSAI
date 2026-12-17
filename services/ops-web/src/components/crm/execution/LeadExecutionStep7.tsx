'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { activateExecution, fetchExecutionSummary, type MxSummary } from '@/lib/crm/execution-api';
import { ExecutionCards, Timeline } from './mx-ui';
import './execution-workspace.css';

/**
 * Bước 7 “Triển khai” cho Lead có cổng Marketing Plan (mp_gate_required).
 * - Chưa duyệt MP: im lặng.
 * - Đã duyệt, chưa bấm Triển Khai: card thông báo + nút Triển Khai (Marketing Leader).
 * - Đã kích hoạt: timeline + 4 thẻ + mở Không gian Triển khai.
 */
export function LeadExecutionStep7({
  token,
  leadId,
  compact,
  onActivated,
}: {
  token: string;
  leadId: number;
  compact?: boolean;
  onActivated?: () => void;
}) {
  const [data, setData] = useState<MxSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await fetchExecutionSummary(token, leadId));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Không tải được trạng thái Triển khai');
    } finally {
      setLoading(false);
    }
  }, [token, leadId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onActivate() {
    if (!data) return;
    if (!window.confirm('Bấm Triển Khai: hệ thống sẽ tạo đầu việc từ mục 07 của Marketing Plan đã duyệt và thông báo cho nhân sự. Tiếp tục?')) return;
    setBusy(true);
    setError('');
    try {
      const out = await activateExecution(token, leadId);
      setData(out.summary);
      onActivated?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Không kích hoạt được');
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <div className="mxw" style={{ background: 'transparent' }}><p className="mxw-note">Đang tải Triển khai…</p></div>;
  if (!data) return error ? <div className="mxw" style={{ background: 'transparent' }}><p className="mxw-msg mxw-msg--err">{error}</p></div> : null;

  const plan = data.plan;
  const planLink = plan ? (
    <Link className="mxw-btn" href={plan.href}>
      Xem Marketing Plan đã duyệt
    </Link>
  ) : null;

  return (
    <div className="mxw mxw-step7" style={{ background: 'transparent' }} data-testid="lead-execution-step7" data-state={data.state}>
      {error ? <p className="mxw-msg mxw-msg--err">{error}</p> : null}

      {data.state === 'not_ready' || data.state === 'no_plan' ? (
        <div className="mxw-quiet">
          <span aria-hidden>⏳</span>
          <span>
            Triển khai sẽ mở sau khi <b>CEO duyệt Marketing Plan</b>
            {plan ? (
              <>
                {' '}
                (hiện tại: {plan.workflow_label}). <Link href={plan.href}>Mở Marketing Plan</Link>
              </>
            ) : (
              '.'
            )}
          </span>
        </div>
      ) : null}

      {data.state === 'ready' ? (
        <>
          {!compact ? <Timeline steps={data.timeline} /> : null}
          <div className="mxw-ready">
            <div className="mxw-ready__body">
              <span className="mxw-ready__icon" aria-hidden>✓</span>
              <div>
                <p className="mxw-ready__title">Marketing Plan đã được CEO duyệt — sẵn sàng Triển Khai</p>
                <p className="mxw-ready__text">
                  {plan ? `${plan.code} · ${plan.version_label}` : ''}
                  {plan?.approved_at ? ` · duyệt ${new Date(plan.approved_at).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}` : ''}
                  {plan?.approved_by && !/^(staff|internal|system)$/i.test(plan.approved_by.trim()) ? ` bởi ${plan.approved_by}` : ''}.{' '}
                  {data.viewer.can_activate
                    ? 'Bấm Triển Khai để tạo đầu việc từ mục 07, giao nhân sự và mở Không gian Triển khai.'
                    : 'Đang chờ Marketing Leader bấm Triển Khai.'}
                </p>
              </div>
            </div>
            <div className="mxw-head__actions">
              {planLink}
              {data.viewer.can_activate ? (
                <button type="button" className="mxw-btn mxw-btn--primary mxw-btn--lg" disabled={busy} onClick={() => void onActivate()}>
                  {busy ? 'Đang kích hoạt…' : 'Triển Khai'}
                </button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}

      {data.state === 'active' ? (
        <>
          <Timeline steps={data.timeline} />
          {data.cards ? <ExecutionCards cards={data.cards} /> : null}
          <div className="mxw-step7-actions">
            <Link className="mxw-btn mxw-btn--primary" href={data.execution_href}>
              Mở Triển khai →
            </Link>
            {planLink}
          </div>
        </>
      ) : null}
    </div>
  );
}
