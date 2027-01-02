'use client';

import { useEffect, useSyncExternalStore } from 'react';
import * as api from '@/lib/api';
import * as auth from '@/lib/auth';
import { SeoRuntimeFlags, seoRuntimeFlagsLoadedAt, seoRuntimeFlagsVersion, setSeoRuntimeFlags, subscribeSeoRuntimeFlags } from './runtime-flags';

const MAX_AGE_MS = 30_000;
let pending: Promise<void> | null = null;

/** Any failure leaves every SEO report flag off. */
export function loadSeoRuntimeFlags(force = false): Promise<void> {
  if (pending) return force ? pending.then(() => loadSeoRuntimeFlags(true)) : pending;
  const loadedAt = seoRuntimeFlagsLoadedAt();
  if (!force && loadedAt && Date.now() - loadedAt < MAX_AGE_MS) return Promise.resolve();
  pending = (async () => {
    try {
      const token = auth.getAccessToken();
      if (!token) return;
      const res = await fetch(`${api.API_BASE}/api/v1/feature-flags/seo/effective`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error('seo_flags_unavailable');
      const body = (await res.json()) as { flags?: SeoRuntimeFlags };
      setSeoRuntimeFlags(body.flags ?? null);
    } catch {
      setSeoRuntimeFlags(null);
    }
  })().finally(() => {
    pending = null;
  });
  return pending;
}

/** Call in every component that reads SEO report flags so it re-renders once they load. */
export function useSeoRuntimeFlags(): number {
  const current = useSyncExternalStore(subscribeSeoRuntimeFlags, seoRuntimeFlagsVersion, () => 0);
  useEffect(() => {
    void loadSeoRuntimeFlags();
  }, []);
  return current;
}
