'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { CrmDeliveryPageShell } from '@/components/crm/CrmDeliveryPageShell';
import { ExecutionWorkspace } from '@/components/crm/execution/ExecutionWorkspace';
import { staffMe, staffRefresh } from '@/lib/api';
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getStoredUser,
  hasCap,
  updateAccessToken,
  updateStoredUser,
  type StoredStaffUser,
} from '@/lib/auth';

export default function LeadExecutionPage() {
  const router = useRouter();
  const params = useParams();
  const leadId = Number(params.id);
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [initialTab, setInitialTab] = useState<string | undefined>(undefined);

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) {
      router.replace('/login');
      return null;
    }
    const cached = getStoredUser();
    if (cached) setUser(cached);
    try {
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      if (!hasCap(me, 'crm_board', 'view')) {
        setError('Không có quyền xem Triển khai');
        return null;
      }
      return access;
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
      setUser(me);
      updateStoredUser(me);
      return access;
    }
  }, [router]);

  useEffect(() => {
    if (!Number.isFinite(leadId) || leadId <= 0) {
      setError('ID Lead không hợp lệ');
      return;
    }
    void (async () => {
      setInitialTab(new URLSearchParams(window.location.search).get('tab') ?? undefined);
      const access = await ensureAuth();
      if (access) setToken(access);
    })();
  }, [ensureAuth, leadId]);

  function logout() {
    clearSession();
    router.push('/login');
  }

  return (
    <CrmDeliveryPageShell
      user={user}
      onLogout={logout}
      title="Không gian Triển khai"
      width="full"
      hideToolbar
      showModuleNav={false}
      loading={!user}
      breadcrumb={[
        { label: 'CRM', href: '/crm/leads' },
        { label: `Lead #${leadId}`, href: `/crm/leads/${leadId}` },
        { label: 'Triển khai' },
      ]}
    >
      {error ? <p className="error" style={{ padding: '12px 18px' }}>{error}</p> : null}
      {token ? <ExecutionWorkspace token={token} leadId={leadId} initialTab={initialTab} /> : null}
    </CrmDeliveryPageShell>
  );
}
