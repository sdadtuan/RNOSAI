'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CrmDeliveryPageShell } from '@/components/crm/CrmDeliveryPageShell';
import { OpsSpecialistDashboardPanel } from '@/components/ops/OpsDashboardPanels';
import { ImplTaskMineSection } from '@/components/crm/ImplTaskMineSection';
import { fetchOpsDashboardSpecialist, type OpsDashboardSpecialistPayload } from '@/lib/ops-dv-api';
import { isOpsDvFeEnabled } from '@/lib/ops-dv-flags';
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
import { staffMe, staffRefresh } from '@/lib/api';

export default function CrmOpsMyTasksPage() {
  const router = useRouter();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [data, setData] = useState<OpsDashboardSpecialistPayload | null>(null);
  const [opsError, setOpsError] = useState('');
  const [opsLoading, setOpsLoading] = useState(false);
  const [toast, setToast] = useState('');
  const [implErr, setImplErr] = useState('');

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
        setImplErr('Không có quyền xem task');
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
    void ensureAuth().then((access) => {
      if (access) setAccessToken(access);
    });
  }, [ensureAuth]);

  useEffect(() => {
    if (!isOpsDvFeEnabled()) return;
    void ensureAuth().then(async (access) => {
      if (!access) return;
      setOpsLoading(true);
      try {
        setData(await fetchOpsDashboardSpecialist(access));
        setOpsError('');
      } catch (err) {
        setOpsError(err instanceof Error ? err.message : 'Tải task thất bại');
      } finally {
        setOpsLoading(false);
      }
    });
  }, [ensureAuth]);

  return (
    <CrmDeliveryPageShell
      user={user}
      onLogout={() => {
        clearSession();
        router.replace('/login');
      }}
      title="Task của tôi"
      loading={opsLoading}
    >
      {toast ? <p className="text-success">{toast}</p> : null}
      {implErr ? <p className="error">{implErr}</p> : null}
      {accessToken && !implErr ? (
        <ImplTaskMineSection
          token={accessToken}
          onMessage={(m) => {
            setToast(m);
            setImplErr('');
          }}
          onError={(m) => setImplErr(m)}
        />
      ) : null}
      {isOpsDvFeEnabled() ? (
        <>
          {opsError ? <p className="error">{opsError}</p> : null}
          {data ? <OpsSpecialistDashboardPanel data={data} /> : null}
        </>
      ) : null}
    </CrmDeliveryPageShell>
  );
}