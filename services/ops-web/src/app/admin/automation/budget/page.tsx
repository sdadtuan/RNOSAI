'use client';

import { useEffect, useState } from 'react';
import { AdminPageShell } from '@/components/admin';
import { fetchAutomationBudget, saveAutomationBudget } from '@/lib/automation-api';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { hasCap, type StoredStaffUser } from '@/lib/auth';

export default function AutomationBudgetPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => hasCap(staff, 'automation_workflows', 'view'));
  const [daily, setDaily] = useState('');
  const [monthly, setMonthly] = useState('');
  const [hosts, setHosts] = useState('');
  const [ttl, setTtl] = useState('48');
  const [spend, setSpend] = useState('');
  const [canEdit, setCanEdit] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token) return;
    void fetchAutomationBudget(token)
      .then((out) => {
        const global = out.data.caps.find((cap) => cap.scope === 'global' && cap.provider === 'all');
        setDaily(global?.daily_cap_usd == null ? '' : String(global.daily_cap_usd));
        setMonthly(global?.monthly_cap_usd == null ? '' : String(global.monthly_cap_usd));
        setHosts(out.data.hosts.join('\n'));
        setTtl(String(out.data.approval_ttl_hours));
        setSpend(`Hôm nay $${out.data.spend.dailyUsd} · tháng này $${out.data.spend.monthlyUsd}`);
        setCanEdit(out.data.can_edit);
      })
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được'));
  }, [token]);

  const save = async () => {
    if (!token || !canEdit) return;
    const saved = await saveAutomationBudget(token, {
      caps: [
        {
          scope: 'global',
          provider: 'all',
          daily_cap_usd: daily.trim() ? Number(daily) : null,
          monthly_cap_usd: monthly.trim() ? Number(monthly) : null,
          active: true,
        },
      ],
      hosts: hosts.split(/\n/).map((host) => host.trim()).filter(Boolean),
      approval_ttl_hours: Number(ttl),
    });
    setSpend(`Hôm nay $${saved.data.spend.dailyUsd} · tháng này $${saved.data.spend.monthlyUsd}`);
    setMessage('Đã lưu. Mọi lần sửa nằm trong admin audit.');
  };

  return (
    <AdminPageShell user={user as StoredStaffUser | null} onLogout={logout} section="ai-automation" title="Trần chi phí automation" subtitle="Sửa: CEO và MKL. Super-admin chỉ xem.">
      {loading ? <p>Đang tải…</p> : null}
      {error ? <p>{error}</p> : null}
      <p>{spend}</p>
      {message ? <p>{message}</p> : null}
      <label>
        Trần ngày (USD, toàn hệ thống){' '}
        <input value={daily} disabled={!canEdit} onChange={(event) => setDaily(event.target.value)} />
      </label>
      <label>
        Trần tháng (USD){' '}
        <input value={monthly} disabled={!canEdit} onChange={(event) => setMonthly(event.target.value)} />
      </label>
      <label>
        Hết hạn duyệt automation và đề xuất SEO Agent (giờ, mặc định 48){' '}
        <input value={ttl} disabled={!canEdit} onChange={(event) => setTtl(event.target.value)} />
      </label>
      <label>
        Webhook allowlist, mỗi dòng một host
        <textarea value={hosts} disabled={!canEdit} onChange={(event) => setHosts(event.target.value)} rows={4} />
      </label>
      {canEdit ? (
        <button type="button" className="btn btn-primary" onClick={() => void save()}>
          Lưu
        </button>
      ) : (
        <p className="muted">Tài khoản này chỉ xem.</p>
      )}
    </AdminPageShell>
  );
}
