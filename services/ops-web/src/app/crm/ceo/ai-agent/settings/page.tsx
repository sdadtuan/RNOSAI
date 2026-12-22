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
import styles from './settings.module.css';

const DEFAULT_FAILOVER: Array<{ provider: AiProvider; enabled: boolean }> = [
  { provider: 'gemini', enabled: true },
  { provider: 'custom', enabled: true },
  { provider: 'openai', enabled: true },
];
const PROVIDER_LABEL: Record<string, string> = Object.fromEntries(AI_PROVIDER_OPTIONS.map((o) => [o.key, o.label]));

const PROVIDER_DESC: Record<AiProvider, string> = {
  openai: 'Dùng key AI sẵn có của CRM',
  gemini: 'Google Gemini API',
  custom: 'Groq, DeepSeek, Mistral, xAI…',
};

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
  // Which provider's configuration panel is shown (view only — does not change the active provider).
  const [viewProvider, setViewProvider] = useState<AiProvider | null>(null);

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

  const activeProvider: AiProvider = s?.llm_provider ?? 'openai';
  const shownProvider: AiProvider = viewProvider ?? activeProvider;
  const keyPresent: Record<AiProvider, boolean> = {
    openai: Boolean(s?.openai_key_present),
    gemini: Boolean(s?.gemini_key?.present),
    custom: Boolean(s?.custom_key?.present),
  };
  const keyMasked: Record<AiProvider, string> = {
    openai: '',
    gemini: s?.gemini_key?.masked || '',
    custom: s?.custom_key?.masked || '',
  };

  function chooseProvider(p: AiProvider) {
    if (!s) return;
    setS({ ...s, llm_provider: p });
    setViewProvider(p);
  }

  const keyMsgEl = keyMsg ? (
    <p className={styles.msg + (keyMsg.startsWith('Lỗi') || keyMsg.startsWith('LỖI') ? ' ' + styles.msgErr : '')} role="status">
      {keyMsg}
    </p>
  ) : null;

  const vaultWarning =
    s && !s.vault_available ? (
      <p className="banner banner-error" style={{ fontSize: '0.85rem' }}>
        Máy chủ chưa cấu hình PTT_TOKEN_VAULT_KEY nên không thể lưu key mã hoá.
      </p>
    ) : null;

  return (
    <StaffPageShell
      user={user}
      onLogout={logout}
      breadcrumb={[{ label: 'CEO', href: '/crm/ceo' }, { label: 'AI Agent quản lý — Cài đặt' }]}
      width="default"
    >
      <div className={styles.page}>
        <div className={styles.header}>
          <div>
            <h1>Cài đặt AI Agent quản lý</h1>
            <p className="muted">
              Chế độ hiệu lực của mỗi khâu = <b>ghi đè của deal</b> → <b>công tắc khâu</b> → <b>công tắc tổng</b>. Chỉ CEO / Admin được lưu.
            </p>
          </div>
          {s ? (
            <div className={styles.headerMeta}>
              AI đang dùng: <strong>{PROVIDER_LABEL[activeProvider] ?? activeProvider}</strong>
            </div>
          ) : null}
        </div>
        {err ? <div className="banner banner-error">{err}</div> : null}
        {msg ? <div className="banner banner-info">{msg}</div> : null}
        {!s ? (
          <p className="muted">Đang tải…</p>
        ) : (
          <>
            {/* ---------------- AI dùng ---------------- */}
            <section className={styles.card}>
              <div className={styles.cardHead}>
                <div>
                  <h3 className={styles.cardTitle}>AI dùng</h3>
                  <p className={styles.cardDesc}>
                    Chọn AI cho AI Agent quản lý bằng ô tròn trên thẻ. Bấm vào phần còn lại của thẻ để xem / sửa cấu hình của nhà cung cấp đó mà không đổi AI đang dùng. Các tính năng AI khác của CRM không bị ảnh hưởng.
                  </p>
                </div>
              </div>

              <div className={styles.providerGrid} role="radiogroup" aria-label="AI dùng">
                {AI_PROVIDER_OPTIONS.map((p) => {
                  const isActive = activeProvider === p.key;
                  const isViewing = shownProvider === p.key;
                  const present = keyPresent[p.key];
                  return (
                    <div
                      key={p.key}
                      className={
                        styles.providerCard +
                        (isViewing ? ' ' + styles.providerCardViewing : '') +
                        (isActive ? ' ' + styles.providerCardActive : '')
                      }
                      onClick={() => setViewProvider(p.key)}
                    >
                      <div className={styles.providerTop}>
                        <input
                          type="radio"
                          name="provider"
                          className={styles.providerRadio}
                          checked={isActive}
                          onChange={() => chooseProvider(p.key)}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={'Dùng ' + p.label}
                        />
                        <span className={styles.providerName}>{p.label}</span>
                      </div>
                      <div className={styles.providerMeta}>
                        {isActive ? <span className={styles.pill + ' ' + styles.pillActive}>Đang dùng</span> : null}
                        <span className={styles.pill + ' ' + (present ? styles.pillOk : styles.pillMissing)}>
                          {present ? 'Đã có key' + (keyMasked[p.key] ? ' · ' + keyMasked[p.key] : '') : 'Chưa có key'}
                        </span>
                        {isViewing && !isActive ? <span className={styles.pill + ' ' + styles.pillViewing}>Đang xem</span> : null}
                      </div>
                      <div className={styles.providerMeta}>
                        <span className={styles.hint}>{PROVIDER_DESC[p.key]}</span>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className={styles.panel}>
                <div className={styles.panelHead}>
                  <h4 className={styles.panelTitle}>
                    Cấu hình: {PROVIDER_LABEL[shownProvider] ?? shownProvider}
                    {shownProvider === activeProvider ? (
                      <span className={styles.pill + ' ' + styles.pillActive}>Đang dùng</span>
                    ) : (
                      <span className={styles.pill + ' ' + styles.pillViewing}>Chưa phải AI đang dùng</span>
                    )}
                  </h4>
                  {shownProvider !== activeProvider ? (
                    <button type="button" className={styles.btnOutline + ' ' + styles.btnSm} onClick={() => chooseProvider(shownProvider)}>
                      Đặt làm AI dùng
                    </button>
                  ) : (
                    <p className={styles.panelNote}>Nhà cung cấp đang dùng: {PROVIDER_LABEL[activeProvider] ?? activeProvider}</p>
                  )}
                </div>

                {shownProvider === 'openai' ? (
                  <>
                    <div className={styles.fields}>
                      <div className={styles.field}>
                        <label className={styles.label} htmlFor="ai-openai-model">Model ChatGPT</label>
                        <div className={styles.modelRow}>
                          <select
                            className={styles.control}
                            aria-label="Chọn nhanh model ChatGPT"
                            value=""
                            onChange={(e) => e.target.value && setS({ ...s, openai_model: e.target.value })}
                          >
                            <option value="">Chọn nhanh…</option>
                            {AI_MODEL_CHOICES.openai.map((m) => (
                              <option key={m} value={m}>{m}</option>
                            ))}
                          </select>
                          <input
                            id="ai-openai-model"
                            className={styles.control}
                            value={s.openai_model ?? ''}
                            onChange={(e) => setS({ ...s, openai_model: e.target.value })}
                          />
                        </div>
                      </div>
                      <div className={styles.field}>
                        <span className={styles.label}>Key ChatGPT</span>
                        <div className={styles.statusLine} style={{ minHeight: '2.5rem' }}>
                          <span className={styles.pill + ' ' + (s.openai_key_present ? styles.pillOk : styles.pillMissing)}>
                            {s.openai_key_present ? 'Đã có key' : 'Chưa có key'}
                          </span>
                          {s.openai_key_present ? <span>Dùng key AI sẵn có của CRM</span> : null}
                          <button
                            type="button"
                            className={styles.btnOutline + ' ' + styles.btnSm}
                            disabled={keyBusy || !token}
                            onClick={() => void testKey('openai')}
                            style={{ marginLeft: 'auto' }}
                          >
                            Kiểm tra key ChatGPT
                          </button>
                        </div>
                      </div>
                    </div>
                    {keyMsgEl}
                  </>
                ) : null}

                {shownProvider === 'gemini' ? (
                  <>
                    <div className={styles.fields}>
                      <div className={styles.field}>
                        <label className={styles.label} htmlFor="ai-gemini-model">Model Gemini</label>
                        <div className={styles.modelRow}>
                          <select
                            className={styles.control}
                            aria-label="Chọn nhanh model Gemini"
                            value=""
                            onChange={(e) => e.target.value && setS({ ...s, gemini_model: e.target.value })}
                          >
                            <option value="">Chọn nhanh…</option>
                            {AI_MODEL_CHOICES.gemini.map((m) => (
                              <option key={m} value={m}>{m}</option>
                            ))}
                          </select>
                          <input
                            id="ai-gemini-model"
                            className={styles.control}
                            value={s.gemini_model ?? ''}
                            onChange={(e) => setS({ ...s, gemini_model: e.target.value })}
                          />
                        </div>
                      </div>
                      <div className={styles.field}>
                        <span className={styles.label}>Trạng thái Gemini API key</span>
                        <div className={styles.statusLine} style={{ minHeight: '2.5rem' }}>
                          <span className={styles.pill + ' ' + (s.gemini_key?.present ? styles.pillOk : styles.pillMissing)}>
                            {s.gemini_key?.present ? 'Đã có key (' + (s.gemini_key.masked || '••••') + ')' : 'Chưa có key'}
                          </span>
                          {s.gemini_key?.source === 'env' ? <span>lấy từ biến môi trường GEMINI_API_KEY</span> : null}
                          {s.gemini_key?.source === 'db' ? (
                            <span>
                              đã lưu {s.gemini_key.encrypted ? 'mã hoá ' : ''}trong CRM{s.gemini_key.updated_by ? ', bởi ' + s.gemini_key.updated_by : ''}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <hr className={styles.divider} />
                    <p className={styles.subTitle}>Gemini API key</p>
                    {vaultWarning}
                    <div className={styles.keyRow}>
                      <input
                        type="password"
                        autoComplete="new-password"
                        aria-label="Gemini API key"
                        className={styles.control}
                        placeholder={s.gemini_key?.source === 'db' ? 'Nhập key mới để thay thế' : 'Dán Gemini API key'}
                        value={gemKey}
                        onChange={(e) => setGemKey(e.target.value)}
                      />
                      <button
                        type="button"
                        className={styles.btnPrimary}
                        disabled={keyBusy || !gemKey.trim() || !s.vault_available}
                        onClick={() => void saveGeminiKey()}
                      >
                        {s.gemini_key?.source === 'db' ? 'Thay key' : 'Lưu key'}
                      </button>
                      <button type="button" className={styles.btnOutline} disabled={keyBusy || !token} onClick={() => void testKey('gemini')}>
                        Kiểm tra key
                      </button>
                      {s.gemini_key?.source === 'db' ? (
                        <button type="button" className={styles.btnDanger} disabled={keyBusy} onClick={() => void removeGeminiKey()}>
                          Xoá key
                        </button>
                      ) : null}
                    </div>
                    {keyMsgEl}
                    <p className={styles.note}>
                      Key chỉ lưu phía máy chủ và không bao giờ được gửi lại trình duyệt. Lưu ý: gói miễn phí (free tier) của Gemini có thể dùng dữ liệu gửi lên để cải thiện sản phẩm Google.
                    </p>
                  </>
                ) : null}

                {shownProvider === 'custom' ? (
                  <>
                    <p className={styles.hint} style={{ marginBottom: '0.5rem' }}>
                      Dùng cho bất kỳ nhà cung cấp nào có API tương thích OpenAI (endpoint <code>/chat/completions</code>). Bấm một nhà cung cấp mẫu để điền Base URL:
                    </p>
                    <div className={styles.chips}>
                      {CUSTOM_PROVIDER_PRESETS.map((p) => {
                        const on = (s.custom_base_url ?? '').replace(/\/+$/, '') === p.base_url.replace(/\/+$/, '');
                        return (
                          <button
                            key={p.name}
                            type="button"
                            className={styles.chip + (on ? ' ' + styles.chipOn : '')}
                            title={p.base_url + ' · Model ví dụ: ' + p.model_hint}
                            onClick={() => setS({ ...s, custom_base_url: p.base_url })}
                          >
                            {p.name}
                          </button>
                        );
                      })}
                    </div>
                    <div className={styles.fields}>
                      <div className={styles.field}>
                        <label className={styles.label} htmlFor="ai-custom-base">Base URL</label>
                        <input
                          id="ai-custom-base"
                          className={styles.control}
                          value={s.custom_base_url ?? ''}
                          placeholder="https://api.groq.com/openai/v1"
                          onChange={(e) => setS({ ...s, custom_base_url: e.target.value })}
                        />
                      </div>
                      <div className={styles.field}>
                        <label className={styles.label} htmlFor="ai-custom-model">Tên model</label>
                        <input
                          id="ai-custom-model"
                          className={styles.control}
                          value={s.custom_model ?? ''}
                          placeholder="vd: deepseek-chat"
                          onChange={(e) => setS({ ...s, custom_model: e.target.value })}
                        />
                      </div>
                    </div>
                    <p className={styles.hint} style={{ marginTop: '0.5rem' }}>
                      Base URL / tên model được lưu khi bấm <b>Lưu cài đặt</b>; lưu key trước rồi mới kiểm tra.
                    </p>
                    <hr className={styles.divider} />
                    <div className={styles.statusLine} style={{ marginBottom: '0.2rem' }}>
                      <span className={styles.subTitle} style={{ margin: 0 }}>API key</span>
                      <span className={styles.pill + ' ' + (s.custom_key?.present ? styles.pillOk : styles.pillMissing)}>
                        {s.custom_key?.present ? 'Đã có key (' + (s.custom_key.masked || '••••') + ')' : 'Chưa có key'}
                      </span>
                      {s.custom_key?.present && s.custom_key.updated_by ? <span>lưu bởi {s.custom_key.updated_by}</span> : null}
                    </div>
                    {vaultWarning}
                    <div className={styles.keyRow}>
                      <input
                        type="password"
                        autoComplete="new-password"
                        aria-label='API key của "AI khác"'
                        className={styles.control}
                        placeholder={s.custom_key?.present ? 'Nhập key mới để thay thế' : 'Dán API key của nhà cung cấp'}
                        value={customKey}
                        onChange={(e) => setCustomKey(e.target.value)}
                      />
                      <button
                        type="button"
                        className={styles.btnPrimary}
                        disabled={keyBusy || !customKey.trim() || !s.vault_available}
                        onClick={() => void saveCustomKey()}
                      >
                        {s.custom_key?.present ? 'Thay key' : 'Lưu key'}
                      </button>
                      <button type="button" className={styles.btnOutline} disabled={keyBusy || !token} onClick={() => void testKey('custom')}>
                        Kiểm tra key
                      </button>
                      {s.custom_key?.present ? (
                        <button type="button" className={styles.btnDanger} disabled={keyBusy} onClick={() => void removeCustomKey()}>
                          Xoá key
                        </button>
                      ) : null}
                    </div>
                    {keyMsgEl}
                    <p className={styles.note}>
                      Key chỉ lưu phía máy chủ (mã hoá) và không bao giờ được gửi lại trình duyệt. Hãy xem chính sách dữ liệu của nhà cung cấp bạn chọn.
                    </p>
                  </>
                ) : null}
              </div>
            </section>

            {/* ---------------- Dự phòng + Công tắc tổng ---------------- */}
            <div className={styles.twoCol}>
              <section className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>Thứ tự dự phòng</h3>
                    <p className={styles.cardDesc}>
                      AI chính là "AI dùng" của khâu. Nếu AI chính lỗi tạm thời (quá tải, timeout) hoặc lỗi key/hết tiền, hệ thống chuyển ngay sang AI dự phòng đang bật tiếp theo trong danh sách này. AI lỗi tạm thời sẽ được bỏ qua 5 phút; chỉ khi tất cả đều lỗi mới tự thử lại sau 1/3/10 phút.
                    </p>
                  </div>
                </div>
                <div className={styles.failoverList}>
                  {(s.provider_failover ?? DEFAULT_FAILOVER).map((f, i, arr) => (
                    <div key={f.provider} className={styles.failoverRow + (f.enabled ? '' : ' ' + styles.failoverRowOff)}>
                      <span className={styles.orderNo}>{i + 1}</span>
                      <label className={styles.failoverLabel}>
                        <input
                          type="checkbox"
                          checked={f.enabled}
                          onChange={(e) => setS({ ...s, provider_failover: arr.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)) })}
                        />
                        <span>{PROVIDER_LABEL[f.provider] ?? f.provider}</span>
                      </label>
                      {s.provider_health?.[f.provider]?.error_kind === 'key_or_billing' ? (
                        <span className={styles.badgeRed}>
                          lỗi key/hết tiền{s.provider_health[f.provider]?.error_at ? ' · ' + new Date(String(s.provider_health[f.provider]?.error_at)).toLocaleString('vi-VN') : ''}
                        </span>
                      ) : null}
                      {s.provider_health?.[f.provider]?.cooldown_until && new Date(String(s.provider_health[f.provider]?.cooldown_until)).getTime() > Date.now() ? (
                        <span className={styles.badgeAmber}>tạm nghỉ 5 phút</span>
                      ) : null}
                      <span className={styles.orderBtns}>
                        <button
                          type="button"
                          className={styles.btnIcon}
                          aria-label="Đưa lên"
                          title="Đưa lên"
                          disabled={i === 0}
                          onClick={() => { const n = [...arr]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; setS({ ...s, provider_failover: n }); }}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className={styles.btnIcon}
                          aria-label="Đưa xuống"
                          title="Đưa xuống"
                          disabled={i === arr.length - 1}
                          onClick={() => { const n = [...arr]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; setS({ ...s, provider_failover: n }); }}
                        >
                          ↓
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              <section className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>Công tắc tổng</h3>
                    <p className={styles.cardDesc}>Áp dụng cho mọi khâu chưa có công tắc riêng.</p>
                  </div>
                </div>
                <div className={styles.modeList}>
                  {AI_MODE_OPTIONS.map((m) => (
                    <label key={m.key} className={styles.modeOption + (s.global_mode === m.key ? ' ' + styles.modeOptionOn : '')}>
                      <input type="radio" name="global" checked={s.global_mode === m.key} onChange={() => setS({ ...s, global_mode: m.key })} />
                      <span className={styles.modeText}>
                        <b>{m.label}</b>
                        <span>{m.hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </section>
            </div>

            {/* ---------------- Khâu ---------------- */}
            <div className={styles.twoCol}>
              <section className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>Công tắc từng khâu</h3>
                    <p className={styles.cardDesc}>Ghi đè chế độ cho từng khâu, hoặc để theo công tắc tổng.</p>
                  </div>
                </div>
                <div className={styles.tableWrap}>
                  <table className={styles.stageTable}>
                    <thead>
                      <tr>
                        <th>Khâu</th>
                        <th>Chế độ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {AI_STAGE_OPTIONS.map((st) => (
                        <tr key={st.key}>
                          <td>{st.label}</td>
                          <td>
                            <select
                              className={styles.control}
                              aria-label={'Chế độ khâu ' + st.label}
                              value={s.stage_modes[st.key] ?? ''}
                              onChange={(e) => setStage(st.key, e.target.value as AiMode | '')}
                            >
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
                </div>
              </section>

              <section className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>AI dùng cho từng khâu</h3>
                    <p className={styles.cardDesc}>Chọn nhà cung cấp riêng cho từng khâu, hoặc để theo AI dùng chung.</p>
                  </div>
                </div>
                <div className={styles.tableWrap}>
                  <table className={styles.stageTable}>
                    <thead>
                      <tr>
                        <th>Khâu</th>
                        <th>Nhà cung cấp</th>
                      </tr>
                    </thead>
                    <tbody>
                      {AI_STAGE_OPTIONS.map((st) => (
                        <tr key={st.key}>
                          <td>{st.label}</td>
                          <td>
                            <select
                              className={styles.control}
                              aria-label={'AI dùng cho khâu ' + st.label}
                              value={s.stage_providers?.[st.key] ?? ''}
                              onChange={(e) => setStageProvider(st.key, e.target.value as AiProvider | '')}
                            >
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
                </div>
              </section>
            </div>

            {/* ---------------- Quy tắc + Kích hoạt ---------------- */}
            <div className={styles.twoCol}>
              <section className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>Quy tắc chuyển cho người</h3>
                  </div>
                </div>
                <div className={styles.field}>
                  <label className={styles.label} htmlFor="ai-threshold">Ngưỡng giá trị deal (VNĐ) — vượt ngưỡng thì chuyển người xử lý (0 = tắt)</label>
                  <input
                    id="ai-threshold"
                    className={styles.control}
                    type="number"
                    min={0}
                    step={1000000}
                    value={s.value_threshold_vnd}
                    onChange={(e) => setS({ ...s, value_threshold_vnd: Number(e.target.value) })}
                    style={{ maxWidth: 260 }}
                  />
                </div>
                <p className={styles.note}>
                  Luôn chuyển người khi: AI lỗi / thiếu dữ liệu; báo giá có hạng mục ngoài bảng giá hoặc giá 0; HĐ cần điều khoản ngoài mẫu chuẩn; AI tự kiểm tra phát hiện lỗi nghiêm trọng.
                </p>
              </section>

              <section className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>Kích hoạt &amp; duyệt cuối</h3>
                  </div>
                </div>
                <div className={styles.fields} style={{ gridTemplateColumns: '1fr' }}>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="ai-trigger">Trạng thái lead kích hoạt AI (cách nhau dấu phẩy)</label>
                    <input
                      id="ai-trigger"
                      className={styles.control}
                      value={s.trigger_statuses.join(', ')}
                      onChange={(e) => setS({ ...s, trigger_statuses: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })}
                    />
                  </div>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="ai-reviewers">Mã chức danh được duyệt cuối (CEO / Leader)</label>
                    <input
                      id="ai-reviewers"
                      className={styles.control}
                      value={s.final_reviewer_positions.join(', ')}
                      onChange={(e) => setS({ ...s, final_reviewer_positions: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })}
                    />
                  </div>
                </div>
              </section>
            </div>

            {/* ---------------- Nhân sự AI ---------------- */}
            {aiStaff.length > 0 ? (
              <section className={styles.card}>
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>
                      Nhân sự AI theo vai trò ({aiStaff.filter((x) => x.ai_enabled).length}/{aiStaff.length} đang bật)
                    </h3>
                    <p className={styles.cardDesc}>
                      Bật/tắt từng nhân sự AI tham gia nhận việc Triển khai theo vai trò. Khi tắt, hệ thống sẽ không tự động giao việc mới cho nhân sự AI đó. Nhân sự AI không bao giờ duyệt — sản phẩm nộp lên CEO nghiệm thu.
                    </p>
                  </div>
                </div>
                <div className={styles.staffGrid}>
                  {aiStaff.map((m) => (
                    <div key={m.id} className={styles.staffCard + (m.ai_enabled ? '' : ' ' + styles.staffCardOff)}>
                      <div style={{ minWidth: 0 }}>
                        <div className={styles.staffName}>
                          <span>{m.name}</span>
                          <span className={styles.staffTag}>AI</span>
                        </div>
                        <div className={styles.staffMeta}>
                          Vai trò: <strong>{m.quote_role_id || '—'}</strong> · {m.agent_persona || 'default'}
                        </div>
                      </div>
                      <label className={styles.switch + (m.ai_enabled ? ' ' + styles.switchOn : '')}>
                        <input
                          type="checkbox"
                          checked={m.ai_enabled}
                          disabled={staffBusyId === m.id}
                          onChange={() => void onToggleAiStaff(m)}
                        />
                        <span className={styles.switchTrack} aria-hidden="true" />
                        {m.ai_enabled ? 'Bật' : 'Tắt'}
                      </label>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* ---------------- Lưu ---------------- */}
            <div className={styles.saveBar}>
              <button type="button" className={styles.btnPrimary} disabled={busy || !token} onClick={() => void save()}>
                {busy ? 'Đang lưu…' : 'Lưu cài đặt'}
              </button>
              <Link href="/crm/ceo" className={styles.btnOutline}>
                Về trang CEO
              </Link>
              {s.updated_by ? (
                <span className={styles.saveInfo}>
                  Cập nhật lần cuối bởi {s.updated_by} {s.updated_at ? 'lúc ' + new Date(s.updated_at).toLocaleString('vi-VN') : ''}
                </span>
              ) : null}
            </div>
          </>
        )}
      </div>
    </StaffPageShell>
  );
}
