'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { AutomationWorkerNotice } from '@/components/automation/AutomationWorkerNotice';
import { type StoredStaffUser } from '@/lib/auth';
import { isAutomationApprover, isAutomationWorkerEnabled } from '@/lib/automation-approver';
import { canViewSeoHub } from '@/lib/seo/caps';
import { fetchSeoAgentItems, type SeoAgentItem } from '@/lib/seo-agent-api';
import styles from './seo-agent.module.css';

const TABS = [
  { id: 'pending', label: 'Chờ duyệt' },
  { id: 'alert', label: 'Cảnh báo' },
  { id: 'report', label: 'Báo cáo' },
  { id: 'done', label: 'Đã xử lý' },
];

function hoursLeft(iso: string): string {
  const diff = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(diff)) return '—';
  if (diff <= 0) return 'hết hạn';
  return `còn ${Math.ceil(diff / 3600000)} giờ`;
}

export default function SeoAgentListPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const [tab, setTab] = useState('pending');
  const [rows, setRows] = useState<SeoAgentItem[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token) return;
    const status = tab === 'done' ? undefined : tab === 'pending' ? 'pending' : undefined;
    void fetchSeoAgentItems(token, status)
      .then((out) => {
        const all = out.data.rows;
        const filtered = tab === 'alert'
          ? all.filter((row) => row.severity === 'critical' || row.severity === 'high')
          : tab === 'report'
            ? all.filter((row) => row.proposal_type === 'report')
            : tab === 'done'
              ? all.filter((row) => row.status !== 'pending')
              : all.filter((row) => row.status === 'pending');
        setRows(filtered);
        setCounts(out.data.counts);
      })
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được'));
  }, [token, tab]);

  const canDecide = isAutomationApprover(user as StoredStaffUser);

  return (
    <SeoPageShell user={user} onLogout={logout} title="SEO Agent" subtitle="Đề xuất, cảnh báo và báo cáo. Agent không sửa website.">
      <div className={styles.page}>
        <AutomationWorkerNotice enabled={isAutomationWorkerEnabled(user as StoredStaffUser)} />
        <div className={styles.head}>
          <div>
            <h1>SEO Agent</h1>
            <p className={styles.sub}>Kênh tiếp nhận đề xuất từ AI Agent SEO/GEO. Duyệt: CEO và Marketing Leader.</p>
          </div>
          <div className={styles.actions}>
            <Link className="btn btn-primary" href="/seo/agent/onboarding">＋ Khởi tạo triển khai</Link>
            <Link className="btn" href="/seo/agent/export">⇩ Xuất Excel</Link>
          </div>
        </div>
        {loading ? <p>Đang tải…</p> : null}
        {error ? <p>{error}</p> : null}
        {message ? <p className={styles.errors}>{message}</p> : null}
        <div className={styles.stats}>
          <div className={styles.stat}><b>{counts.pending ?? 0}</b>Chờ duyệt</div>
          <div className={styles.stat}><b>{counts.expired ?? 0}</b>Hết hạn</div>
          <div className={styles.stat}><b>{counts.rejected ?? 0}</b>Từ chối</div>
          <div className={styles.stat}><b>{counts.approved ?? 0}</b>Đã duyệt tháng này</div>
        </div>
        <div className={styles.tabs}>
          {TABS.map((item) => (
            <button key={item.id} type="button" className={tab === item.id ? styles.tabOn : styles.tab} onClick={() => setTab(item.id)}>
              {item.label}
            </button>
          ))}
        </div>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Mức độ</th><th>Tiêu đề</th><th>Loại</th><th>Site</th><th>Workflow</th><th>Hết hạn</th><th>Trạng thái</th><th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className={styles.sev}>{row.severity}</td>
                <td><Link href={`/seo/agent/items/${row.id}`}>{row.title}</Link></td>
                <td>{row.proposal_type}</td>
                <td>{row.domain || '—'}</td>
                <td>{row.workflow_code || '—'}</td>
                <td>{hoursLeft(row.expires_at)}</td>
                <td className={styles.pending}>{row.status === 'pending' ? 'Chờ duyệt' : row.status}</td>
                <td><Link className="btn" href={`/seo/agent/items/${row.id}`}>Xem</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className={styles.note}>Duyệt trong CRM chỉ ghi nhận quyết định, <b>không tự sửa website</b>. {canDecide ? 'Bạn có quyền duyệt.' : 'Tài khoản này chỉ xem.'}</p>
      </div>
    </SeoPageShell>
  );
}
