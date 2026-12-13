'use client';

import { useCallback, useEffect, useState } from 'react';
import { AdminPageShell } from '@/components/admin';
import { decideAutomationApproval, fetchAutomationApprovals } from '@/lib/automation-api';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { hasCap, type StoredStaffUser } from '@/lib/auth';
import { isAutomationApprover } from '@/lib/automation-approver';

export default function AutomationApprovalsPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => hasCap(staff, 'automation_workflows', 'view'));
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [note, setNote] = useState('');
  const [message, setMessage] = useState('');

  const load = useCallback(async (access: string) => {
    const out = await fetchAutomationApprovals(access, 'pending');
    setRows(out.data.rows);
  }, []);

  useEffect(() => {
    if (!token) return;
    void load(token).catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được'));
  }, [token, load]);

  const canDecide = Boolean(user && hasCap(user, 'automation_workflows', 'configure') && isAutomationApprover(user));

  const decide = async (id: string, action: 'approve' | 'reject') => {
    if (!token) return;
    if (action === 'reject' && !note.trim()) {
      setMessage('Từ chối cần ghi chú.');
      return;
    }
    await decideAutomationApproval(token, id, action, note.trim() || undefined);
    setNote('');
    await load(token);
  };

  return (
    <AdminPageShell user={user as StoredStaffUser | null} onLogout={logout} section="ai-automation" title="Chờ duyệt" subtitle="CEO và Marketing Leader">
      {loading ? <p>Đang tải…</p> : null}
      {error ? <p>{error}</p> : null}
      {message ? <p>{message}</p> : null}
      <label>
        Ghi chú{' '}
        <input value={note} onChange={(event) => setNote(event.target.value)} />
      </label>
      <table className="automation-workflows-table">
        <thead>
          <tr>
            <th>Tiêu đề</th>
            <th>Hết hạn</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={String(row.id)}>
              <td>
                {String(row.title ?? '')}
                <div className="muted">{String(row.summary ?? '')}</div>
              </td>
              <td>{row.expires_at ? new Date(String(row.expires_at)).toLocaleString('vi-VN') : '—'}</td>
              <td>
                {canDecide ? (
                  <>
                    <button type="button" className="btn btn-primary" onClick={() => void decide(String(row.id), 'approve')}>
                      Duyệt
                    </button>
                    <button type="button" className="btn" onClick={() => void decide(String(row.id), 'reject')}>
                      Từ chối
                    </button>
                  </>
                ) : (
                  <span className="muted">Chỉ xem</span>
                )}
              </td>
            </tr>
          ))}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={3}>Không có yêu cầu đang chờ.</td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </AdminPageShell>
  );
}
