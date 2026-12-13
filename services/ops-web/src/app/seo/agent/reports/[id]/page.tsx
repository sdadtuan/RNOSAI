'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { canViewSeoHub } from '@/lib/seo/caps';
import { downloadSeoFile, fetchSeoReport } from '@/lib/seo-agent-api';
import styles from '../../seo-agent.module.css';

export default function SeoAgentReportPage() {
  const params = useParams<{ id: string }>();
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token || !params.id) return;
    void fetchSeoReport(token, params.id)
      .then((out) => setReport(out.data))
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được'));
  }, [token, params.id]);

  return (
    <SeoPageShell user={user} onLogout={logout} title={String(report?.title || 'Báo cáo tuần')} subtitle="Không sửa website">
      <div className={styles.page}>
        <div className={styles.actions}>
          <Link className="btn" href="/seo/agent/reports">← Báo cáo</Link>
          <button type="button" className="btn" disabled={!token} onClick={() => { if (token) void downloadSeoFile(token, `/api/v1/seo-agent/reports/${params.id}/pdf`, 'bao-cao-tuan.pdf'); }}>Xuất PDF</button>
          <button type="button" className="btn btn-primary" disabled={!token} onClick={() => { if (token) void downloadSeoFile(token, `/api/v1/seo-agent/reports/${params.id}/pptx`, 'bao-cao-tuan.pptx'); }}>Xuất PPTX</button>
        </div>
        {loading ? <p>Đang tải…</p> : null}
        {error ? <p>{error}</p> : null}
        {message ? <p>{message}</p> : null}
        {report ? (
          <div className={styles.card}>
            <h1>{String(report.title)}</h1>
            <p>{String(report.period_from || '')} – {String(report.period_to || '')}</p>
            <pre className={styles.pre}>{String(report.content_md || '')}</pre>
          </div>
        ) : null}
      </div>
    </SeoPageShell>
  );
}
