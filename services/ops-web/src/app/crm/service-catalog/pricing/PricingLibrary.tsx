'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { StaffPageShell } from '@/components/layout';
import { staffMe, staffRefresh } from '@/lib/api';
import { clearSession, getAccessToken, getRefreshToken, updateAccessToken, updateStoredUser, type StoredStaffUser } from '@/lib/auth';
import {
  fetchP13LibraryItems,
  fetchP13LibraryRoles,
  fetchP13LibrarySettings,
  patchP13LibraryRole,
  patchP13LibrarySettings,
  type P13LibraryItem,
  type P13LibraryRole,
} from '@/lib/p13/api';
import { canSeeP13Catalog, canViewCatalogLibraryPricing, p13Enabled } from '@/lib/p13/flags';
import '../catalog.css';

const GROUPS = ['', 'BOT', 'DSH', 'BI', 'CRM', 'CS', 'EM', 'MAU', 'ADS', 'SEO', 'TM', 'WEB', 'ZOA'] as const;

function vnd(value?: string | null): string {
  if (!value) return '—';
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString('vi-VN') : '—';
}

export function PricingLibrary() {
  const router = useRouter();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [token, setToken] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [group, setGroup] = useState('');
  const [items, setItems] = useState<P13LibraryItem[]>([]);
  const [roles, setRoles] = useState<P13LibraryRole[]>([]);
  const [settings, setSettings] = useState<{ management_fee_pct?: string; target_margin_pct?: string }>({});
  const showMoney = useMemo(() => canViewCatalogLibraryPricing(user), [user]);

  const ensureAuth = useCallback(async () => {
    let access = getAccessToken();
    if (!access) {
      router.replace('/login');
      return null;
    }
    try {
      const me = await staffMe(access);
      updateStoredUser(me);
      return { token: access, me };
    } catch {
      const refresh = getRefreshToken();
      if (!refresh) {
        clearSession();
        router.replace('/login');
        return null;
      }
      const out = await staffRefresh(refresh);
      updateAccessToken(out.access_token);
      access = out.access_token;
      const me = await staffMe(access);
      updateStoredUser(me);
      return { token: access, me };
    }
  }, [router]);

  const reload = useCallback(
    async (access: string) => {
      const [list, roleRows, cfg] = await Promise.all([
        fetchP13LibraryItems(access, q, group),
        fetchP13LibraryRoles(access),
        fetchP13LibrarySettings(access),
      ]);
      setItems(list.items);
      setRoles(roleRows.roles);
      setSettings(cfg.config ?? {});
    },
    [q, group],
  );

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      setError('');
      const auth = await ensureAuth();
      if (!auth || !alive) return;
      if (!p13Enabled(auth.me) || !canSeeP13Catalog(auth.me)) {
        setError('Không có quyền xem danh mục P13.');
        setLoading(false);
        return;
      }
      setUser(auth.me);
      setToken(auth.token);
      try {
        await reload(auth.token);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Lỗi tải bảng giá');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [ensureAuth, reload]);

  async function saveSettings() {
    if (!showMoney || !token) return;
    const margin = Number(settings.target_margin_pct);
    const fee = Number(settings.management_fee_pct);
    await patchP13LibrarySettings(token, {
      target_margin_pct: margin,
      management_fee_pct: fee,
    });
    await reload(token);
  }

  return (
    <StaffPageShell
      user={user}
      onLogout={() => {
        clearSession();
        router.replace('/login');
      }}
      width="wide"
      loading={loading}
      breadcrumb={[{ href: '/crm/service-catalog', label: 'Danh mục dịch vụ' }, { label: 'Bảng giá' }]}
    >
      <h1 style={{ margin: 0 }}>Bảng giá dịch vụ</h1>
      <p className="muted" style={{ margin: '0.25rem 0 1rem' }}>
        Thư viện 364 đầu việc · QA124
      </p>
      {error ? <p className="error">{error}</p> : null}
      <div>
        <div className="catalog-toolbar" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
          <Link href="/crm/service-catalog" className="btn btn-ghost">
            ← Danh mục chi tiết
          </Link>
          <input
            className="input"
            placeholder="Tìm Task ID / tên…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && token && reload(token)}
          />
          <select className="input" value={group} onChange={(e) => setGroup(e.target.value)}>
            {GROUPS.map((g) => (
              <option key={g || 'all'} value={g}>
                {g || 'Tất cả nhóm'}
              </option>
            ))}
          </select>
          <button type="button" className="btn" onClick={() => token && reload(token)}>
            Lọc
          </button>
        </div>
        {showMoney ? (
          <div className="catalog-panel" style={{ marginBottom: '1rem' }}>
            <h3>Cấu hình giá (CEO)</h3>
            <div style={{ display: 'flex', gap: '1rem', alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <label>
                Phí quản lý (%)
                <input
                  className="input"
                  type="number"
                  step="0.01"
                  value={settings.management_fee_pct ?? '0.08'}
                  onChange={(e) => setSettings((s) => ({ ...s, management_fee_pct: e.target.value }))}
                />
              </label>
              <label>
                Biên lợi nhuận mục tiêu (%)
                <input
                  className="input"
                  type="number"
                  step="0.01"
                  value={settings.target_margin_pct ?? '0.40'}
                  onChange={(e) => setSettings((s) => ({ ...s, target_margin_pct: e.target.value }))}
                />
              </label>
              <button type="button" className="btn btn-primary" onClick={saveSettings}>
                Lưu cấu hình
              </button>
            </div>
          </div>
        ) : (
          <p className="muted">Giá và chi phí chỉ hiển thị với CEO / Super-Admin.</p>
        )}
        <div className="catalog-table-wrap">
          <table className="catalog-table">
            <thead>
              <tr>
                <th>Task ID</th>
                <th>Nhóm</th>
                <th>Đầu việc</th>
                <th>Giờ</th>
                <th>Vai trò</th>
                {showMoney ? <th>Giá bán</th> : null}
                {showMoney ? <th>Chế độ</th> : null}
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.code}>
                  <td>
                    <code>{row.code}</code>
                  </td>
                  <td>{row.group_code}</td>
                  <td title={row.task_description ?? ''}>{row.task}</td>
                  <td>{row.est_hours}</td>
                  <td>{row.role_name ?? row.quote_role_id ?? '—'}</td>
                  {showMoney ? <td>{vnd(row.resolved_pricing?.sell_price ?? row.default_sell_price)}</td> : null}
                  {showMoney ? (
                    <td>{row.pricing_mode === 'override' || row.resolved_pricing?.pricing_mode === 'override' ? 'đã ghi đè' : 'tự động'}</td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {showMoney && roles.length ? (
          <div>
            <h3 style={{ marginTop: '1.5rem' }}>Đơn giá vai trò</h3>
            <table className="catalog-table">
              <thead>
                <tr>
                  <th>Role ID</th>
                  <th>Tên</th>
                  <th>Giờ/tháng</th>
                  <th>Đơn giá áp dụng</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {roles.map((role) => (
                  <RoleRow key={role.role_id} role={role} token={token} onSaved={() => token && reload(token)} />
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </StaffPageShell>
  );
}

function RoleRow({ role, token, onSaved }: { role: P13LibraryRole; token: string; onSaved: () => void }) {
  const [rate, setRate] = useState(role.applied_hourly ?? '');
  return (
    <tr>
      <td>{role.role_id}</td>
      <td>{role.name}</td>
      <td>{role.productive_hours}</td>
      <td>
        <input className="input" value={rate} onChange={(e) => setRate(e.target.value)} />
      </td>
      <td>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={async () => {
            await patchP13LibraryRole(token, { role_id: role.role_id, applied_hourly: Number(rate) });
            onSaved();
          }}
        >
          Lưu
        </button>
      </td>
    </tr>
  );
}
