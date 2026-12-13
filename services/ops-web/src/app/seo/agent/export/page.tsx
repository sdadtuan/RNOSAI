'use client';

import Link from 'next/link';
import { useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { canViewSeoHub } from '@/lib/seo/caps';
import { downloadSeoFile } from '@/lib/seo-agent-api';
import styles from '../seo-agent.module.css';

export default function SeoExportPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const [customer, setCustomer] = useState('');
  const [message, setMessage] = useState('');

  return (
    <SeoPageShell user={user} onLogout={logout} title="Xuất Excel SEO Agent" subtitle="Đề xuất, cảnh báo, thứ hạng, cụm từ khoá, link nội bộ, lịch sử duyệt">
      <div className={styles.page}>
        <Link className="btn" href="/seo/agent">← SEO Agent</Link>
        {loading ? <p>Đang tải…</p> : null}
        {error ? <p>{error}</p> : null}
        {message ? <p>{message}</p> : null}
        <div className={styles.card}>
          <label className={styles.field}>Khách hàng
            <input value={customer} onChange={(event) => setCustomer(event.target.value)} placeholder="Tên hiển thị trên file" />
          </label>
          <p>File gồm các sheet: Tổng hợp, Đề xuất, Cảnh báo, Thứ hạng, Cụm từ khoá, Link nội bộ, Lịch sử duyệt.</p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!token}
            onClick={() => {
              if (!token) return;
              void downloadSeoFile(token, `/api/v1/seo-agent/export.xlsx?customer=${encodeURIComponent(customer || 'Khách hàng')}`, 'seo-agent.xlsx')
                .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không xuất được'));
            }}
          >
            ⇩ Tải Excel
          </button>
        </div>
      </div>
    </SeoPageShell>
  );
}
