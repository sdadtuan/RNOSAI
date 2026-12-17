'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { StaffPageShell } from '@/components/layout';
import { useStaffAuth } from '@/components/crm/ai-orchestrator/useCeoAuth';
import {
  AI_MODE_OPTIONS,
  AI_STAGE_OPTIONS,
  aiOrchApi,
  type AiMode,
  type AiOrchSettings,
  type AiStage,
} from '@/lib/crm/ai-orchestrator-api';

export default function AiAgentSettingsPage() {
  const { user, token, logout } = useStaffAuth('/crm/ceo/ai-agent/settings');
  const [s, setS] = useState<AiOrchSettings | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    aiOrchApi.getSettings(token).then(setS).catch((e) => setErr(String(e?.message ?? e)));
  }, [token]);

  function setStage(stage: AiStage, mode: AiMode | '') {
    if (!s) return;
    const next = { ...s.stage_modes };
    if (mode) next[stage] = mode;
    else delete next[stage];
    setS({ ...s, stage_modes: next });
  }

  async function save() {
    if (!s) return;
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const saved = await aiOrchApi.saveSettings(token, {
        global_mode: s.global_mode,
        stage_modes: s.stage_modes,
        value_threshold_vnd: s.value_threshold_vnd,
        trigger_statuses: s.trigger_statuses,
        final_reviewer_positions: s.final_reviewer_positions,
      });
      setS(saved);
      setMsg('Đã lưu cài đặt.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <StaffPageShell
      user={user}
      onLogout={logout}
      breadcrumb={[{ label: 'CEO', href: '/crm/ceo' }, { label: 'AI Agent quản lý', href: '/crm/ceo/ai-agent' }, { label: 'Cài đặt' }]}
      width="default"
    >
      <h1 style={{ marginTop: 0 }}>Cài đặt AI Agent quản lý</h1>
      <p className="muted">
        Chế độ hiệu lực của mỗi khâu = <b>ghi đè của deal</b> → <b>công tắc khâu</b> → <b>công tắc tổng</b>. Chỉ CEO / Admin được lưu.
      </p>
      {err ? <div className="banner banner-error">{err}</div> : null}
      {msg ? <div className="banner banner-info">{msg}</div> : null}
      {!s ? (
        <p className="muted">Đang tải…</p>
      ) : (
        <div style={{ display: 'grid', gap: '1.25rem', maxWidth: 760 }}>
          <section>
            <h3>Công tắc tổng</h3>
            <div style={{ display: 'grid', gap: 6 }}>
              {AI_MODE_OPTIONS.map((m) => (
                <label key={m.key} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                  <input type="radio" name="global" checked={s.global_mode === m.key} onChange={() => setS({ ...s, global_mode: m.key })} />
                  <span>
                    <b>{m.label}</b> — <span className="muted">{m.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </section>

          <section>
            <h3>Công tắc từng khâu</h3>
            <table className="table" style={{ width: '100%' }}>
              <tbody>
                {AI_STAGE_OPTIONS.map((st) => (
                  <tr key={st.key}>
                    <td style={{ padding: '4px 8px' }}>{st.label}</td>
                    <td style={{ padding: '4px 8px' }}>
                      <select value={s.stage_modes[st.key] ?? ''} onChange={(e) => setStage(st.key, e.target.value as AiMode | '')}>
                        <option value="">Theo công tắc tổng</option>
                        {AI_MODE_OPTIONS.map((m) => (
                          <option key={m.key} value={m.key}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section>
            <h3>Quy tắc chuyển cho người</h3>
            <label style={{ display: 'block', marginBottom: 8 }}>
              Ngưỡng giá trị deal (VNĐ) — vượt ngưỡng thì chuyển người xử lý (0 = tắt):{' '}
              <input
                type="number"
                min={0}
                step={1000000}
                value={s.value_threshold_vnd}
                onChange={(e) => setS({ ...s, value_threshold_vnd: Number(e.target.value) })}
                style={{ width: 200 }}
              />
            </label>
            <p className="muted" style={{ fontSize: '0.85rem' }}>
              Luôn chuyển người khi: AI lỗi / thiếu dữ liệu; báo giá có hạng mục ngoài bảng giá hoặc giá 0; HĐ cần điều khoản ngoài mẫu chuẩn; AI tự kiểm tra phát hiện lỗi nghiêm trọng.
            </p>
          </section>

          <section>
            <h3>Kích hoạt & duyệt cuối</h3>
            <label style={{ display: 'block', marginBottom: 8 }}>
              Trạng thái lead kích hoạt AI (cách nhau dấu phẩy):{' '}
              <input
                value={s.trigger_statuses.join(', ')}
                onChange={(e) => setS({ ...s, trigger_statuses: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })}
                style={{ width: 260 }}
              />
            </label>
            <label style={{ display: 'block' }}>
              Mã chức danh được duyệt cuối (CEO / Leader):{' '}
              <input
                value={s.final_reviewer_positions.join(', ')}
                onChange={(e) => setS({ ...s, final_reviewer_positions: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })}
                style={{ width: 320 }}
              />
            </label>
          </section>

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary" disabled={busy || !token} onClick={() => void save()}>
              Lưu cài đặt
            </button>
            <Link href="/crm/ceo/ai-agent" className="btn btn-secondary">
              Về màn duyệt
            </Link>
          </div>
          {s.updated_by ? (
            <p className="muted" style={{ fontSize: '0.8rem' }}>
              Cập nhật lần cuối bởi {s.updated_by} {s.updated_at ? `lúc ${new Date(s.updated_at).toLocaleString('vi-VN')}` : ''}
            </p>
          ) : null}
        </div>
      )}
    </StaffPageShell>
  );
}
