'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { canViewSeoHub } from '@/lib/seo/caps';
import { fetchSeoReports } from '@/lib/seo-agent-api';
import styles from '../seo-agent.module.css';

export default function SeoAgentReportsPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token) return;
    void fetchSeoReports(token)
      .then((out) => setRows(out.data))
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được'));
  }, [token]);

  return (
    <SeoPageShell user={user} onLogout={logout} title="Báo cáo tuần SEO/GEO" subtitle="Theo khách hàng. Xuất PDF hoặc PPTX.">
      <div className={styles.page}>
        <Link className="btn" href="/seo/agent">← SEO Agent</Link>
        {loading ? <p>Đang tải…</p> : null}
        {error ? <p>{error}</p> : null}
        {message ? <p>{message}</p> : null}
        <table className={styles.table}>
          <thead><tr><th>Tiêu đề</th><th>Kỳ</th><th></th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={String(row.id)}>
                <td>{String(row.title || '')}</td>
                <td>{String(row.period_from || '')} – {String(row.period_to || '')}</td>
                <td><Link href={`/seo/agent/reports/${String(row.id)}`}>Xem</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 ? <p>Chưa có báo cáo. Báo cáo được tạo từ dữ liệu đã lưu, không gọi API trả phí.</p> : null}
      </div>
    </SeoPageShell>
  );
}
