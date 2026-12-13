'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { hasCap, type StoredStaffUser } from '@/lib/auth';
import { isAutomationApprover } from '@/lib/automation-approver';
import { canViewSeoHub } from '@/lib/seo/caps';
import { decideSeoAgentItem, fetchSeoAgentItem, type SeoAgentItem } from '@/lib/seo-agent-api';
import styles from '../../seo-agent.module.css';

export default function SeoAgentItemPage() {
  const params = useParams<{ id: string }>();
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const [item, setItem] = useState<SeoAgentItem | null>(null);
  const [note, setNote] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token || !params.id) return;
    void fetchSeoAgentItem(token, params.id)
      .then((out) => setItem(out.data))
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Không tải được'));
  }, [token, params.id]);

  const canDecide = Boolean(user && hasCap(user, 'automation_workflows', 'configure') && isAutomationApprover(user as StoredStaffUser));

  const decide = async (action: 'approve' | 'reject') => {
    if (!token || !item) return;
    if (action === 'reject' && !note.trim()) {
      setMessage('Từ chối cần ghi chú.');
      return;
    }
    const out = await decideSeoAgentItem(token, item.id, action, note.trim() || undefined);
    setMessage(out.data.site_mutated ? 'Lỗi: website bị đổi.' : 'Đã ghi nhận. Website không bị sửa.');
    const fresh = await fetchSeoAgentItem(token, item.id);
    setItem(fresh.data);
  };

  const payload = item?.payload_json ?? {};
  const type = item?.proposal_type;

  return (
    <SeoPageShell user={user} onLogout={logout} title={item?.title || 'Đề xuất SEO'} subtitle="Chi tiết đề xuất">
      <div className={styles.page}>
        <div className={styles.actions}><Link className="btn" href="/seo/agent">← Danh sách</Link></div>
        {loading ? <p>Đang tải…</p> : null}
        {error ? <p>{error}</p> : null}
        {message ? <p>{message}</p> : null}
        {item ? (
          <div className={styles.grid}>
            <div className={styles.card}>
              <h1>{item.title}</h1>
              <p className={styles.sub}>{item.proposal_type} · {item.domain || '—'} · {item.workflow_code || '—'} · {item.severity}</p>
              {type === 'schema_jsonld' ? <SchemaView payload={payload} /> : null}
              {type === 'content_brief' || type === 'content_draft' ? <DraftView payload={payload} /> : null}
              {type === 'internal_links' ? <LinksView payload={payload} /> : null}
              {type !== 'schema_jsonld' && type !== 'content_brief' && type !== 'content_draft' && type !== 'internal_links' ? (
                <pre className={styles.pre}>{JSON.stringify(payload, null, 2)}</pre>
              ) : null}
            </div>
            <div className={styles.card}>
              <h2>Quyết định</h2>
              <p>Hết hạn {item.expires_at ? new Date(item.expires_at).toLocaleString('vi-VN') : '—'}. Mặc định 48 giờ, sửa ở Trần chi phí.</p>
              <label className={styles.field}>Ghi chú (bắt buộc khi từ chối)
                <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={4} placeholder="Nhập ghi chú cho quyết định…" />
              </label>
              {canDecide && item.status === 'pending' ? (
                <div className={styles.actions}>
                  <button type="button" className="btn btn-primary" onClick={() => void decide('approve')}>✓ Duyệt</button>
                  <button type="button" className="btn" onClick={() => void decide('reject')}>✕ Từ chối</button>
                </div>
              ) : <p>Chỉ xem. Trạng thái: {item.status}</p>}
              <p className={styles.note}>Duyệt chỉ ghi nhận. Không đẩy thay đổi lên website.</p>
            </div>
          </div>
        ) : null}
      </div>
    </SeoPageShell>
  );
}

function SchemaView({ payload }: { payload: Record<string, unknown> }) {
  const proposals = (payload.proposals as Array<Record<string, unknown>>) || [];
  return (
    <div>
      {proposals.map((proposal, index) => (
        <section key={index}>
          <h3>{String(proposal.schemaType)} · {proposal.valid ? 'hợp lệ' : 'invalid'}</h3>
          <p>{String(proposal.reason || '')}</p>
          <pre className={styles.pre}>{JSON.stringify(proposal.jsonld, null, 2)}</pre>
        </section>
      ))}
      {Array.isArray(payload.notes) ? <p>{(payload.notes as string[]).join(' · ')}</p> : null}
    </div>
  );
}

function DraftView({ payload }: { payload: Record<string, unknown> }) {
  return (
    <div>
      <p>Từ khoá: {String(payload.targetKeyword || '')}</p>
      <pre className={styles.pre}>{String(payload.draftMd || '')}</pre>
      <pre className={styles.pre}>{JSON.stringify(payload.brief || {}, null, 2)}</pre>
    </div>
  );
}

function LinksView({ payload }: { payload: Record<string, unknown> }) {
  const rows = (payload.suggestions as Array<Record<string, unknown>>) || [];
  return (
    <table className={styles.table}>
      <thead><tr><th>Trang mồ côi</th><th>Trang nguồn</th><th>Anchor</th><th>Độ liên quan</th></tr></thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>
            <td>{String(row.orphanUrl || '')}</td>
            <td>{String(row.sourceUrl || '')}</td>
            <td>{String(row.anchorText || '')}</td>
            <td>{String(row.similarity ?? '')}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
