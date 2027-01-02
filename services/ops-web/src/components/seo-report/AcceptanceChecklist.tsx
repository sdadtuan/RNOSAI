'use client';

import { useCallback, useEffect, useState } from 'react';
import { seoFetch } from '@/lib/seo-agent-api';

interface AcceptanceRow {
  id: string;
  url: string;
  checkItem: string;
  passed: boolean;
  note: string;
  checkedBy: string;
  checkedAt: string;
  approvalStatus: string;
}

export function AcceptanceChecklist({
  token,
  customerId,
  period,
  canWrite,
  canApprove,
}: {
  token: string;
  customerId: string;
  period: string;
  canWrite: boolean;
  canApprove: boolean;
}) {
  const [rows, setRows] = useState<AcceptanceRow[]>([]);
  const [reason, setReason] = useState('');
  const [url, setUrl] = useState('');
  const [item, setItem] = useState('');
  const [passed, setPassed] = useState(true);
  const [note, setNote] = useState('');

  const load = useCallback(() => {
    if (!customerId || !period) return;
    const params = new URLSearchParams({ customer_id: customerId, period });
    void seoFetch<{ data: { rows?: AcceptanceRow[]; reason?: string | null } }>(token, `/api/v1/seo-agent/reports/full/acceptance?${params}`)
      .then((out) => {
        setRows(out.data.rows ?? []);
        setReason(out.data.reason ?? '');
      })
      .catch((err: unknown) => setReason(err instanceof Error ? err.message : 'Không tải được checklist.'));
  }, [token, customerId, period]);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    await seoFetch(token, '/api/v1/seo-agent/reports/full/acceptance', {
      method: 'POST',
      body: JSON.stringify({ customer_id: customerId, period, url, check_item: item, passed, note }),
    });
    setUrl('');
    setItem('');
    setNote('');
    load();
  };

  const decide = async (id: string, decision: 'approve' | 'reject') => {
    await seoFetch(token, `/api/v1/seo-agent/reports/full/acceptance/${id}/${decision}`, { method: 'POST', body: '{}' });
    load();
  };

  return (
    <section>
      <h2>Checklist nghiệm thu trang mẫu</h2>
      <p className="muted">Chỉ bản CEO/MKL đã duyệt mới vào báo cáo. Account Manager không duyệt.</p>
      {reason ? <p>{reason}</p> : null}
      {rows.length === 0 ? <p>Chưa có dữ liệu. Lý do: chưa nhập checklist nghiệm thu.</p> : (
        <ul>
          {rows.map((row) => (
            <li key={row.id}>
              {row.url} · {row.checkItem}: {row.passed ? 'đạt' : 'không đạt'} · {row.approvalStatus} · {row.checkedBy} · {row.checkedAt}
              {canApprove && row.approvalStatus === 'pending' ? (
                <>
                  <button type="button" onClick={() => void decide(row.id, 'approve')}>Duyệt</button>
                  <button type="button" onClick={() => void decide(row.id, 'reject')}>Từ chối</button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {canWrite ? (
        <div className="form-row">
          <input aria-label="URL trang mẫu" placeholder="https://" value={url} onChange={(event) => setUrl(event.target.value)} />
          <input aria-label="Mục checklist" placeholder="Mục checklist" value={item} onChange={(event) => setItem(event.target.value)} />
          <label><input type="checkbox" checked={passed} onChange={(event) => setPassed(event.target.checked)} /> Đạt</label>
          <input aria-label="Ghi chú checklist" placeholder="Ghi chú" value={note} onChange={(event) => setNote(event.target.value)} />
          <button type="button" onClick={() => void save()}>Lưu checklist</button>
        </div>
      ) : null}
    </section>
  );
}
