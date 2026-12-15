'use client';

import { useEffect, useState } from 'react';

const API = process.env.NEXT_PUBLIC_PTT_STUDIO_URL ?? 'http://127.0.0.1:5055';

function flagOn(): boolean {
  const raw = (process.env.NEXT_PUBLIC_PTT_META_AGENT_BRAND_KB_ENABLED ?? '0').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

export default function PortalKbPage() {
  const on = flagOn();
  const [items, setItems] = useState<Array<{ id: string; title: string; status: string; created_by: string }>>([]);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState({ tenant: 'tenant-a', client: '', actor: 'khach', caps: '' });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setSession({
      tenant: params.get('tenant') || 'tenant-a',
      client: params.get('client') ?? '',
      actor: params.get('actor') || 'khach',
      caps: params.get('caps') || '',
    });
    setReady(true);
  }, []);

  useEffect(() => {
    if (!on || !ready) return;
    if (!session.client) {
      setError('client_id_required');
      setItems([]);
      return;
    }
    void fetch(`${API}/api/v1/meta-studio/portal-kb`, {
      headers: {
        'X-Tenant-Id': session.tenant,
        'X-Client-Id': session.client,
        'X-Actor': session.actor,
        'X-Caps': session.caps,
        'X-Kind': 'client',
      },
    })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) {
          setError(body.error || 'Không tải được.');
          setItems([]);
          return;
        }
        setError('');
        setItems(body.items || []);
      })
      .catch(() => setError('Lỗi API.'));
  }, [on, ready, session]);

  if (!on) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Nguồn kiến thức đang tắt.</p>
      </main>
    );
  }
  return (
    <main style={{ padding: '1rem', fontFamily: 'system-ui, sans-serif', background: '#ecefea', minHeight: '100vh' }}>
      <h1>Nguồn của khách</h1>
      {error ? <p role="alert">{error}</p> : null}
      {ready && !error && items.length === 0 ? <p>không có dữ liệu</p> : null}
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            {item.title} — {item.status}
          </li>
        ))}
      </ul>
    </main>
  );
}
