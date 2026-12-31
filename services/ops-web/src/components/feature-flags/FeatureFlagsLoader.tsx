'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { getAccessToken } from '@/lib/auth';
import { API_BASE } from '@/lib/api';
import { setRuntimeFlags } from '@/lib/feature-flags/runtime';

/** Loads effective Meta flags for the signed-in staff session. API failure keeps the build-time fallback. */
export function FeatureFlagsLoader({ children }: { children?: ReactNode }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const token = getAccessToken();
    if (!token) return;
    let cancelled = false;
    fetch(`${API_BASE}/api/v1/feature-flags/effective`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return;
        const body = (await res.json()) as { flags?: Record<string, { enabled: boolean; source?: string }> };
        if (!cancelled) {
          setRuntimeFlags(body.flags ?? null);
          setTick((value) => value + 1);
        }
      })
      .catch(() => {
        if (!cancelled) setRuntimeFlags(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return <>{children}</>;
}
