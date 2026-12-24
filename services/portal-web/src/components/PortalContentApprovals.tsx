'use client';

import { useEffect, useState } from 'react';
import {
  decidePortalApproval,
  listPortalApprovals,
  portalApprovalDetail,
  rejectReasonReady,
  type PortalApproval,
} from '@/lib/portal/content-approvals';

export function PortalContentApprovals({ token }: { token: string }) {
  const [rows, setRows] = useState<PortalApproval[]>([]);
  const [detail, setDetail] = useState<PortalApproval | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    listPortalApprovals(token)
      .then((reply) => alive && setRows(reply.rows ?? []))
      .catch(() => alive && setError('Không tải được hàng duyệt.'));
    return () => {
      alive = false;
    };
  }, [token]);

  async function open(id: string) {
    const reply = await portalApprovalDetail(token, id);
    setDetail(reply.cycle);
  }

  async function decide(decision: 'approved' | 'rejected') {
    if (!detail) return;
    if (decision === 'rejected' && !rejectReasonReady(reason)) {
      setError('reason_required');
      return;
    }
    try {
      await decidePortalApproval(token, detail.id, {
        decision,
        cycle_id: detail.id,
        fingerprint: detail.fingerprint,
        reason: decision === 'rejected' ? reason : undefined,
      });
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'decide_failed');
    }
  }

  return (
    <div data-testid="portal-content-approvals">
      <ul>
        {rows.map((row) => (
          <li key={row.id}>
            <button type="button" onClick={() => void open(row.id)}>
              {row.state}
              {row.expedited ? ' · Duyệt khẩn' : ''}
              {row.total_due_at ? ` · ${row.total_due_at}` : ''}
            </button>
          </li>
        ))}
      </ul>
      {detail ? (
        <section>
          <p>{detail.caption}</p>
          <p>{(detail.responsibilities ?? []).join(', ')}</p>
          <label>
            Lý do từ chối
            <input value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          <button type="button" onClick={() => void decide('approved')}>Duyệt</button>
          <button type="button" onClick={() => void decide('rejected')}>Từ chối</button>
        </section>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
