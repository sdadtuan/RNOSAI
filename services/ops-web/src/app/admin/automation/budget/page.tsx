'use client';

import { useEffect, useMemo, useState } from 'react';
import { AdminPageShell } from '@/components/admin';
import { fetchCustomers } from '@/lib/api';
import { fetchAutomationBudget, saveAutomationBudget } from '@/lib/automation-api';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { hasCap, type StoredStaffUser } from '@/lib/auth';
import { isAutomationApprover } from '@/lib/automation-approver';
import styles from './budget.module.css';

const PROVIDERS = [
  { id: 'all', label: 'Tất cả provider', free: false },
  { id: 'openai', label: 'OpenAI', free: false },
  { id: 'gemini', label: 'Gemini', free: false },
  { id: 'perplexity', label: 'Perplexity', free: false },
  { id: 'dataforseo', label: 'DataForSEO', free: false },
  { id: 'other', label: 'Khác', free: false },
  { id: 'pagespeed', label: 'PageSpeed', free: true },
  { id: 'gsc', label: 'Google Search Console', free: true },
] as const;

type ProviderId = (typeof PROVIDERS)[number]['id'];
type Money = { daily: string; monthly: string };
type CustomerCaps = { scopeId: string; label: string; caps: Record<ProviderId, Money> };

function blankMoney(): Record<ProviderId, Money> {
  return Object.fromEntries(PROVIDERS.map((provider) => [provider.id, { daily: '', monthly: '' }])) as Record<ProviderId, Money>;
}

function moneyText(value: unknown): string {
  if (value == null || value === '') return '';
  return String(value);
}

function formatUsd(value: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
}

function explainLoadError(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'Không tải được trần chi phí';
  if (/internal server error|http 500/i.test(raw)) {
    return 'Không đọc được trần chi phí. Máy chủ trả lỗi nội bộ khi tính số đã chi, nên trang không thể hiện số liệu. Trần chưa bị đổi.';
  }
  if (/budget_view_denied|không có quyền|403/i.test(raw)) {
    return 'Tài khoản không được xem trần chi phí.';
  }
  return raw;
}

export default function AutomationBudgetPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => (
    hasCap(staff, 'automation_workflows', 'view') || isAutomationApprover(staff)
  ));
  const [globalCaps, setGlobalCaps] = useState<Record<ProviderId, Money>>(blankMoney);
  const [customers, setCustomers] = useState<CustomerCaps[]>([]);
  const [customerChoices, setCustomerChoices] = useState<Array<{ id: string; name: string }>>([]);
  const [customerQuery, setCustomerQuery] = useState('');
  const [customerPick, setCustomerPick] = useState('');
  const [hosts, setHosts] = useState('');
  const [ttl, setTtl] = useState('48');
  const [spend, setSpend] = useState<{ dailyUsd: number; monthlyUsd: number } | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedKeys, setSavedKeys] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void fetchAutomationBudget(token)
      .then((out) => {
        if (cancelled) return;
        const next = blankMoney();
        const byCustomer = new Map<string, CustomerCaps>();
        for (const row of out.data.caps) {
          const scope = String(row.scope ?? '');
          const provider = String(row.provider ?? '') as ProviderId;
          if (!PROVIDERS.some((item) => item.id === provider)) continue;
          const money = { daily: moneyText(row.daily_cap_usd), monthly: moneyText(row.monthly_cap_usd) };
          if (scope === 'global') next[provider] = money;
          if (scope === 'customer') {
            const scopeId = String(row.scope_id ?? '').trim();
            if (!scopeId) continue;
            const block = byCustomer.get(scopeId) ?? { scopeId, label: `Khách #${scopeId}`, caps: blankMoney() };
            block.caps[provider] = money;
            byCustomer.set(scopeId, block);
          }
        }
        setGlobalCaps(next);
        setCustomers([...byCustomer.values()]);
        setHosts(out.data.hosts.join('\n'));
        setTtl(String(out.data.approval_ttl_hours || 48));
        setSpend(out.data.spend);
        const keys = new Set<string>();
        for (const row of out.data.caps) {
          keys.add(`${String(row.scope)}:${String(row.scope_id ?? '')}:${String(row.provider)}`);
        }
        setSavedKeys(keys);
        setCanEdit(out.data.can_edit);
        setLoaded(true);
        setLoadError('');
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(explainLoadError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  useEffect(() => {
    if (!token || !canEdit) return;
    const query = customerQuery.trim();
    if (query.length < 2) {
      setCustomerChoices([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void fetchCustomers(token, { q: query, limit: 20 })
        .then((rows) => {
          if (!cancelled) setCustomerChoices(rows.map((row) => ({ id: String(row.id), name: row.name })));
        })
        .catch(() => {
          if (!cancelled) setCustomerChoices([]);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [token, canEdit, customerQuery]);

  const choiceName = useMemo(() => new Map(customerChoices.map((row) => [row.id, row.name])), [customerChoices]);

  useEffect(() => {
    if (!choiceName.size) return;
    setCustomers((current) => current.map((block) => ({ ...block, label: choiceName.get(block.scopeId) || block.label })));
  }, [choiceName]);

  const setGlobal = (provider: ProviderId, key: keyof Money, value: string) => {
    setGlobalCaps((current) => ({ ...current, [provider]: { ...current[provider], [key]: value } }));
  };

  const setCustomer = (scopeId: string, provider: ProviderId, key: keyof Money, value: string) => {
    setCustomers((current) => current.map((block) => (
      block.scopeId === scopeId
        ? { ...block, caps: { ...block.caps, [provider]: { ...block.caps[provider], [key]: value } } }
        : block
    )));
  };

  const addCustomer = () => {
    const scopeId = customerPick.trim();
    if (!scopeId || customers.some((block) => block.scopeId === scopeId)) return;
    setCustomers((current) => [...current, { scopeId, label: choiceName.get(scopeId) || `Khách #${scopeId}`, caps: blankMoney() }]);
    setCustomerPick('');
  };

  const save = async () => {
    if (!token || !canEdit) return;
    const ttlHours = Number(ttl);
    if (!Number.isInteger(ttlHours) || ttlHours <= 0) {
      setMessage('Số giờ hết hạn duyệt phải là số nguyên dương. Mặc định hiển thị 48 khi chưa lưu.');
      return;
    }
    const caps: Array<Record<string, unknown>> = [];
    const push = (scope: 'global' | 'customer', scopeId: string | null, provider: ProviderId, money: Money, free: boolean) => {
      const daily = money.daily.trim();
      const monthly = money.monthly.trim();
      const key = `${scope}:${scopeId ?? ''}:${provider}`;
      if (free && !daily && !monthly) {
        if (savedKeys.has(key)) {
          caps.push({ scope, scope_id: scopeId, provider, daily_cap_usd: null, monthly_cap_usd: null, active: false });
        }
        return;
      }
      if ((daily && !Number.isFinite(Number(daily))) || (monthly && !Number.isFinite(Number(monthly)))) {
        throw new Error(`Số tiền của ${provider} không hợp lệ.`);
      }
      caps.push({
        scope,
        scope_id: scopeId,
        provider,
        daily_cap_usd: daily ? Number(daily) : null,
        monthly_cap_usd: monthly ? Number(monthly) : null,
        active: true,
      });
    };
    try {
      for (const provider of PROVIDERS) push('global', null, provider.id, globalCaps[provider.id], provider.free);
      for (const block of customers) {
        for (const provider of PROVIDERS) push('customer', block.scopeId, provider.id, block.caps[provider.id], provider.free);
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Không lưu được');
      return;
    }
    setSaving(true);
    try {
      const saved = await saveAutomationBudget(token, {
        caps,
        hosts: hosts.split(/\n/).map((host) => host.trim()).filter(Boolean),
        approval_ttl_hours: ttlHours,
      });
      setSpend(saved.data.spend);
      setMessage('Đã lưu. Mọi lần sửa nằm trong admin audit. Ô trống của provider trả phí vẫn là chặn.');
    } catch (err) {
      setMessage(explainLoadError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <AdminPageShell user={user as StoredStaffUser | null} onLogout={logout} section="ai-automation" title="Trần chi phí automation" subtitle="CEO và MKL sửa. Super-admin chỉ xem. Không có trần mặc định.">
      <div className={styles.page}>
        {loading ? <p className="muted">Đang kiểm tra quyền…</p> : null}
        {error ? <div className={styles.alert} role="alert"><strong>Không mở được trang</strong>{error}</div> : null}
        {loadError ? (
          <div className={styles.alert} role="alert">
            <strong>Không tải được trần chi phí</strong>
            {loadError}
          </div>
        ) : null}
        {loaded && !canEdit ? <div className={styles.readonly}>Tài khoản này chỉ xem. Sửa trần, hạn duyệt và webhook allowlist cần chức vụ CEO hoặc Marketing Leader.</div> : null}
        {message ? <div className={loaded && message.startsWith('Đã lưu') ? styles.readonly : styles.alert}>{message}</div> : null}

        <div className={styles.stats}>
          <div className={styles.stat}><span>Đã chi hôm nay (USD)</span><b>{spend ? formatUsd(spend.dailyUsd) : '—'}</b></div>
          <div className={styles.stat}><span>Đã chi tháng này (USD)</span><b>{spend ? formatUsd(spend.monthlyUsd) : '—'}</b></div>
          <div className={styles.stat}><span>Hết hạn duyệt</span><b>{loaded ? `${ttl} giờ` : '—'}</b></div>
        </div>

        <section className={styles.card}>
          <h2>Trần toàn hệ thống</h2>
          <p className={styles.hint}>Provider trả phí để trống nghĩa là chưa cấu hình và lần gọi bị chặn. PageSpeed và GSC miễn phí, không bắt buộc trần. Không điền sẵn số tiền.</p>
          {loaded ? (
            <CapTable caps={globalCaps} canEdit={canEdit} onChange={setGlobal} />
          ) : (
            <p className={styles.empty}>{loadError ? 'Chưa có số liệu để hiển thị.' : 'Đang tải trần…'}</p>
          )}
        </section>

        <section className={styles.card}>
          <h2>Trần theo khách hàng</h2>
          <p className={styles.hint}>Mỗi khách một bảng. Khách chưa có dòng trần sẽ bị chặn ở tầng khách khi workflow gắn customer_id.</p>
          {customers.length === 0 ? <p className={styles.empty}>Chưa có trần theo khách. Thêm khách khi cần — không tạo trần 0.</p> : null}
          {customers.map((block) => (
            <div key={block.scopeId}>
              <div className={styles.customerHead}>
                <h3>{block.label}</h3>
                <span className="badge">#{block.scopeId}</span>
              </div>
              <CapTable caps={block.caps} canEdit={canEdit} onChange={(provider, key, value) => setCustomer(block.scopeId, provider, key, value)} />
            </div>
          ))}
          {canEdit ? (
            <div className={styles.addRow}>
              <input className={styles.input} value={customerQuery} onChange={(event) => setCustomerQuery(event.target.value)} placeholder="Tìm khách theo tên" aria-label="Tìm khách hàng" />
              {customerChoices.length ? (
                <select className={styles.input} value={customerPick} onChange={(event) => setCustomerPick(event.target.value)} aria-label="Chọn khách hàng">
                  <option value="">Chọn trong kết quả</option>
                  {customerChoices.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
                </select>
              ) : null}
              <button type="button" className="btn" onClick={addCustomer}>Thêm khách</button>
            </div>
          ) : null}
        </section>

        <section className={styles.card}>
          <h2>Hạn duyệt và webhook</h2>
          <div className={styles.grid}>
            <label className={styles.field}>Hết hạn duyệt (giờ)
              <input value={ttl} disabled={!canEdit} min={1} max={720} onChange={(event) => setTtl(event.target.value)} inputMode="numeric" />
              <span className={styles.settingKey}>Chưa lưu thì hệ thống dùng 48 giờ. Khóa: approval_ttl_hours.</span>
            </label>
            <label className={styles.field}>Webhook allowlist, mỗi dòng một host
              <textarea rows={5} value={hosts} disabled={!canEdit} onChange={(event) => setHosts(event.target.value)} placeholder="hooks.example.com" />
            </label>
          </div>
          {canEdit ? (
            <div className={styles.actions}>
              <button type="button" className="btn btn-primary" disabled={saving || !loaded} onClick={() => void save()}>
                {saving ? 'Đang lưu…' : 'Lưu trần'}
              </button>
            </div>
          ) : null}
        </section>
      </div>
    </AdminPageShell>
  );
}

function CapTable({
  caps,
  canEdit,
  onChange,
}: {
  caps: Record<ProviderId, Money>;
  canEdit: boolean;
  onChange: (provider: ProviderId, key: keyof Money, value: string) => void;
}) {
  return (
    <div className={styles.wrap}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Provider</th>
            <th>Trần ngày (USD)</th>
            <th>Trần tháng (USD)</th>
            <th>Trạng thái</th>
          </tr>
        </thead>
        <tbody>
          {PROVIDERS.map((provider) => {
            const money = caps[provider.id];
            const empty = !money.daily.trim() && !money.monthly.trim();
            return (
              <tr key={provider.id}>
                <td>
                  <span className={styles.provider}>{provider.label}</span>
                  {provider.free ? <span className={styles.free}>Miễn phí</span> : null}
                </td>
                <td>
                  <input className={styles.input} type="number" min={0} step="0.01" value={money.daily} disabled={!canEdit} inputMode="decimal" aria-label={`${provider.label} trần ngày`} onChange={(event) => onChange(provider.id, 'daily', event.target.value)} />
                </td>
                <td>
                  <input className={styles.input} type="number" min={0} step="0.01" value={money.monthly} disabled={!canEdit} inputMode="decimal" aria-label={`${provider.label} trần tháng`} onChange={(event) => onChange(provider.id, 'monthly', event.target.value)} />
                </td>
                <td>
                  {empty && provider.free ? <span className={styles.badgeFree}>Không bắt buộc trần</span> : null}
                  {empty && !provider.free ? <span className={styles.badgeBlock}>Chưa cấu hình = chặn</span> : null}
                  {!empty ? <span className={styles.badgeOk}>Đã nhập</span> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
