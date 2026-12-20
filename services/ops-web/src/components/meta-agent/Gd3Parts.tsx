'use client';

import { useEffect, useRef, useState } from 'react';
import { Button, Card, Input, Table } from '@rnosai/ui';
import {
  conditionView,
  countdown,
  crButtons,
  crStatusView,
  KILL_LEVEL_TEXT,
  KILL_LEVELS,
  killCan,
  killConfirmReady,
  reasonReady,
  riskTone,
  scopeClassView,
  showJson,
  UNDO_CLOSED_TEXT,
  undoExpiredHint,
  whenText,
  type AuditRow,
  type BreakerReply,
  type CrDetail,
  type CrRow,
  type CrVerb,
  type FullAccessReply,
  type GateReply,
  type KillLevel,
  type KillReply,
  type LedgerRecord,
  type PolicyReply,
  type TokenRow,
} from '@/lib/meta-agent/gd3';
import { NOT_SET, shortId } from '@/lib/meta-agent/recommendations';
import { ScrollFrame } from './console-parts';
import { ToneBadge } from './recommendation-parts';

/* ---------- Hàng CR ---------- */

export function CrTable({ rows, selected, onSelect }: { rows: CrRow[]; selected?: string; onSelect: (id: string) => void }) {
  if (rows.length === 0) return <p data-testid="gd3-cr-empty">Không có CR nào khớp bộ lọc.</p>;
  return (
    <ScrollFrame>
      <Table className="data-table" aria-label="Danh sách CR">
        <thead>
          <tr>
            <th>Mã</th>
            <th>Hành động</th>
            <th>Ad account</th>
            <th>Rủi ro</th>
            <th>Trạng thái</th>
            <th>Tạo lúc</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className={row.id === selected ? 'is-selected' : undefined}>
              <td className="mono">{shortId(row.id)}</td>
              <td>
                <b>{row.action || NOT_SET}</b>
                <div className="maa-sm muted">
                  {showJson(row.old_value)} → {showJson(row.new_value)} {row.currency ?? ''}
                </div>
                {row.source === 'rollback' ? <div className="maa-sm muted">CR hoàn tác</div> : null}
              </td>
              <td className="mono">{row.external_account_id || NOT_SET}</td>
              <td>
                <ToneBadge view={{ label: row.risk_level || NOT_SET, tone: riskTone(row.risk_level) }} />
              </td>
              <td>
                <ToneBadge view={crStatusView(row.status)} />
              </td>
              <td>{whenText(row.created_at)}</td>
              <td>
                <Button variant="secondary" size="sm" onClick={() => onSelect(row.id)}>
                  Xem
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </ScrollFrame>
  );
}

type CrActionHandler = (verb: CrVerb, body: Record<string, unknown>) => void;

/** Chi tiết CR: chữ ký, bước còn thiếu, đếm ngược trễ thực thi và cửa sổ hoàn tác, nút theo vai trò. */
export function CrDetailView({
  cr,
  roles,
  now,
  busy,
  error,
  onAction,
}: {
  cr: CrDetail;
  roles: readonly string[];
  now: Date;
  busy?: boolean;
  error?: string;
  onAction: CrActionHandler;
}) {
  const buttons = crButtons(cr, roles, now);
  const [mode, setMode] = useState<'' | 'reject' | 'edit' | 'cancel' | 'rollback' | 'undo'>('');
  const [text, setText] = useState('');
  const [value, setValue] = useState('');
  const [inputError, setInputError] = useState('');
  const anyButton = Object.values(buttons).some(Boolean);
  const undoHint = undoExpiredHint(cr, roles, now, Boolean(error?.startsWith(UNDO_CLOSED_TEXT)));
  const rollbackRef = useRef<HTMLSpanElement>(null);
  const pointToRollback = Boolean(undoHint?.pointToRollback);

  useEffect(() => {
    if (pointToRollback) rollbackRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [pointToRollback]);

  function submit() {
    if ((mode === 'reject' || mode === 'rollback') && !reasonReady(text)) {
      setInputError('Cần nhập lý do.');
      return;
    }
    if (mode === 'edit') {
      const parsed = Number(value);
      if (!value.trim() || Number.isNaN(parsed)) {
        setInputError('Cần nhập giá trị mới là số.');
        return;
      }
      onAction('edit-approve', { edits: { new_value: parsed }, ...(text.trim() ? { comment: text.trim() } : {}) });
    } else if (mode === 'reject') onAction('reject', { reason: text.trim() });
    else if (mode === 'cancel') onAction('cancel', text.trim() ? { reason: text.trim() } : {});
    else if (mode === 'rollback') onAction('rollback', { reason: text.trim() });
    else if (mode === 'undo') onAction('undo', text.trim() ? { reason: text.trim() } : {});
    setInputError('');
  }

  return (
    <Card data-testid="gd3-cr-detail">
      <h3>
        CR <span className="mono">{shortId(cr.id)}</span> <ToneBadge view={crStatusView(cr.status)} />
      </h3>
      {cr.rollback_waits_for_person ? (
        <div className="maa-callout maa-callout--warn" role="status" data-testid="gd3-c6-hold">
          <b>CR hoàn tác đang chờ người duyệt</b>
          <span>
            Chốt chặn C6: CR hoàn tác không tự chạy khi đối tượng đã bị người khác sửa sau lần thực thi. Cần một người
            duyệt trước khi hoàn tác.
          </span>
        </div>
      ) : null}
      <dl className="maa-dl">
        <dt>Hành động</dt>
        <dd>{cr.action || NOT_SET}</dd>
        <dt>Thay đổi</dt>
        <dd>
          {showJson(cr.old_value)} → {showJson(cr.new_value)} {cr.currency ?? ''}
        </dd>
        <dt>Ad account / đối tượng</dt>
        <dd className="mono">
          {cr.external_account_id || NOT_SET} · {cr.external_object_id || NOT_SET}
        </dd>
        <dt>Rủi ro · mức tự chủ</dt>
        <dd>
          {cr.risk_level || NOT_SET} · {cr.autonomy_level || NOT_SET}
        </dd>
        <dt>Thực thi sau (trễ 15 phút)</dt>
        <dd data-testid="gd3-delay">
          {whenText(cr.execute_after)} ({countdown(cr.execute_after, now)})
        </dd>
        <dt>Hết hạn duyệt</dt>
        <dd>
          {whenText(cr.expires_at)} ({countdown(cr.expires_at, now)})
        </dd>
        <dt>Hoàn tác nhanh (24 giờ)</dt>
        <dd data-testid="gd3-undo">
          {cr.undo_until ? `${whenText(cr.undo_until)} (${countdown(cr.undo_until, now)})` : 'Không có'}
        </dd>
        {cr.execution_error ? (
          <>
            <dt>Lỗi thực thi</dt>
            <dd>{cr.execution_error}</dd>
          </>
        ) : null}
        {cr.parent_cr_id ? (
          <>
            <dt>CR gốc</dt>
            <dd className="mono">{shortId(cr.parent_cr_id)}</dd>
          </>
        ) : null}
      </dl>
      <h4>Chữ ký</h4>
      {cr.signatures.length === 0 ? <p className="maa-sm muted">Chưa có chữ ký.</p> : null}
      <ul data-testid="gd3-signatures">
        {cr.signatures.map((s, index) => (
          <li key={`${s.approver_id}-${index}`}>
            <span className="mono">{shortId(s.approver_id)}</span> · {s.role} · {s.decision} · {whenText(s.decided_at)}
            {s.comment ? ` · ${s.comment}` : ''}
          </li>
        ))}
      </ul>
      {undoHint ? (
        <div className="maa-callout maa-callout--info" role="status" data-testid="gd3-undo-expired">
          {undoHint.text}
        </div>
      ) : null}
      {cr.missing_steps.length > 0 ? (
        <p className="maa-sm" data-testid="gd3-missing">
          Còn thiếu chữ ký: {cr.missing_steps.map((step) => step.join(' hoặc ')).join('; ')}
        </p>
      ) : null}
      {!anyButton ? (
        <p className="maa-sm muted" data-testid="gd3-view-only">
          Không có thao tác nào cho vai trò của bạn ở trạng thái này.
        </p>
      ) : (
        <div className="maa-row" data-testid="gd3-cr-buttons">
          {buttons.approve ? (
            <Button variant="primary" size="sm" disabled={busy} onClick={() => onAction('approve', {})}>
              Duyệt
            </Button>
          ) : null}
          {buttons.editApprove ? (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setMode('edit')}>
              Sửa rồi duyệt
            </Button>
          ) : null}
          {buttons.reject ? (
            <Button variant="danger" size="sm" disabled={busy} onClick={() => setMode('reject')}>
              Từ chối
            </Button>
          ) : null}
          {buttons.cancel ? (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setMode('cancel')}>
              Huỷ CR
            </Button>
          ) : null}
          {buttons.rollback ? (
            <span ref={rollbackRef} className={pointToRollback ? 'maa-highlight' : undefined} data-testid="gd3-rollback">
              <Button variant="danger" size="sm" disabled={busy} onClick={() => setMode('rollback')}>
                Hoàn tác
              </Button>
            </span>
          ) : null}
          {buttons.undo ? (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setMode('undo')}>
              Hoàn tác nhanh
            </Button>
          ) : null}
        </div>
      )}
      {mode ? (
        <div className="maa-field">
          {mode === 'edit' ? (
            <>
              <label className="form-label" htmlFor="gd3-new-value">
                Giá trị mới
              </label>
              <Input id="gd3-new-value" value={value} onChange={(event) => setValue(event.target.value)} />
            </>
          ) : null}
          <label className="form-label" htmlFor="gd3-reason">
            {mode === 'reject' || mode === 'rollback' ? 'Lý do (bắt buộc)' : 'Ghi chú (không bắt buộc)'}
          </label>
          <Input id="gd3-reason" value={text} error={Boolean(inputError)} onChange={(event) => setText(event.target.value)} />
          {inputError ? (
            <p className="error" role="alert">
              {inputError}
            </p>
          ) : null}
          <div className="maa-row">
            <Button variant="primary" size="sm" disabled={busy} onClick={submit}>
              Xác nhận
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setMode('')}>
              Thôi
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </Card>
  );
}

/* ---------- Policy & autonomy ---------- */

export function PolicyView({ data }: { data: PolicyReply }) {
  const keys = Object.keys(data.values).sort();
  return (
    <Card data-testid="gd3-policy">
      <h3>Policy đang áp dụng (chỉ xem)</h3>
      <p className="maa-sm muted">Phiên bản: {data.policy_version || NOT_SET}. Sửa policy theo quy trình đề xuất, không sửa ở đây.</p>
      <ScrollFrame>
        <Table className="data-table" aria-label="Tham số policy">
          <thead>
            <tr>
              <th>Tham số</th>
              <th>Giá trị</th>
              <th>Nguồn</th>
            </tr>
          </thead>
          <tbody>
            {keys.map((key) => (
              <tr key={key}>
                <td className="mono">{key}</td>
                <td>{showJson(data.values[key])}</td>
                <td className="maa-sm muted">{showJson(data.sources[key])}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </ScrollFrame>
    </Card>
  );
}

export function GateView({ title, data }: { title: string; data: GateReply }) {
  return (
    <Card data-testid="gd3-gate">
      <h3>
        {title}{' '}
        <ToneBadge view={data.passed ? { label: 'Đủ điều kiện', tone: 'ok' } : { label: 'Chưa đủ', tone: 'warn' }} />
      </h3>
      <ScrollFrame>
        <Table className="data-table" aria-label={title}>
          <thead>
            <tr>
              <th>Điều kiện</th>
              <th>Kết quả</th>
              <th>Giá trị / ngưỡng</th>
              <th>Lý do</th>
            </tr>
          </thead>
          <tbody>
            {data.conditions.map((c) => (
              <tr key={c.name}>
                <td className="mono">{c.name}</td>
                <td>
                  <ToneBadge view={conditionView(c.status)} />
                </td>
                <td>
                  {showJson(c.value)} / {showJson(c.threshold)}
                </td>
                <td className="maa-sm muted">{c.reason || NOT_SET}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </ScrollFrame>
    </Card>
  );
}

const LEDGER_KIND: Record<string, string> = {
  pending: 'Yêu cầu nâng mức (chờ người thứ hai)',
  pending_closed: 'Đóng yêu cầu',
  promoted: 'Đã nâng mức',
  demoted: 'Đã hạ mức',
  fact: 'Ghi sự kiện kiểm thử',
  freeze: 'Đóng băng',
  unfreeze: 'Gỡ đóng băng',
  playbook_run: 'Lượt chạy playbook',
};

export function LedgerView({ records }: { records: LedgerRecord[] }) {
  return (
    <Card data-testid="gd3-ledger">
      <h3>Sổ nâng/hạ mức tự chủ</h3>
      {records.length === 0 ? <p className="maa-sm muted">Chưa có bản ghi.</p> : null}
      <ul>
        {records.map((r, index) => (
          <li key={String(r.id ?? index)}>
            {whenText(r.at as string | undefined)} · {LEDGER_KIND[String(r.kind)] ?? String(r.kind ?? NOT_SET)}
            {r.action_type ? ` · ${String(r.action_type)}` : ''}
            {r.playbook_code ? ` · ${String(r.playbook_code)}` : ''}
            {r.level ? ` · ${String(r.level)}` : ''}
            {r.reason ? ` · ${String(r.reason)}` : ''}
            {r.kind === 'pending' && r.id ? (
              <span className="maa-sm muted">
                {' '}
                (mã chờ <span className="mono">{String(r.id)}</span>)
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/* ---------- An toàn ---------- */

type KillHandler = (mode: 'activate' | 'deactivate', body: { level: KillLevel; reason: string; scope_id?: string }) => void;

/** Kill switch: K0 chỉ xem; K1–K5 bật/tắt hai bước (chọn rồi gõ lại mã cấp + lý do). */
export function KillSwitchView({
  data,
  roles,
  busy,
  error,
  onAction,
}: {
  data: KillReply;
  roles: readonly string[];
  busy?: boolean;
  error?: string;
  onAction: KillHandler;
}) {
  const [step, setStep] = useState<{ level: KillLevel; mode: 'activate' | 'deactivate' } | null>(null);
  const [typed, setTyped] = useState('');
  const [reason, setReason] = useState('');
  const [scopeId, setScopeId] = useState('');
  const active = (level: string) => data.switches.filter((s) => s.level === level);

  return (
    <Card data-testid="gd3-kill">
      <h3>Kill switch</h3>
      <div className={`maa-callout ${data.k0.engaged ? 'maa-callout--danger' : 'maa-callout--info'}`} role="status" data-testid="gd3-k0">
        <b>K0 — {data.k0.engaged ? 'ĐANG BẬT' : 'đang tắt'}</b>
        <span>{KILL_LEVEL_TEXT.K0}. Khi bật, mọi tài khoản tạm về L0, không ghi hạ mức.</span>
      </div>
      <ScrollFrame>
        <Table className="data-table" aria-label="Kill switch K1–K5">
          <thead>
            <tr>
              <th>Cấp</th>
              <th>Phạm vi</th>
              <th>Đang bật</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {KILL_LEVELS.map((level) => {
              const rows = active(level);
              return (
                <tr key={level}>
                  <td>
                    <b>{level}</b>
                  </td>
                  <td>{KILL_LEVEL_TEXT[level]}</td>
                  <td>
                    {rows.length === 0 ? (
                      <span className="maa-sm muted">Không</span>
                    ) : (
                      rows.map((r, index) => (
                        <div key={`${r.scope_id}-${index}`} className="maa-sm">
                          <span className="mono">{r.scope_id || 'cả tenant'}</span> · {r.reason || NOT_SET} · {whenText(r.activated_at)}
                        </div>
                      ))
                    )}
                  </td>
                  <td>
                    <div className="maa-row">
                      {killCan(roles, level, 'activate') ? (
                        <Button variant="danger" size="sm" disabled={busy} onClick={() => setStep({ level, mode: 'activate' })}>
                          Bật {level}
                        </Button>
                      ) : null}
                      {rows.length > 0 && killCan(roles, level, 'deactivate') ? (
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => setStep({ level, mode: 'deactivate' })}>
                          Tắt {level}
                        </Button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </ScrollFrame>
      {step ? (
        <div className="maa-callout maa-callout--warn" data-testid="gd3-kill-confirm">
          <b>
            Xác nhận {step.mode === 'activate' ? 'bật' : 'tắt'} {step.level} ({KILL_LEVEL_TEXT[step.level]})
          </b>
          {step.level !== 'K1' ? (
            <>
              <label className="form-label" htmlFor="gd3-kill-scope">
                Mã phạm vi ({step.level === 'K2' ? 'mã khách' : 'mã ad account / playbook / đối tượng'})
              </label>
              <Input id="gd3-kill-scope" value={scopeId} onChange={(event) => setScopeId(event.target.value)} />
            </>
          ) : null}
          <label className="form-label" htmlFor="gd3-kill-reason">
            Lý do (bắt buộc)
          </label>
          <Input id="gd3-kill-reason" value={reason} onChange={(event) => setReason(event.target.value)} />
          <label className="form-label" htmlFor="gd3-kill-typed">
            Gõ lại “{step.level}” để xác nhận
          </label>
          <Input id="gd3-kill-typed" value={typed} onChange={(event) => setTyped(event.target.value)} />
          <div className="maa-row">
            <Button
              variant="danger"
              size="sm"
              disabled={busy || !killConfirmReady(step.level, typed, reason)}
              onClick={() => {
                onAction(step.mode, { level: step.level, reason: reason.trim(), ...(scopeId.trim() ? { scope_id: scopeId.trim() } : {}) });
                setStep(null);
                setTyped('');
                setReason('');
                setScopeId('');
              }}
            >
              Xác nhận
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setStep(null)}>
              Thôi
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </Card>
  );
}

export function BreakerView({
  data,
  canReset,
  busy,
  error,
  onReset,
}: {
  data: BreakerReply;
  canReset: boolean;
  busy?: boolean;
  error?: string;
  onReset: (body: { code: string; reason: string; scope?: string; scope_id?: string }) => void;
}) {
  const [target, setTarget] = useState<{ code: string; scope: string; scope_id: string | null } | null>(null);
  const [reason, setReason] = useState('');
  const names = Object.fromEntries(data.catalog.map((c) => [c.code, c]));
  const open = data.breakers.filter((b) => b.state !== 'closed');
  return (
    <Card data-testid="gd3-breakers">
      <h3>Cầu dao (circuit breaker)</h3>
      {open.length === 0 ? <p className="maa-sm muted">Không có cầu dao nào đang mở.</p> : null}
      <ScrollFrame>
        <Table className="data-table" aria-label="Cầu dao">
          <thead>
            <tr>
              <th>Mã</th>
              <th>Phạm vi</th>
              <th>Trạng thái</th>
              <th>Lý do</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.breakers.map((b) => (
              <tr key={`${b.code}-${b.scope}-${b.scope_id}`}>
                <td>
                  <b>{b.code}</b>
                  <div className="maa-sm muted">{names[b.code]?.name ?? ''}</div>
                </td>
                <td className="mono">
                  {b.scope} {b.scope_id ?? ''}
                </td>
                <td>
                  <ToneBadge view={b.state === 'closed' ? { label: 'Đóng', tone: 'ok' } : { label: 'Đang mở', tone: 'error' }} />
                </td>
                <td className="maa-sm">{b.reason || NOT_SET}</td>
                <td>
                  {canReset && b.state !== 'closed' ? (
                    <Button variant="secondary" size="sm" disabled={busy} onClick={() => setTarget(b)}>
                      Đặt lại
                    </Button>
                  ) : null}
                  {names[b.code]?.admin_only ? <div className="maa-sm muted">Chỉ admin đặt lại</div> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </ScrollFrame>
      {target ? (
        <div className="maa-field">
          <label className="form-label" htmlFor="gd3-breaker-reason">
            Lý do đặt lại {target.code} (bắt buộc)
          </label>
          <Input id="gd3-breaker-reason" value={reason} onChange={(event) => setReason(event.target.value)} />
          <div className="maa-row">
            <Button
              variant="primary"
              size="sm"
              disabled={busy || !reasonReady(reason)}
              onClick={() => {
                onReset({ code: target.code, reason: reason.trim(), scope: target.scope, ...(target.scope_id ? { scope_id: target.scope_id } : {}) });
                setTarget(null);
                setReason('');
              }}
            >
              Xác nhận đặt lại
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setTarget(null)}>
              Thôi
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </Card>
  );
}

export function TokenView({ rows }: { rows: TokenRow[] }) {
  return (
    <Card data-testid="gd3-tokens">
      <h3>Token ghi (chỉ thông tin, không có token)</h3>
      {rows.length === 0 ? <p className="maa-sm muted">Chưa có tài khoản Meta nào.</p> : null}
      <ScrollFrame>
        <Table className="data-table" aria-label="Token ghi">
          <thead>
            <tr>
              <th>Ad account</th>
              <th>Quyền</th>
              <th>Trạng thái token</th>
              <th>Hết hạn</th>
              <th>Làm mới gần nhất</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const view = scopeClassView(r.scope_class, r.token_scopes);
              return (
                <tr key={`${r.client_id}-${r.external_account_id}`}>
                  <td>
                    <span className="mono">{r.external_account_id}</span>
                    <div className="maa-sm muted">{r.display_name || NOT_SET}</div>
                  </td>
                  <td>
                    <ToneBadge view={view} />
                    {view.note ? <div className="maa-sm muted">{view.note}</div> : null}
                  </td>
                  <td>
                    {r.token_status || NOT_SET}
                    {r.has_encrypted_token ? '' : ' · chưa có token'}
                  </td>
                  <td>{whenText(r.token_expires_at)}</td>
                  <td>{whenText(r.last_token_refresh_at)}</td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </ScrollFrame>
    </Card>
  );
}

export function FullAccessView({ data }: { data: FullAccessReply }) {
  const total = data.total;
  const pct = total.threshold > 0 ? Math.min(100, Math.round((total.count / total.threshold) * 100)) : 0;
  return (
    <Card data-testid="gd3-full-access">
      <h3>Tiến độ 500 lượt gọi (Advanced Access)</h3>
      <p>
        {total.count}/{total.threshold} lượt trong 15 ngày ({pct}%) · {total.eligible ? 'Đủ điều kiện' : `còn thiếu ${total.missing}`}
      </p>
      <div className="maa-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${pct}%` }} />
      </div>
      {data.by_ad_account.length > 0 ? (
        <ul className="maa-sm">
          {data.by_ad_account.map((p) => (
            <li key={p.ad_account_id ?? 'none'}>
              <span className="mono">{p.ad_account_id ?? NOT_SET}</span>: {p.count}
            </li>
          ))}
        </ul>
      ) : null}
    </Card>
  );
}

export function AuditView({ title, rows, testId }: { title: string; rows: AuditRow[]; testId: string }) {
  return (
    <Card data-testid={testId}>
      <h3>{title}</h3>
      {rows.length === 0 ? <p className="maa-sm muted">Chưa có bản ghi.</p> : null}
      <ScrollFrame>
        <Table className="data-table" aria-label={title}>
          <thead>
            <tr>
              <th>#</th>
              <th>Lúc</th>
              <th>Hành động</th>
              <th>Đối tượng</th>
              <th>Người làm</th>
              <th>Mã yêu cầu</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.seq}>
                <td>{r.seq}</td>
                <td>{whenText(r.created_at)}</td>
                <td className="mono">{r.action}</td>
                <td className="mono">{r.object_ref || NOT_SET}</td>
                <td className="mono">{r.actor ? shortId(r.actor) : NOT_SET}</td>
                <td className="mono">{r.request_id || NOT_SET}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </ScrollFrame>
    </Card>
  );
}
