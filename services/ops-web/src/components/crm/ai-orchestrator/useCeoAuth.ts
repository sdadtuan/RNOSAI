'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { staffMe, staffRefresh } from '@/lib/api';
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getStoredUser,
  updateAccessToken,
  updateStoredUser,
  type StoredStaffUser,
} from '@/lib/auth';

/** Staff auth for the AI Agent pages (server enforces CEO / leader permissions). */
export function useStaffAuth(fromPath: string) {
  const router = useRouter();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [token, setToken] = useState('');

  const ensure = useCallback(async () => {
    let access = getAccessToken();
    if (!access) {
      router.replace(`/login?next=${encodeURIComponent(fromPath)}`);
      return;
    }
    const cached = getStoredUser();
    if (cached) setUser(cached);
    try {
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      setToken(access);
    } catch {
      const refresh = getRefreshToken();
      if (!refresh) {
        clearSession();
        router.replace('/login');
        return;
      }
      const out = await staffRefresh(refresh);
      updateAccessToken(out.access_token);
      access = out.access_token;
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      setToken(access);
    }
  }, [router, fromPath]);

  useEffect(() => {
    void ensure();
  }, [ensure]);

  const logout = useCallback(() => {
    clearSession();
    router.push('/login');
  }, [router]);

  return { user, token, logout };
}
