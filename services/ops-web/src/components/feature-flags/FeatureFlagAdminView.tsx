'use client';

import { useEffect, useMemo, useState } from 'react';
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

export function FeatureFlagAdminView(props: {
  flags: FlagCard[];
  canWrite: boolean;
  safety: { k0_active?: boolean; k0_env?: boolean; k0_db?: boolean; k6_active?: boolean; breakers?: Array<{ breaker_code?: string }> };
  systemFlags?: Array<{ group: string; flags: Array<{ name: string; enabled: boolean }> }>;
  audit?: Array<{ flag_name: string; reason: string; actor_user_id: string; actor_email?: string | null; created_at: string }>;
  pilotTargetIds?: string[];
  onToggle?: (flag: FlagCard, enabled: boolean, reason: string, typed: string, confirmCascade: boolean) => void;
  onSaveConfig?: (flag: FlagCard, config: Record<string, unknown>, reason: string) => void;
  onAttest?: (flag: FlagCard, reason: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<FlagGroupId | 'all'>('all');
  const [mode, setMode] = useState<'all' | 'on' | 'off' | 'locked' | 'blocked' | 'dangerous'>('all');
  const [pending, setPending] = useState<FlagCard | null>(null);
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const [pilotText, setPilotText] = useState((props.pilotTargetIds ?? []).join(', '));
  const [mediaUrl, setMediaUrl] = useState('');
  const [ownerId, setOwnerId] = useState('');
  useEffect(() => {
    setPilotText((props.pilotTargetIds ?? []).join(', '));
  }, [props.pilotTargetIds]);
  const visible = useMemo(() => filterFlags(props.flags, query, group, mode), [props.flags, query, group, mode]);
  const cascade = pending && pending.enabled ? enabledDependents(pending, props.flags) : [];
  const breakers = props.safety.breakers ?? [];
  const cb12 = breakers.some((item) => item.breaker_code === 'CB-12');

  return (
    <div className="stack" style={{ display: 'grid', gap: 16 }}>
      <div className="card" role="status">
        K0 env: {props.safety.k0_env ? 'ĐANG CHẶN' : 'không chặn'} · K0 DB: {props.safety.k0_db ? 'ĐANG CHẶN' : 'không chặn'} ·
        K6: {props.safety.k6_active ? 'ĐANG CHẶN' : 'không chặn'} · Breaker đang bật: {breakers.length}
        {cb12 ? ' · CB-12 đang bật' : ''}
        {breakers.length ? ` (${breakers.map((item) => item.breaker_code).filter(Boolean).join(', ')})` : ''}
        {props.safety.k0_active || props.safety.k6_active ? ' — thao tác ghi đang bị khóa.' : ''}
      </div>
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
            disabled={reason.trim().length < 5}
            onClick={() => {
              const publish = props.flags.find((flag) => flag.name === 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED');
              if (!publish) return;
              const ids = pilotText.split(',').map((item) => item.trim()).filter(Boolean);
              props.onSaveConfig?.(publish, {
                pilot_target_ids: ids,
                ...(mediaUrl.trim() ? { public_media_base_url: mediaUrl.trim() } : {}),
                ...(ownerId.trim() ? { qc12_owner_id: ownerId.trim() } : {}),
              }, reason || 'cap nhat pilot');
            }}
          >
            Lưu cấu hình pilot
          </button>
          <label>
            Lý do lưu cấu hình
            <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} />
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
          {visible.map((flag) => (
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
                    disabled={!flag.enabled && !canEnable(flag)}
                    onClick={() => setPending(flag)}
                  >
                    {flag.enabled ? 'Tắt' : 'Bật'}
                  </button>
                  {flag.dangerous ? (
                    <button type="button" className="btn btn-secondary" onClick={() => props.onAttest?.(flag, reason || 'xac nhan thu cong')}>
                      Xác nhận thủ công
                    </button>
                  ) : null}
                </>
              ) : (
                <p>Chỉ đọc</p>
              )}
            </article>
          ))}
        </div>
      )}
      {pending ? (
        <div className="card" role="dialog" aria-label="Xác nhận đổi cờ">
          <p>{pending.enabled ? 'Tắt' : 'Bật'} {pending.name}</p>
          {cascade.length ? <p>Cờ phụ thuộc đang bật: {cascade.map((item) => item.name).join(', ')}. Xác nhận sẽ tắt đồng loạt.</p> : null}
          <label>
            Lý do
            <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {pending.dangerous && !pending.enabled ? (
            <label>
              Gõ đúng tên cờ
              <input className="input" aria-label="Xác nhận tên cờ" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </label>
          ) : null}
          <button
            type="button"
            className="btn btn-primary"
            disabled={!confirmReady(pending, !pending.enabled, reason, typed)}
            onClick={() => {
              props.onToggle?.(pending, !pending.enabled, reason, typed, cascade.length > 0);
              setPending(null);
              setReason('');
              setTyped('');
            }}
          >
            {cascade.length ? 'Xác nhận tắt đồng loạt' : 'Xác nhận'}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setPending(null)}>Hủy</button>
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
