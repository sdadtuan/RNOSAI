'use client';

import { useEffect } from 'react';
import { API_BASE } from '@/lib/api';
import { getToken } from '@/lib/auth';
import { setPortalRuntimeContent } from '@/lib/portal/feature-flags-runtime';

export function PortalFeatureFlagsLoader() {
  useEffect(() => {
    const token = getToken();
    if (!token) return;
    const raw = (process.env.NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED ?? '').trim();
    if (raw) return;
    let cancelled = false;
    fetch(`${API_BASE}/api/v1/portal/feature-flags/effective`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return;
        const body = (await res.json()) as { flags?: Record<string, boolean> };
        if (!cancelled) setPortalRuntimeContent(Boolean(body.flags?.NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED));
      })
      .catch(() => {
        if (!cancelled) setPortalRuntimeContent(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
