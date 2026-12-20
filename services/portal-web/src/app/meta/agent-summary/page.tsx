'use client';

import { useEffect, useState } from 'react';
import { PortalPageShell } from '@/components/PortalPageShell';
import { API_BASE } from '@/lib/api';
import { fmtDateTime as formatDateTime } from '@/lib/format';
import {
  changeErrorText,
  changeStatusText,
  changeText,
  portalChangesEnabled,
  type PortalChange,
  type PortalChangesReply,
} from '@/lib/portal/meta-changes';

const TRUTHY = ['1', 'true', 'yes', 'on'];
const SECTION_LABEL: Record<string, string> = {
  what_changed: 'Đã đổi gì',
  why: 'Vì sao',
  result: 'Kết quả',
  next_step: 'Bước tiếp',
};

type Summary = { ok: true; period: string; sections: Array<{ key: string; text: string | null }>; counts: { accepted: number; pending: number } };
type State =
  | { kind: 'loading' }
  | { kind: 'ready'; data: Summary }
  | { kind: 'off' }
  | { kind: 'error'; text: string };

/** Cờ trang portal (GĐ2 C21). Mặc định tắt. Máy chủ còn kiểm thêm tenant đã bật hay chưa. */
function portalSummaryEnabled(): boolean {
  return TRUTHY.includes((process.env.NEXT_PUBLIC_PTT_META_AGENT_PORTAL_SUMMARY_ENABLED ?? '0').trim().toLowerCase());
}

/** Khách chỉ thấy khách của mình (máy chủ lấy từ phiên). Không có Trust Score, chi phí LLM hay ghi chú nội bộ. */
function SummaryBody({ token }: { token: string }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ kind: 'loading' });
    fetch(`${API_BASE}/api/v1/portal/meta/agent-summary`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as Partial<Omit<Summary, 'ok'>> & { ok?: boolean; error?: string };
        if (!alive) return;
        if (!res.ok) {
          setState({ kind: 'error', text: res.status === 401 ? 'Phiên đăng nhập đã hết. Đăng nhập lại.' : 'Không tải được tóm tắt. Thử lại sau.' });
          return;
        }
        if (body.ok === false) {
          setState({ kind: 'off' });
          return;
        }
        setState({ kind: 'ready', data: body as Summary });
      })
      .catch(() => alive && setState({ kind: 'error', text: 'Không tải được tóm tắt. Kiểm tra kết nối rồi thử lại.' }));
    return () => {
      alive = false;
    };
  }, [token, attempt]);

  if (state.kind === 'loading') return <p>Đang tải…</p>;
  if (state.kind === 'off') {
    return (
      <div className="card" role="status" data-testid="portal-agent-summary-off">
        <b>Chưa mở</b>
        <p>Tóm tắt hoạt động agent chưa được bật cho tài khoản của bạn.</p>
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div className="card" role="alert" data-testid="portal-agent-summary-error">
        <p className="error">{state.text}</p>
        <button type="button" className="btn btn-secondary" onClick={() => setAttempt((n) => n + 1)}>
          Thử lại
        </button>
      </div>
    );
  }
  const { sections, counts } = state.data;
  return (
    <>
      <div className="card">
        <h2>Tháng này</h2>
        <p data-testid="portal-agent-summary-counts">
          Đề xuất đã duyệt và làm: <b>{counts.accepted}</b> · Đang xem xét: <b>{counts.pending}</b>
        </p>
        <p className="muted">Mọi thay đổi trên quảng cáo đều do đội ngũ duyệt và làm; agent chỉ đề xuất.</p>
      </div>
      <div className="card">
        <h2>Tóm tắt</h2>
        <dl data-testid="portal-agent-summary-sections">
          {sections.map((section) => (
            <div key={section.key} style={{ marginBottom: '0.75rem' }}>
              <dt style={{ fontWeight: 600 }}>{SECTION_LABEL[section.key] ?? section.key}</dt>
              <dd style={{ margin: '0.25rem 0 0', overflowWrap: 'anywhere' }}>{section.text ?? 'Chưa đủ dữ liệu'}</dd>
            </div>
          ))}
        </dl>
      </div>
    </>
  );
}

type ChangesState =
  | { kind: 'loading' }
  | { kind: 'ready'; rows: PortalChange[] }
  | { kind: 'off' }
  | { kind: 'error'; text: string };

/** GĐ3 D13: thay đổi đã thực hiện trên quảng cáo của chính khách này. Chỉ đọc. */
function ChangesSection({ token }: { token: string }) {
  const [state, setState] = useState<ChangesState>({ kind: 'loading' });

  useEffect(() => {
    let alive = true;
    fetch(`${API_BASE}/api/v1/portal/meta/changes`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as Partial<PortalChangesReply> & { error?: string };
        if (!alive) return;
        if (!res.ok) {
          const text = changeErrorText(res.status, body.error);
          setState(text === 'off' ? { kind: 'off' } : { kind: 'error', text });
          return;
        }
        setState({ kind: 'ready', rows: body.rows ?? [] });
      })
      .catch(() => alive && setState({ kind: 'error', text: 'Không tải được danh sách thay đổi. Kiểm tra kết nối rồi thử lại.' }));
    return () => {
      alive = false;
    };
  }, [token]);

  if (state.kind === 'off') return null;
  return (
    <div className="card" data-testid="portal-agent-changes">
      <h2>Thay đổi đã thực hiện</h2>
      {state.kind === 'loading' ? <p>Đang tải…</p> : null}
      {state.kind === 'error' ? <p className="error">{state.text}</p> : null}
      {state.kind === 'ready' && state.rows.length === 0 ? <p className="muted">Chưa có thay đổi nào.</p> : null}
      {state.kind === 'ready' && state.rows.length > 0 ? (
        <ul>
          {state.rows.map((row) => (
            <li key={row.id} style={{ marginBottom: '0.5rem', overflowWrap: 'anywhere' }}>
              <b>{changeStatusText(row.status)}</b> · {changeText(row)}
              {row.executed_at ? <span className="muted"> · {formatDateTime(row.executed_at)}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="muted">Mỗi thay đổi đều được đội ngũ duyệt trước khi hệ thống thực hiện.</p>
    </div>
  );
}

export default function AgentSummaryPage() {
  return (
    <PortalPageShell breadcrumb={[{ label: 'Meta Ads', href: '/meta' }, { label: 'Tóm tắt agent' }]} width="default">
      {({ token }) => (
        <>
          <h1>Tóm tắt hoạt động agent</h1>
          {portalSummaryEnabled() ? (
            <>
              <SummaryBody token={token} />
              {portalChangesEnabled() ? <ChangesSection token={token} /> : null}
            </>
          ) : (
            <div className="card" role="status" data-testid="portal-agent-summary-flag-off">
              <b>Tính năng đang tắt</b>
              <p>Trang này chưa được bật.</p>
            </div>
          )}
        </>
      )}
    </PortalPageShell>
  );
}
