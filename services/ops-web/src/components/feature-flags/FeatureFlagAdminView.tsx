'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  canEnable,
  confirmReady,
  enabledDependents,
  filterFlags,
  type FlagCard,
  type FlagGroupId,
} from '@/lib/feature-flags/admin-view';

const GROUPS: Array<{ id: FlagGroupId | 'all'; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'gd01', label: 'GĐ0–GĐ1 (B1–B16)' },
  { id: 'gd2', label: 'GĐ2 (C1–C18)' },
  { id: 'gd3', label: 'GĐ3 (D2–D12)' },
  { id: 'stage2', label: 'Chặng 2 (Runtime & Pilot)' },
  { id: 'content', label: 'Content Agent (E0–E11, 2A, 2B)' },
  { id: 'gd4', label: 'GĐ4 CRM (4A–4B)' },
  { id: 'system', label: 'Cờ hệ thống khác' },
];

const REASON_MIN = 5;

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}

function enableBlockHint(flag: FlagCard): string {
  if (flag.source === 'env_locked_off') return 'Không bật được: cờ đang bị khóa tắt bởi env.';
  if (flag.source === 'env_override') return 'Không bật được: cờ đang bị env ghi đè.';
  const failed = flag.prerequisites.filter((item) => item.blocking && !item.ok);
  if (!failed.length) return '';
  return `Không bật được: ${failed.map((item) => item.hint || item.id).join('; ')}`;
}

export function FeatureFlagAdminView(props: {
  flags: FlagCard[];
  canWrite: boolean;
  safety: { k0_active?: boolean; k0_env?: boolean; k0_db?: boolean; k6_active?: boolean; breakers?: Array<{ breaker_code?: string }> };
  systemFlags?: Array<{ group: string; flags: Array<{ name: string; enabled: boolean }> }>;
  audit?: Array<{ flag_name: string; reason: string; actor_user_id: string; actor_email?: string | null; created_at: string }>;
  pilotTargetIds?: string[];
  onToggle?: (flag: FlagCard, enabled: boolean, reason: string, typed: string, confirmCascade: boolean) => void | Promise<void>;
  onSaveConfig?: (flag: FlagCard, config: Record<string, unknown>, reason: string) => void | Promise<void>;
  onAttest?: (flag: FlagCard, reason: string) => void | Promise<void>;
}) {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<FlagGroupId | 'all'>('all');
  const [mode, setMode] = useState<'all' | 'on' | 'off' | 'locked' | 'blocked' | 'dangerous'>('all');
  const [pending, setPending] = useState<FlagCard | null>(null);
  const [pendingAction, setPendingAction] = useState<'toggle' | 'attest'>('toggle');
  const [popupReason, setPopupReason] = useState('');
  const [configReason, setConfigReason] = useState('');
  const [typed, setTyped] = useState('');
  const [popupError, setPopupError] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pilotText, setPilotText] = useState((props.pilotTargetIds ?? []).join(', '));
  const [mediaUrl, setMediaUrl] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const reasonRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setPilotText((props.pilotTargetIds ?? []).join(', '));
  }, [props.pilotTargetIds]);
  const visible = useMemo(() => filterFlags(props.flags, query, group, mode), [props.flags, query, group, mode]);
  const cascade = pending && pendingAction === 'toggle' && pending.enabled ? enabledDependents(pending, props.flags) : [];
  const breakers = props.safety.breakers ?? [];
  const cb12 = breakers.some((item) => item.breaker_code === 'CB-12');
  const turningOn = Boolean(pending && pendingAction === 'toggle' && !pending.enabled);
  const needsTypedName = Boolean(pending && turningOn && pending.dangerous);
  const popupReady = pending
    ? pendingAction === 'attest'
      ? popupReason.trim().length >= REASON_MIN
      : confirmReady(pending, turningOn, popupReason, typed)
    : false;
  const popupBlock = !pending
    ? ''
    : popupReason.trim().length < REASON_MIN
      ? `Chưa xác nhận được: lý do tối thiểu ${REASON_MIN} ký tự.`
      : needsTypedName && typed !== pending.name
        ? 'Chưa xác nhận được: cần gõ đúng tên cờ.'
        : '';

  function closePopup() {
    setPending(null);
    setPendingAction('toggle');
    setPopupReason('');
    setTyped('');
    setPopupError('');
    setBusy(false);
  }

  function openPopup(flag: FlagCard, action: 'toggle' | 'attest') {
    setPending(flag);
    setPendingAction(action);
    setPopupReason('');
    setTyped('');
    setPopupError('');
    setNotice(null);
  }

  useEffect(() => {
    if (!pending) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    reasonRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closePopup();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener('keydown', onKey);
    };
  }, [pending]);

  async function submitPopup() {
    if (!pending || !popupReady || busy) return;
    setBusy(true);
    setPopupError('');
    try {
      if (pendingAction === 'attest') {
        await props.onAttest?.(pending, popupReason);
        setNotice({ kind: 'ok', text: `Đã lưu xác nhận thủ công cho ${pending.name}.` });
      } else {
        await props.onToggle?.(pending, !pending.enabled, popupReason, typed, cascade.length > 0);
        setNotice({ kind: 'ok', text: `${pending.enabled ? 'Đã tắt' : 'Đã bật'} ${pending.name}.` });
      }
      closePopup();
    } catch (error) {
      setPopupError(errorMessage(error, 'Không thực hiện được thao tác'));
      setBusy(false);
    }
  }

  async function saveConfig() {
    const publish = props.flags.find((flag) => flag.name === 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED');
    if (!publish) return;
    const ids = pilotText.split(',').map((item) => item.trim()).filter(Boolean);
    setNotice(null);
    try {
      await props.onSaveConfig?.(publish, {
        pilot_target_ids: ids,
        ...(mediaUrl.trim() ? { public_media_base_url: mediaUrl.trim() } : {}),
        ...(ownerId.trim() ? { qc12_owner_id: ownerId.trim() } : {}),
      }, configReason);
      setNotice({ kind: 'ok', text: 'Đã lưu cấu hình pilot.' });
    } catch (error) {
      setNotice({ kind: 'error', text: errorMessage(error, 'Không lưu được cấu hình') });
    }
  }

  return (
    <div className="stack" style={{ display: 'grid', gap: 16 }}>
      <div className="card" role="status">
        K0 env: {props.safety.k0_env ? 'ĐANG CHẶN' : 'không chặn'} · K0 DB: {props.safety.k0_db ? 'ĐANG CHẶN' : 'không chặn'} ·
        K6: {props.safety.k6_active ? 'ĐANG CHẶN' : 'không chặn'} · Breaker đang bật: {breakers.length}
        {cb12 ? ' · CB-12 đang bật' : ''}
        {breakers.length ? ` (${breakers.map((item) => item.breaker_code).filter(Boolean).join(', ')})` : ''}
        {props.safety.k0_active || props.safety.k6_active ? ' — thao tác ghi đang bị khóa.' : ''}
      </div>
      {notice ? (
        <div className="card" role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.text}
        </div>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <input className="input" aria-label="Tìm cờ" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Tìm theo tên hoặc mô tả" />
        <select className="input" aria-label="Giai đoạn" value={group} onChange={(e) => setGroup(e.target.value as FlagGroupId | 'all')}>
          {GROUPS.map((item) => (
            <option key={item.id} value={item.id}>{item.label}</option>
          ))}
        </select>
        <select className="input" aria-label="Bộ lọc" value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
          <option value="all">Tất cả trạng thái</option>
          <option value="on">Đang BẬT</option>
          <option value="off">Đang TẮT</option>
          <option value="locked">Bị khóa env</option>
          <option value="blocked">Chưa đủ điều kiện</option>
          <option value="dangerous">Cờ nguy hiểm</option>
        </select>
      </div>
      {props.canWrite ? (
        <section className="card">
          <h2>PILOT_TARGET_IDS</h2>
          <p>Chỉ chữ số ASCII. Rỗng = chặn tất cả đăng thật.</p>
          <input className="input" aria-label="PILOT_TARGET_IDS" value={pilotText} onChange={(e) => setPilotText(e.target.value)} />
          <input className="input" aria-label="public_media_base_url" value={mediaUrl} onChange={(e) => setMediaUrl(e.target.value)} placeholder="https://media.example" />
          <input className="input" aria-label="qc12_owner_id" value={ownerId} onChange={(e) => setOwnerId(e.target.value)} placeholder="QC-12 owner id" />
          <button
            type="button"
            className="btn btn-secondary"
            disabled={configReason.trim().length < REASON_MIN}
            onClick={() => { void saveConfig(); }}
          >
            Lưu cấu hình pilot
          </button>
          <label>
            Lý do lưu cấu hình
            <input className="input" value={configReason} onChange={(e) => setConfigReason(e.target.value)} />
          </label>
        </section>
      ) : null}
      {group === 'system' ? (
        <div className="card">
          {(props.systemFlags ?? []).map((block) => (
            <section key={block.group}>
              <h2>{block.group}</h2>
              <ul>
                {block.flags.map((flag) => (
                  <li key={flag.name}>{flag.name}: {flag.enabled ? 'BẬT' : 'TẮT'} (chỉ đọc)</li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
          {visible.map((flag) => {
            const blocked = !flag.enabled && !canEnable(flag);
            const hint = blocked ? enableBlockHint(flag) : '';
            return (
              <article key={flag.name} className="card">
                <h3 style={{ margin: 0 }}>{flag.label}</h3>
                <p style={{ margin: '4px 0', fontSize: 12 }}>{flag.name}</p>
                <p>
                  <span className="badge">{flag.enabled ? 'BẬT' : 'TẮT'}</span> · nguồn {flag.source}
                  {flag.dangerous ? ' · nguy hiểm' : ''}
                </p>
                {flag.restart_required ? <p>{flag.restart_required}</p> : null}
                <ul>
                  {flag.prerequisites.map((item) => (
                    <li key={item.id}>{item.ok ? '✅' : '❌'} {item.id}{item.ok ? '' : `: ${item.hint}`}</li>
                  ))}
                </ul>
                <p>Phụ thuộc: {flag.depends_on.join(', ') || '—'}</p>
                <p>Bị phụ thuộc: {flag.dependents.join(', ') || '—'}</p>
                <p>Lần cuối: {flag.updated_by || '—'} · {flag.updated_at || '—'} · {flag.last_reason || '—'}</p>
                {props.canWrite ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={blocked}
                      title={hint || undefined}
                      onClick={() => openPopup(flag, 'toggle')}
                    >
                      {flag.enabled ? 'Tắt' : 'Bật'}
                    </button>
                    {hint ? <p style={{ margin: '6px 0 0', fontSize: 12 }}>{hint}</p> : null}
                    {flag.dangerous ? (
                      <button type="button" className="btn btn-secondary" onClick={() => openPopup(flag, 'attest')}>
                        Xác nhận thủ công
                      </button>
                    ) : null}
                  </>
                ) : (
                  <p>Chỉ đọc</p>
                )}
              </article>
            );
          })}
        </div>
      )}
      {pending ? (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(20, 28, 20, 0.45)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 50,
          }}
          onClick={closePopup}
        >
          <div
            className="card"
            role="dialog"
            aria-modal="true"
            aria-label={pendingAction === 'attest' ? 'Xác nhận thủ công' : 'Xác nhận đổi cờ'}
            onClick={(event) => event.stopPropagation()}
            style={{ width: 'min(480px, 92vw)', padding: 16 }}
          >
            <p>
              {pendingAction === 'attest' ? 'Xác nhận thủ công' : pending.enabled ? 'Tắt' : 'Bật'} {pending.name}
            </p>
            {cascade.length ? <p>Cờ phụ thuộc đang bật: {cascade.map((item) => item.name).join(', ')}. Xác nhận sẽ tắt đồng loạt.</p> : null}
            <p>Lý do tối thiểu {REASON_MIN} ký tự</p>
            <label>
              Lý do
              <input
                ref={reasonRef}
                className="input"
                aria-label="Lý do"
                value={popupReason}
                onChange={(e) => setPopupReason(e.target.value)}
              />
            </label>
            {needsTypedName ? (
              <>
                <p>Gõ đúng tên cờ để xác nhận</p>
                <label>
                  Gõ đúng tên cờ
                  <input className="input" aria-label="Xác nhận tên cờ" value={typed} onChange={(e) => setTyped(e.target.value)} />
                </label>
              </>
            ) : null}
            {popupBlock ? <p>{popupBlock}</p> : null}
            {popupError ? <p role="alert">{popupError}</p> : null}
            <button
              type="button"
              className="btn btn-primary"
              disabled={!popupReady || busy}
              onClick={() => { void submitPopup(); }}
            >
              {cascade.length ? 'Xác nhận tắt đồng loạt' : 'Xác nhận'}
            </button>
            <button type="button" className="btn btn-ghost" onClick={closePopup}>Hủy</button>
          </div>
        </div>
      ) : null}
      <section className="card">
        <h2>Lịch sử</h2>
        <ul>
          {(props.audit ?? []).map((row, index) => (
            <li key={index}>{row.created_at} · {row.flag_name} · {row.actor_email || row.actor_user_id} · {row.reason}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}
