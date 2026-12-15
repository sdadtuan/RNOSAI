'use client';

import { FormEvent, useEffect, useRef, useState, type ReactNode } from 'react';
import { StaffPageShell } from '@/components/layout';
import { getStoredUser, hasCap, type StoredStaffUser } from '@/lib/auth';

type Item = { id: string; title: string; detail: string; status: string; created_by: string };

const API = process.env.NEXT_PUBLIC_PTT_STUDIO_URL ?? 'http://127.0.0.1:3000';

export function MetaStudioScreen({
  screen,
  mode,
  enabled,
  offText,
}: {
  screen: string;
  mode: 'edit' | 'toggle' | 'confirm' | 'add' | 'brand' | 'sac' | 'read';
  enabled: boolean;
  offText: string;
}) {
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [handoffs, setHandoffs] = useState<Item[]>([]);
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [note, setNote] = useState('');
  const [emptyLabel, setEmptyLabel] = useState('không có dữ liệu');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(enabled);
  const [emptyShot, setEmptyShot] = useState(false);
  const loadSeq = useRef(0);
  const busy = useRef(false);

  useEffect(() => {
    setUser(getStoredUser());
    setEmptyShot(window.sessionStorage.getItem('studio-empty') === '1');
  }, []);

  function headers(fail = false): HeadersInit {
    const caps = (user?.caps ?? [])
      .map((cap) => `${cap.section}:${cap.action}`)
      .join(',');
    return {
      'Content-Type': 'application/json',
      'X-Tenant-Id': user?.tenant || '',
      'X-Client-Id': user?.client_ids?.[0] || '',
      'X-Actor': user?.id || '',
      'X-Caps': caps,
      'X-Kind': 'staff',
      'X-Empty': emptyShot ? '1' : '',
      'X-Fail': fail ? '1' : '',
    };
  }

  async function load(fail = false) {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API}/api/v1/meta-studio/${screen}`, { headers: headers(fail) });
      const body = await response.json();
      if (seq !== loadSeq.current) return;
      if (!response.ok) {
        setError(body.message || 'Lỗi API.');
        setItems([]);
        return;
      }
      setItems(body.items || []);
      setNote(body.note || '');
      setEmptyLabel(body.empty_label || 'không có dữ liệu');
      if (mode === 'add') {
        const handoff = await fetch(`${API}/api/v1/meta-studio/handoff`, { headers: headers(false) });
        const handoffBody = await handoff.json();
        setHandoffs(handoff.ok ? handoffBody.items || [] : []);
      }
    } catch {
      setError('Lỗi API.');
      setItems([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (enabled && user) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, user, emptyShot]);

  async function send(path: string, payload: Record<string, string>) {
    if (busy.current) return;
    busy.current = true;
    try {
    const response = await fetch(`${API}/api/v1/meta-studio/${path}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(payload),
    });
    const body = await response.json();
    if (!response.ok) {
      setError(body.error === 'creator_cannot_approve' ? 'Người tạo không tự duyệt được.' : body.message || 'Không lưu được.');
      return;
    }
    setTitle('');
    setDetail('');
    setError('');
    await load();
    } finally {
      busy.current = false;
    }
  }

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || !detail.trim()) {
      setError('Cần đủ tiêu đề và nội dung.');
      return;
    }
    await send(screen, { action: 'create', title, detail });
  }

  const canApprove = hasCap(user, 'meta_agent', 'approve');
  const shell = (children: ReactNode) => (
    <StaffPageShell user={user} onLogout={() => undefined}>
      <main data-testid="studio-main" style={{ overflowX: 'auto' }}>{children}</main>
    </StaffPageShell>
  );

  if (!enabled) {
    return shell(<p>{offText}</p>);
  }

  return shell(
    <>
      <h1>{screen === 'signal' ? 'Chất lượng tín hiệu' : 'Meta Agent'}</h1>
      {loading ? <p>Đang tải…</p> : null}
      {error ? <p role="status">{error}</p> : null}
      {note ? <p>{note}</p> : null}
      {!loading && items.length === 0 ? <p>{emptyLabel}</p> : null}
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
                  {mode === 'edit' || mode === 'brand' ? (
                    <button type="button" onClick={() => void send(screen, { action: 'save', id: item.id, title: item.title, detail: mode === 'edit' ? '130000' : 'store://sua' })}>
                      Sửa
                    </button>
                  ) : null}
                  {mode === 'toggle' ? (
                    <button type="button" onClick={() => void send(screen, { action: 'toggle', id: item.id })}>
                      Bật hoặc tắt
                    </button>
                  ) : null}
                  {mode === 'confirm' ? (
                    <button type="button" onClick={() => void send(screen, { action: 'confirm', id: item.id })}>
                      Xác nhận
                    </button>
                  ) : null}
                  {canApprove && item.created_by !== user?.id && (mode === 'brand' || mode === 'sac') ? (
                    <>
                      <button type="button" onClick={() => void send(`${screen}/${item.id}`, { decision: 'approve' })}>
                        Duyệt
                      </button>
                      <button type="button" onClick={() => void send(`${screen}/${item.id}`, { decision: 'reject' })}>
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
      {mode === 'edit' || mode === 'add' || mode === 'brand' || mode === 'sac' ? (
        <form onSubmit={onCreate}>
          <label>
            Tiêu đề
            <input aria-label="Tiêu đề" value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label>
            Nội dung
            <input aria-label="Nội dung" value={detail} onChange={(event) => setDetail(event.target.value)} />
          </label>
          <button type="submit">{mode === 'sac' ? 'Khai báo' : 'Lưu'}</button>
        </form>
      ) : null}
      {mode === 'add' ? (
        <section>
          <h2>Handoff</h2>
          {handoffs.map((item) => (
            <p key={item.id}>
              {item.title} — {item.status}
              <button type="button" onClick={() => void send('handoff', { action: 'open', id: item.id })}>
                Mở
              </button>
            </p>
          ))}
          <button type="button" onClick={() => void send('handoff', { action: 'create', title: 'Handoff mới', detail: 'đang mở' })}>
            Thêm handoff
          </button>
        </section>
      ) : null}
      {mode === 'read' ? (
        <button type="button" onClick={() => void load(true)}>
          Tải lỗi
        </button>
      ) : null}
    </>,
  );
}
