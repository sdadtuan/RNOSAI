'use client';

import { FormEvent, useEffect, useState } from 'react';

type Item = { id: string; title: string; detail: string; status: string; created_by: string; note: string };

const API = process.env.NEXT_PUBLIC_PTT_STUDIO_URL ?? 'http://127.0.0.1:5055';

export const META_STUDIO_NAV = [
  { href: '/meta/kpi-targets', label: 'Mục tiêu KPI' },
  { href: '/meta/notifications', label: 'Thông báo Zalo' },
  { href: '/meta/digest', label: 'Báo cáo' },
  { href: '/meta/audit', label: 'Audit' },
  { href: '/meta/account-health', label: 'Sức khoẻ tài khoản' },
  { href: '/meta/seasonality', label: 'Mùa vụ' },
  { href: '/meta/signal-quality', label: 'Chất lượng tín hiệu' },
  { href: '/meta/baseline', label: 'Độ đầy đủ' },
  { href: '/meta/brand-kb', label: 'Brand Kit' },
  { href: '/meta/sac', label: 'Khai báo SAC' },
];

export function MetaStudioScreen({
  screen,
  enabled,
  offText,
  nav,
}: {
  screen: string;
  enabled: boolean;
  offText: string;
  nav?: { href: string; label: string }[];
}) {
  const [items, setItems] = useState<Item[]>([]);
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(enabled);
  const [actor, setActor] = useState('staff-ops');
  const [caps, setCaps] = useState('meta_agent:approve');
  const [tenant, setTenant] = useState('tenant-a');
  const [client, setClient] = useState('client-a1');
  const [kind, setKind] = useState('staff');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('actor')) setActor(params.get('actor') || '');
    if (params.get('caps') != null) setCaps(params.get('caps') || '');
    if (params.get('tenant')) setTenant(params.get('tenant') || '');
    if (params.get('client') != null) setClient(params.get('client') || '');
    if (params.get('kind')) setKind(params.get('kind') || 'staff');
  }, []);

  function headers(): HeadersInit {
    return {
      'Content-Type': 'application/json',
      'X-Tenant-Id': tenant,
      'X-Client-Id': client,
      'X-Actor': actor,
      'X-Caps': caps,
      'X-Kind': kind,
    };
  }

  async function load() {
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API}/api/v1/meta-studio/${screen}`, { headers: headers() });
      const body = await response.json();
      if (!response.ok) {
        setError(body.message || body.error || 'Không tải được dữ liệu.');
        setItems([]);
        return;
      }
      setItems(body.items || []);
      setNote(body.note || '');
    } catch {
      setError('Lỗi API.');
      setItems([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (enabled) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, tenant, client, kind, actor]);

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || !detail.trim()) {
      setError('Cần đủ tiêu đề và nội dung.');
      return;
    }
    const response = await fetch(`${API}/api/v1/meta-studio/${screen}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ title, detail }),
    });
    const body = await response.json();
    if (!response.ok) {
      setError(body.message || 'Không lưu được.');
      return;
    }
    setTitle('');
    setDetail('');
    setError('');
    await load();
  }

  async function decide(id: string, decision: 'approve' | 'reject') {
    const response = await fetch(`${API}/api/v1/meta-studio/${screen}/${id}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ decision }),
    });
    const body = await response.json();
    if (!response.ok) {
      setError(body.error === 'creator_cannot_approve' ? 'Người tạo không tự duyệt được.' : body.message || 'Không duyệt được.');
      return;
    }
    setError('');
    await load();
  }

  if (!enabled) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>{offText}</p>
      </main>
    );
  }

  const canApprove = caps.split(',').includes('meta_agent:approve');

  return (
    <div className="studio-shell" style={{ display: 'flex', minHeight: '100vh', background: 'var(--page-bg, #ecefea)', color: 'var(--text, #0f2418)', fontFamily: 'var(--font, system-ui, sans-serif)' }}>
      <style>{`@media (max-width: 767px) { .studio-shell { flex-direction: column; } .studio-nav { width: 100% !important; } }`}</style>
      <aside className="studio-nav" style={{ width: 220, background: '#17692f', color: '#fff', padding: '1rem' }}>
        <strong>RNOSAI</strong>
        {nav ? (
          <nav aria-label="Meta agent">
            {nav.map((item) => (
              <a key={item.href} href={item.href} style={{ display: 'block', color: '#fff', marginTop: '0.5rem' }}>
                {item.label}
              </a>
            ))}
          </nav>
        ) : null}
      </aside>
      <main className="card" style={{ flex: 1, minWidth: 0, margin: '1rem', padding: '1rem', background: '#fff' }}>
        <h1>{screen === 'signal' ? 'Chất lượng tín hiệu' : 'Meta agent'}</h1>
        {loading ? <p>Đang tải…</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        {note ? <p>{note}</p> : null}
        {!loading && items.length === 0 ? <p>không có dữ liệu</p> : null}
        <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
        <table>
          <thead>
            <tr>
              <th>Tiêu đề</th>
              <th>Nội dung</th>
              <th>Trạng thái</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td>{item.title}</td>
                <td>{item.detail}</td>
                <td>{item.status}</td>
                <td>
                  {canApprove && item.created_by !== actor ? (
                    <>
                      <button type="button" onClick={() => void decide(item.id, 'approve')}>
                        Duyệt
                      </button>
                      <button type="button" onClick={() => void decide(item.id, 'reject')}>
                        Từ chối
                      </button>
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        <form onSubmit={onCreate}>
          <label>
            Tiêu đề
            <input aria-label="Tiêu đề" value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label>
            Nội dung
            <input aria-label="Nội dung" value={detail} onChange={(event) => setDetail(event.target.value)} />
          </label>
          <button type="submit">Lưu</button>
        </form>
      </main>
    </div>
  );
}
