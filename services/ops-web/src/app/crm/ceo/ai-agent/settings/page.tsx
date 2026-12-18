'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { StaffPageShell } from '@/components/layout';
import { useStaffAuth } from '@/components/crm/ai-orchestrator/useCeoAuth';
import {
  AI_MODE_OPTIONS,
  AI_MODEL_CHOICES,
  CUSTOM_PROVIDER_PRESETS,
  AI_PROVIDER_OPTIONS,
  AI_STAGE_OPTIONS,
  aiOrchApi,
  type AiMode,
  type AiOrchSettingsView,
  type AiProvider,
  type AiStage,
  type AiStaffMember,
} from '@/lib/crm/ai-orchestrator-api';

const DEFAULT_FAILOVER: Array<{ provider: AiProvider; enabled: boolean }> = [
  { provider: 'gemini', enabled: true },
  { provider: 'custom', enabled: true },
  { provider: 'openai', enabled: true },
];
const PROVIDER_LABEL: Record<string, string> = Object.fromEntries(AI_PROVIDER_OPTIONS.map((o) => [o.key, o.label]));

export default function AiAgentSettingsPage() {
  const { user, token, logout } = useStaffAuth('/crm/ceo/ai-agent/settings');
  const [s, setS] = useState<AiOrchSettingsView | null>(null);
  const [gemKey, setGemKey] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyMsg, setKeyMsg] = useState('');
  const [customKey, setCustomKey] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [aiStaff, setAiStaff] = useState<AiStaffMember[]>([]);
  const [staffBusyId, setStaffBusyId] = useState<number | null>(null);

  useEffect(() => {
    if (!token) return;
    aiOrchApi.getSettings(token).then(setS).catch((e) => setErr(String(e?.message ?? e)));
    aiOrchApi.listAiStaff(token).then((r) => setAiStaff(r.items ?? [])).catch(() => undefined);
  }, [token]);

  async function onToggleAiStaff(member: AiStaffMember) {
    if (!token) return;
    setStaffBusyId(member.id);
    setErr('');
    try {
      const updated = await aiOrchApi.toggleAiStaff(token, member.id, !member.ai_enabled);
      setAiStaff((prev) => prev.map((x) => (x.id === member.id ? { ...x, ai_enabled: updated.ai_enabled } : x)));
    } catch (e: unknown) {
      setErr(String((e as { message?: string })?.message ?? e));
    } finally {
      setStaffBusyId(null);
    }
  }

  function setStage(stage: AiStage, mode: AiMode | '') {
    if (!s) return;
    const next = { ...s.stage_modes };
    if (mode) next[stage] = mode;
    else delete next[stage];
    setS({ ...s, stage_modes: next });
  }

  function setStageProvider(stage: AiStage, prov: AiProvider | '') {
    if (!s) return;
    const next = { ...(s.stage_providers ?? {}) };
    if (prov) next[stage] = prov;
    else delete next[stage];
    setS({ ...s, stage_providers: next });
  }

  async function saveGeminiKey() {
    if (!gemKey.trim()) return;
    setKeyBusy(true);
    setKeyMsg('');
    try {
      const v = await aiOrchApi.setGeminiKey(token, gemKey.trim());
      setS(v);
      setGemKey('');
      setKeyMsg('Đã lưu Gemini API key (mã hoá trên máy chủ).');
    } catch (e) {
      setKeyMsg('Lỗi: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setKeyBusy(false);
    }
  }

  async function saveCustomKey() {
    if (!customKey.trim()) return;
    setKeyBusy(true);
    setKeyMsg('');
    try {
      const v = await aiOrchApi.setCustomKey(token, customKey.trim());
      setS(v);
      setCustomKey('');
      setKeyMsg('Đã lưu API key của "AI khác" (mã hoá trên máy chủ).');
    } catch (e) {
      setKeyMsg('Lỗi: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setKeyBusy(false);
    }
  }

  async function removeCustomKey() {
    if (!window.confirm('Xoá API key của "AI khác" đã lưu?')) return;
    setKeyBusy(true);
    setKeyMsg('');
    try {
      const v = await aiOrchApi.removeCustomKey(token);
      setS(v);
      setKeyMsg('Đã xoá API key của "AI khác".');
    } catch (e) {
      setKeyMsg('Lỗi: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setKeyBusy(false);
    }
  }

  async function removeGeminiKey() {
    if (!window.confirm('Xoá Gemini API key đã lưu?')) return;
    setKeyBusy(true);
    setKeyMsg('');
    try {
      const v = await aiOrchApi.removeGeminiKey(token);
      setS(v);
      setKeyMsg('Đã xoá Gemini API key.');
    } catch (e) {
      setKeyMsg('Lỗi: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setKeyBusy(false);
    }
  }

  async function testKey(provider: AiProvider) {
    setKeyBusy(true);
    const label = provider === 'gemini' ? 'Gemini' : provider === 'custom' ? 'AI khác' : 'ChatGPT';
    setKeyMsg('Đang kiểm tra key ' + label + '…');
    try {
      const r = await aiOrchApi.testKey(token, provider);
      const detail = r.message ? ' — ' + String(r.message) : '';
      setKeyMsg((r.ok ? 'OK' : 'LỖI') + ': ' + label + ' / ' + r.model + detail);
    } catch (e) {
      setKeyMsg('Lỗi: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setKeyBusy(false);
    }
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
        llm_provider: s.llm_provider ?? 'openai',
        stage_providers: s.stage_providers ?? {},
        openai_model: s.openai_model,
        gemini_model: s.gemini_model,
        gemini_fallback_openai: Boolean(s.gemini_fallback_openai),
        custom_base_url: s.custom_base_url ?? '',
        custom_model: s.custom_model ?? '',
        custom_fallback_openai: Boolean(s.custom_fallback_openai),
        provider_failover: s.provider_failover,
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
      breadcrumb={[{ label: 'CEO', href: '/crm/ceo' }, { label: 'AI Agent quản lý — Cài đặt' }]}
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
          <section style={{ border: '1px solid #e5e7eb', borderRadius: 8, padding: '0.75rem 1rem' }}>
            <h3 style={{ marginTop: 0 }}>AI dùng</h3>
            <p className="muted" style={{ fontSize: '0.85rem', marginTop: 0 }}>
              Chọn AI cho AI Agent quản lý. Các tính năng AI khác của CRM không bị ảnh hưởng.
            </p>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 10 }}>
              {AI_PROVIDER_OPTIONS.map((p) => (
                <label key={p.key} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type="radio"
                    name="provider"
                    checked={(s.llm_provider ?? 'openai') === p.key}
                    onChange={() => setS({ ...s, llm_provider: p.key })}
                  />
                  <b>{p.label}</b>
                </label>
              ))}
            </div>
            <div style={{ display: 'grid', gap: 8 }}>
              <label>
                Model ChatGPT:{' '}
                <select value="" onChange={(e) => e.target.value && setS({ ...s, openai_model: e.target.value })} style={{ marginRight: 6 }}>
                  <option value="">Chọn nhanh…</option>
                  {AI_MODEL_CHOICES.openai.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
                <input value={s.openai_model ?? ''} onChange={(e) => setS({ ...s, openai_model: e.target.value })} style={{ width: 200 }} />
                <span className="muted" style={{ fontSize: '0.8rem', marginLeft: 6 }}>
                  Key ChatGPT: {s.openai_key_present ? 'Đã có key (dùng key AI sẵn có của CRM)' : 'Chưa có key'}
                </span>{' '}
                <button type="button" className="btn btn-secondary" disabled={keyBusy || !token} onClick={() => void testKey('openai')}>
                  Kiểm tra key ChatGPT
                </button>
              </label>
              <label>
                Model Gemini:{' '}
                <select value="" onChange={(e) => e.target.value && setS({ ...s, gemini_model: e.target.value })} style={{ marginRight: 6 }}>
                  <option value="">Chọn nhanh…</option>
                  {AI_MODEL_CHOICES.gemini.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
                <input value={s.gemini_model ?? ''} onChange={(e) => setS({ ...s, gemini_model: e.target.value })} style={{ width: 200 }} />
              </label>
            </div>

            <h4 style={{ marginBottom: 4 }}>Gemini API key</h4>
            <p style={{ margin: '4px 0' }}>
              Trạng thái:{' '}
              <b>{s.gemini_key?.present ? 'Đã có key (' + (s.gemini_key.masked || '••••') + ')' : 'Chưa có key'}</b>
              {s.gemini_key?.source === 'env' ? <span className="muted"> — lấy từ biến môi trường GEMINI_API_KEY</span> : null}
              {s.gemini_key?.source === 'db' ? (
                <span className="muted"> — đã lưu {s.gemini_key.encrypted ? 'mã hoá ' : ''}trong CRM{s.gemini_key.updated_by ? ', bởi ' + s.gemini_key.updated_by : ''}</span>
              ) : null}
            </p>
            {!s.vault_available ? (
              <p className="banner banner-error" style={{ fontSize: '0.85rem' }}>
                Máy chủ chưa cấu hình PTT_TOKEN_VAULT_KEY nên không thể lưu key mã hoá.
              </p>
            ) : null}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                type="password"
                autoComplete="new-password"
                placeholder={s.gemini_key?.source === 'db' ? 'Nhập key mới để thay thế' : 'Dán Gemini API key'}
                value={gemKey}
                onChange={(e) => setGemKey(e.target.value)}
                style={{ width: 320 }}
              />
              <button type="button" className="btn btn-primary" disabled={keyBusy || !gemKey.trim() || !s.vault_available} onClick={() => void saveGeminiKey()}>
                {s.gemini_key?.source === 'db' ? 'Thay key' : 'Lưu key'}
              </button>
              {s.gemini_key?.source === 'db' ? (
                <button type="button" className="btn btn-secondary" disabled={keyBusy} onClick={() => void removeGeminiKey()}>
                  Xoá key
                </button>
              ) : null}
              <button type="button" className="btn btn-secondary" disabled={keyBusy || !token} onClick={() => void testKey('gemini')}>
                Kiểm tra key
              </button>
            </div>
            {keyMsg ? <p style={{ fontSize: '0.85rem' }}>{keyMsg}</p> : null}
            <p className="muted" style={{ fontSize: '0.8rem' }}>
              Key chỉ lưu phía máy chủ và không bao giờ được gửi lại trình duyệt. Lưu ý: gói miễn phí (free tier) của Gemini có thể dùng dữ liệu gửi lên để cải thiện sản phẩm Google.
            </p>

            <h4 style={{ marginBottom: 4, marginTop: 16, borderTop: '1px dashed #e5e7eb', paddingTop: 12 }}>AI khác (OpenAI-compatible)</h4>
            <p className="muted" style={{ fontSize: '0.8rem', marginTop: 0 }}>
              Dùng cho bất kỳ nhà cung cấp nào có API tương thích OpenAI (endpoint <code>/chat/completions</code>). Ví dụ Base URL:{' '}
              {CUSTOM_PROVIDER_PRESETS.map((p, i) => (
                <span key={p.name}>
                  {i ? '; ' : ''}
                  <a href="#" onClick={(e) => { e.preventDefault(); setS({ ...s, custom_base_url: p.base_url }); }} title={'Model ví dụ: ' + p.model_hint}>
                    {p.name}
                  </a>{' '}
                  <code>{p.base_url}</code>
                </span>
              ))}
              . Bấm tên để điền Base URL. Base URL / tên model được lưu khi bấm <b>Lưu cài đặt</b>; lưu key trước rồi mới kiểm tra.
            </p>
            <div style={{ display: 'grid', gap: 8 }}>
              <label>
                Base URL:{' '}
                <input
                  value={s.custom_base_url ?? ''}
                  placeholder="https://api.groq.com/openai/v1"
                  onChange={(e) => setS({ ...s, custom_base_url: e.target.value })}
                  style={{ width: 380 }}
                />
              </label>
              <label>
                Tên model:{' '}
                <input
                  value={s.custom_model ?? ''}
                  placeholder="vd: deepseek-chat"
                  onChange={(e) => setS({ ...s, custom_model: e.target.value })}
                  style={{ width: 260 }}
                />
              </label>
            </div>
            <p style={{ margin: '8px 0 4px' }}>
              API key:{' '}
              <b>{s.custom_key?.present ? 'Đã có key (' + (s.custom_key.masked || '••••') + ')' : 'Chưa có key'}</b>
              {s.custom_key?.present && s.custom_key.updated_by ? <span className="muted"> — lưu bởi {s.custom_key.updated_by}</span> : null}
            </p>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                type="password"
                autoComplete="new-password"
                placeholder={s.custom_key?.present ? 'Nhập key mới để thay thế' : 'Dán API key của nhà cung cấp'}
                value={customKey}
                onChange={(e) => setCustomKey(e.target.value)}
                style={{ width: 320 }}
              />
              <button type="button" className="btn btn-primary" disabled={keyBusy || !customKey.trim() || !s.vault_available} onClick={() => void saveCustomKey()}>
                {s.custom_key?.present ? 'Thay key' : 'Lưu key'}
              </button>
              {s.custom_key?.present ? (
                <button type="button" className="btn btn-secondary" disabled={keyBusy} onClick={() => void removeCustomKey()}>
                  Xoá key
                </button>
              ) : null}
              <button type="button" className="btn btn-secondary" disabled={keyBusy || !token} onClick={() => void testKey('custom')}>
                Kiểm tra key
              </button>
            </div>
            <p className="muted" style={{ fontSize: '0.8rem' }}>
              Key chỉ lưu phía máy chủ (mã hoá) và không bao giờ được gửi lại trình duyệt. Hãy xem chính sách dữ liệu của nhà cung cấp bạn chọn.
            </p>
          </section>


          <section>
            <h3>Thứ tự dự phòng</h3>
            <p className="muted" style={{ fontSize: '0.8rem', marginTop: 0 }}>
              AI chính là "AI dùng" của khâu. Nếu AI chính lỗi tạm thời (quá tải, timeout) hoặc lỗi key/hết tiền, hệ thống chuyển ngay sang AI dự phòng đang bật tiếp theo trong danh sách này. AI lỗi tạm thời sẽ được bỏ qua 5 phút; chỉ khi tất cả đều lỗi mới tự thử lại sau 1/3/10 phút.
            </p>
            {(s.provider_failover ?? DEFAULT_FAILOVER).map((f, i, arr) => (
              <div key={f.provider} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                <span style={{ width: 22 }}>{i + 1}.</span>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 220 }}>
                  <input
                    type="checkbox"
                    checked={f.enabled}
                    onChange={(e) => setS({ ...s, provider_failover: arr.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)) })}
                  />
                  <span>{PROVIDER_LABEL[f.provider] ?? f.provider}</span>
                </label>
                <button type="button" className="btn btn-sm" disabled={i === 0} onClick={() => { const n = [...arr]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; setS({ ...s, provider_failover: n }); }}>↑</button>
                <button type="button" className="btn btn-sm" disabled={i === arr.length - 1} onClick={() => { const n = [...arr]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; setS({ ...s, provider_failover: n }); }}>↓</button>
                {s.provider_health?.[f.provider]?.error_kind === 'key_or_billing' ? (
                  <span style={{ background: '#dc2626', color: '#fff', borderRadius: 6, padding: '2px 8px', fontSize: '0.75rem' }}>
                    lỗi key/hết tiền{s.provider_health[f.provider]?.error_at ? ' · ' + new Date(String(s.provider_health[f.provider]?.error_at)).toLocaleString('vi-VN') : ''}
                  </span>
                ) : null}
                {s.provider_health?.[f.provider]?.cooldown_until && new Date(String(s.provider_health[f.provider]?.cooldown_until)).getTime() > Date.now() ? (
                  <span style={{ background: '#f59e0b', color: '#fff', borderRadius: 6, padding: '2px 8px', fontSize: '0.75rem' }}>tạm nghỉ 5 phút</span>
                ) : null}
              </div>
            ))}
          </section>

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
            <h3>AI dùng cho từng khâu</h3>
            <table className="table" style={{ width: '100%' }}>
              <tbody>
                {AI_STAGE_OPTIONS.map((st) => (
                  <tr key={st.key}>
                    <td style={{ padding: '4px 8px' }}>{st.label}</td>
                    <td style={{ padding: '4px 8px' }}>
                      <select value={s.stage_providers?.[st.key] ?? ''} onChange={(e) => setStageProvider(st.key, e.target.value as AiProvider | '')}>
                        <option value="">Theo AI dùng chung</option>
                        {AI_PROVIDER_OPTIONS.map((p) => (
                          <option key={p.key} value={p.key}>{p.label}</option>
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

          {aiStaff.length > 0 ? (
            <section>
              <h3>Nhân sự AI theo vai trò ({aiStaff.filter((x) => x.ai_enabled).length}/{aiStaff.length} đang bật)</h3>
              <p className="muted" style={{ fontSize: '0.85rem', marginBottom: 8 }}>
                Bật/tắt từng nhân sự AI tham gia nhận việc Triển khai theo vai trò. Khi tắt, hệ thống sẽ không tự động giao việc mới cho nhân sự AI đó. Nhân sự AI không bao giờ duyệt — sản phẩm nộp lên CEO nghiệm thu.
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))', gap: 8 }}>
                {aiStaff.map((m) => (
                  <div
                    key={m.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '8px 10px',
                      border: '1px solid #e2e8f0',
                      borderRadius: 8,
                      background: m.ai_enabled ? '#f8fafc' : '#fff',
                      opacity: m.ai_enabled ? 1 : 0.72,
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: '0.88rem', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span>{m.name}</span>
                        <span style={{ fontSize: '0.7rem', padding: '1px 5px', borderRadius: 4, background: '#e0f2fe', color: '#0369a1' }}>AI</span>
                      </div>
                      <div className="muted" style={{ fontSize: '0.76rem' }}>
                        Vai trò: <strong>{m.quote_role_id || '—'}</strong> · {m.agent_persona || 'default'}
                      </div>
                    </div>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', whiteSpace: 'nowrap', fontSize: '0.82rem' }}>
                      <input
                        type="checkbox"
                        checked={m.ai_enabled}
                        disabled={staffBusyId === m.id}
                        onChange={() => void onToggleAiStaff(m)}
                      />
                      {m.ai_enabled ? 'Bật' : 'Tắt'}
                    </label>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary" disabled={busy || !token} onClick={() => void save()}>
              Lưu cài đặt
            </button>
            <Link href="/crm/ceo" className="btn btn-secondary">
              Về trang CEO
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
