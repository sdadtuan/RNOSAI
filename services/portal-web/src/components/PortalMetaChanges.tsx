import { fmtDateTime as formatDateTime } from '../lib/format';
import { CHANGES_NOTE, changeStatusText, changeText, type ChangesState } from '../lib/portal/meta-changes';

/** GĐ3: mục "Thay đổi đã thực hiện" của khách, chỉ đọc. Trạng thái 'off' không render gì. */
export function PortalMetaChangesView({ state }: { state: ChangesState }) {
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
      <p className="muted">{CHANGES_NOTE}</p>
    </div>
  );
}
