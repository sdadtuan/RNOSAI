'use client';

import { useEffect, useState } from 'react';
import { StaffPageShell } from '@/components/layout';
import { FeatureFlagAdminView } from '@/components/feature-flags/FeatureFlagAdminView';
import { SeoFlagAdmin } from '@/components/feature-flags/SeoFlagAdmin';
import { useStaffAuth } from '@/components/crm/ai-orchestrator/useCeoAuth';
import { getAccessToken } from '@/lib/auth';
import type { FlagCard } from '@/lib/feature-flags/admin-view';
import { API_BASE } from '@/lib/api';

export default function FeatureFlagsPage() {
  const { user, logout } = useStaffAuth('/crm/ceo/feature-flags');
  const [flags, setFlags] = useState<FlagCard[]>([]);
  const [canWrite, setCanWrite] = useState(false);
  const [safety, setSafety] = useState<{
    k0_active?: boolean;
    k0_env?: boolean;
    k0_db?: boolean;
    k6_active?: boolean;
    breakers?: Array<{ breaker_code?: string }>;
  }>({});
  const [systemFlags, setSystemFlags] = useState<Array<{ group: string; flags: Array<{ name: string; enabled: boolean }> }>>([]);
  const [audit, setAudit] = useState<Array<{ flag_name: string; reason: string; actor_user_id: string; actor_email?: string | null; created_at: string }>>([]);
  const [pilotTargetIds, setPilotTargetIds] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'meta' | 'seo'>('meta');

  async function load() {
    const token = getAccessToken();
    if (!token) return;
    const headers = { Authorization: `Bearer ${token}` };
    const list = await fetch(`${API_BASE}/api/v1/feature-flags`, { headers, cache: 'no-store' });
    const body = await list.json();
    if (!list.ok) {
      setError(String(body.error ?? 'Không tải được danh sách cờ'));
      return;
    }
    setFlags(body.flags ?? []);
    setCanWrite(Boolean(body.can_write));
    setSafety(body.safety ?? {});
    setSystemFlags(body.system_flags ?? []);
    setPilotTargetIds(body.pilot_target_ids ?? []);
    const hist = await fetch(`${API_BASE}/api/v1/feature-flags/audit`, { headers, cache: 'no-store' });
    if (hist.ok) setAudit((await hist.json()).items ?? []);
  }

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('tab') === 'seo') setTab('seo');
  }, []);

  useEffect(() => {
    void load();
  }, [user]);

  return (
    <StaffPageShell user={user} onLogout={logout} breadcrumb={[{ label: 'CEO', href: '/crm/ceo' }, { label: 'Quản lý cờ tính năng' }]}>
      <div role="tablist" aria-label="Nhóm cờ" style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        {([['meta', 'Meta'], ['seo', 'SEO']] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className="btn"
            style={tab === id ? { background: '#2f6b3a', color: '#fff' } : { background: 'transparent', color: 'inherit', border: '1px solid #b9c2b5' }}
            onClick={() => {
              setTab(id);
              window.history.replaceState(null, '', id === 'seo' ? '?tab=seo' : window.location.pathname);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'seo' ? <SeoFlagAdmin /> : (
      <>
      {error ? <p>{error}</p> : null}
      <p>
        <a href="/crm/ceo/feature-flags/llm">Nhà cung cấp LLM</a>
      </p>
      <FeatureFlagAdminView
        flags={flags}
        canWrite={canWrite}
        safety={safety}
        systemFlags={systemFlags}
        audit={audit}
        pilotTargetIds={pilotTargetIds}
        onToggle={async (flag, enabled, reason, typed, confirmCascade) => {
          const token = getAccessToken();
          if (!token) throw new Error('Chưa đăng nhập');
          const res = await fetch(`${API_BASE}/api/v1/feature-flags/${encodeURIComponent(flag.name)}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              enabled,
              reason,
              typed_confirmation: typed,
              confirm_cascade: confirmCascade,
            }),
          });
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(String(body.error ?? 'Không đổi được cờ'));
          }
          await load();
        }}
        onSaveConfig={async (flag, config, reason) => {
          const token = getAccessToken();
          if (!token) throw new Error('Chưa đăng nhập');
          const res = await fetch(`${API_BASE}/api/v1/feature-flags/${encodeURIComponent(flag.name)}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason, config }),
          });
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(String(body.error ?? 'Không lưu được cấu hình'));
          }
          await load();
        }}
        onAttest={async (flag, reason) => {
          const token = getAccessToken();
          if (!token) throw new Error('Chưa đăng nhập');
          const res = await fetch(`${API_BASE}/api/v1/feature-flags/${encodeURIComponent(flag.name)}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason, attestation: { key: 'meta_app_review', note: reason } }),
          });
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(String(body.error ?? 'Không lưu được xác nhận'));
          }
          await load();
        }}
      />
      </>
      )}
    </StaffPageShell>
  );
}
