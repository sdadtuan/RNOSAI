'use client';

import { useEffect, useState } from 'react';
import { usePortalChrome } from '@/components/PersistentPortalChrome';

const API = (process.env.NEXT_PUBLIC_PTT_API_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');

function flagOn(): boolean {
  const raw = (process.env.NEXT_PUBLIC_PTT_META_AGENT_BRAND_KB_ENABLED ?? '0').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

export default function PortalKbPage() {
  const chrome = usePortalChrome();
  const on = flagOn();
  const [items, setItems] = useState<Array<{ id: string; title: string; status: string; created_by: string }>>([]);
  const [error, setError] = useState('');

  async function load() {
    if (!chrome?.token) return;
    const response = await fetch(`${API}/api/v1/meta-studio/portal-kb`, {
      headers: { Authorization: `Bearer ${chrome.token}` },
    });
    const body = await response.json();
    if (!response.ok) {
      setError(body.error || 'Lỗi API.');
      setItems([]);
      return;
    }
    setError('');
    setItems(body.items || []);
  }

  useEffect(() => {
    if (!on || !chrome?.token) return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, chrome?.token]);

  if (!on) {
    return (
      <main style={{ padding: '1rem' }}>
        <p>Nguồn kiến thức đang tắt.</p>
      </main>
    );
  }

  return (
    <main style={{ padding: '1rem' }}>
      <h1>Nguồn của khách</h1>
      {error ? <p role="status">{error}</p> : null}
      {items.length === 0 ? <p>không có dữ liệu</p> : null}
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            {item.title} — {item.status}
            {chrome?.user.role === 'approver' && item.created_by !== chrome.user.id ? (
              <button
                type="button"
                onClick={() =>
                  void fetch(`${API}/api/v1/meta-studio/portal-kb/${item.id}`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${chrome.token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ decision: 'approve' }),
                  }).then(() => load())
                }
              >
                Duyệt
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </main>
  );
}
