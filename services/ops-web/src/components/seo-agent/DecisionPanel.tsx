'use client';

import { useEffect, useState } from 'react';
import { ApiError } from '@/lib/api';
import { decideSeoAgentItem } from '@/lib/seo-agent-api';
import type { SeoItem } from '@/lib/seo-agent-contract';
import { expiryTone, formatCountdown, formatDetailTime } from '@/lib/seo/vi-format';
import { NoteSafe, StatusChip } from './bits';

const REJECT_HINT = 'Từ chối sẽ không lưu được nếu chưa có ghi chú.';

interface DecisionPanelProps {
  token: string;
  item: SeoItem;
  approver: boolean;
  approveLabel?: string;
  extra?: { selected_ids?: string[]; excluded_ids?: string[] };
  approveDisabled?: boolean;
  onDecided: (item: SeoItem) => void;
}

export function DecisionPanel({ token, item, approver, approveLabel = '✓ Duyệt', extra, approveDisabled, onDecided }: DecisionPanelProps) {
  const [note, setNote] = useState(item.decision_note ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const alertOnly = item.kind === 'alert' || item.proposal_type === 'alert';

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);

  if (alertOnly) return null;

  const decided = item.status === 'approved' || item.status === 'rejected' || item.status === 'expired';
  const tone = expiryTone(item.expires_at, now);

  const send = async (action: 'approve' | 'reject', requestChanges = false) => {
    if (action === 'reject' && !note.trim()) {
      setError(REJECT_HINT);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const out = await decideSeoAgentItem(token, item.id, action, {
        note: note.trim() || undefined,
        request_changes: requestChanges || undefined,
        ...(action === 'approve' ? extra : {}),
      });
      const next = out.data.item ? { ...item, ...out.data.item, decision_note: note.trim() || item.decision_note } : { ...item, status: action === 'approve' ? 'approved' as const : 'rejected' as const, decision_note: note.trim() || null };
      onDecided(next as SeoItem);
    } catch (err) {
      const code = err instanceof ApiError ? err.code || err.message : '';
      setError(code.includes('reject_note_required') ? REJECT_HINT : (err instanceof Error ? err.message : 'Không lưu được quyết định.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card2" data-sa="decision">
      <div className="ch"><h3>Quyết định</h3><StatusChip status={item.status} /></div>
      <div className="cb">
        {item.expires_at && item.status === 'pending' ? (
          <div className="countdown">
            <span>⏳ Hết hạn duyệt</span>
            <span className={`cd ${tone}`} style={{ fontSize: '0.95rem' }}>{formatCountdown(item.expires_at, now)}</span>
          </div>
        ) : null}
        {decided ? (
          <dl className="kv">
            <dt>Người quyết định</dt><dd>{item.decided_by || '—'}</dd>
            <dt>Lúc</dt><dd>{formatDetailTime(item.decided_at)}</dd>
            <dt>Ghi chú</dt><dd>{item.decision_note || '—'}</dd>
          </dl>
        ) : approver ? (
          <>
            {item.escalation_required ? (
              <p className="error-card" role="alert">Cần duyệt cấp cao hơn: {item.escalation_reason || 'thay đổi lớn / chi phí / redirect hàng loạt'}. Account Manager không duyệt thường được mục này.</p>
            ) : null}
            <label className="lbl-ta" htmlFor={`note-${item.id}`}>Ghi chú <span>* bắt buộc khi từ chối</span></label>
            <textarea id={`note-${item.id}`} className={`ta${error ? ' bad' : ''}`} placeholder="Nhập ghi chú cho quyết định…" value={note} onChange={(event) => { setNote(event.target.value); if (event.target.value.trim()) setError(''); }} />
            <div className="hint">{REJECT_HINT}</div>
            {error ? <p className="error-card" role="alert" aria-live="polite">{error}</p> : null}
            <div className="decide">
              <button type="button" className="btn sm" disabled={busy || approveDisabled} onClick={() => void send('approve')}>{approveLabel}</button>
              <button type="button" className="btn btn-secondary sm" disabled={busy} onClick={() => void send('reject', true)}>Yêu cầu sửa</button>
              <button type="button" className="btn btn-danger sm" disabled={busy} onClick={() => void send('reject')}>✕ Từ chối</button>
            </div>
          </>
        ) : (
          <p className="hint" data-sa="approver-only">Chỉ CEO / MKL / Account Manager được duyệt</p>
        )}
        <div style={{ marginTop: '0.6rem' }}>
          <NoteSafe>Duyệt chỉ ghi nhận quyết định, <b>không tự sửa website</b>. CRM ghi nhận quyết định.</NoteSafe>
        </div>
      </div>
    </div>
  );
}
