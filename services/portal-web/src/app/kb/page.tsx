'use client';

import { useEffect, useState } from 'react';
import { PortalPageShell } from '@/components/PortalPageShell';
import { PageToolbar } from '@/components/layout';
import '@/components/meta-agent/meta-agent.css';

const API = (process.env.NEXT_PUBLIC_PTT_API_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');

function flagOn(): boolean {
  return ['1', 'true', 'yes', 'on'].includes(
    (process.env.NEXT_PUBLIC_PTT_META_AGENT_ENABLED ?? '0').trim().toLowerCase(),
  );
}

type Row = { id: string; source: string; valid_until: string; claim: string; status: string; created_by: string };

function KbBody({ token, actor, role }: { token: string; actor: string; role: string }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState('');

  async function load() {
    let response: Response;
    try {
      response = await fetch(`${API}/api/v1/meta-studio/portal-kb`, { headers: { Authorization: `Bearer ${token}` } });
    } catch {
      setError('Không kết nối được máy chủ.');
      setRows([]);
      return;
    }
    const body = (await response.json().catch(() => ({}))) as { message?: string; error?: string; rows?: Row[] };
    if (!response.ok) {
      setError(body.message || body.error || 'Lỗi API.');
      setRows([]);
      return;
    }
    setError('');
    setRows(body.rows || []);
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  return (
    <div className="maa">
      <PageToolbar title="Nguồn kiến thức" subtitle="Nguồn, hiệu lực, trạng thái và claim của khách đang đăng nhập" />
      {error ? <p className="error" role="alert">{error}</p> : null}
      {rows.length === 0 ? <p>không có dữ liệu</p> : null}
      <div className="data-table-wrap">
        <table className="data-table">
          <thead><tr><th>Nguồn</th><th>Hiệu lực</th><th>Claim</th><th>Trạng thái</th><th></th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>{row.source}</td>
                <td>{row.valid_until}</td>
                <td>{row.claim}</td>
                <td>{row.status}</td>
                <td>
                  {role === 'approver' && row.created_by !== actor && row.status === 'chờ duyệt' ? (
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => void fetch(`${API}/api/v1/meta-studio/portal-kb/${row.id}`, {
                      method: 'POST',
                      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                      body: JSON.stringify({ decision: 'approve' }),
                    }).then(() => load())}>Duyệt</button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function PortalKbPage() {
  if (!flagOn()) {
    return <main style={{ padding: '2rem' }}><p>Nguồn kiến thức đang tắt.</p></main>;
  }
  return (
    <PortalPageShell breadcrumb={[{ label: 'Cổng khách hàng', href: '/dashboard' }, { label: 'Nguồn kiến thức' }]}>
      {({ token, user }) => <KbBody token={token} actor={user.id} role={user.role} />}
    </PortalPageShell>
  );
}
