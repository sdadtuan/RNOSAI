'use client';

import { useEffect, useLayoutEffect, useState } from 'react';
import type { PortalSettingsResponse } from '@/lib/api';
import type { StoredUser } from '@/lib/auth';
import {
  PortalSidebar,
  applyShellClasses,
  readSidebarExpanded,
  SIDEBAR_STORAGE_KEY,
} from './PortalSidebar';
import { PortalTopBar } from './PortalTopBar';

export type PortalAppNavProps = {
  user: StoredUser | null;
  onLogout: () => void;
  pendingCount?: number;
  notificationUnread?: number;
  emailPending?: number;
  seoPending?: number;
  branding?: PortalSettingsResponse | null;
  seoEnabled?: boolean;
  emailEnabled?: boolean;
  adsChannelIds?: string[];
  openLeads?: number;
  openMessages?: number;
};

export function PortalAppNav(props: PortalAppNavProps) {
  const [sidebarExpanded, setSidebarExpanded] = useState(false);

  useLayoutEffect(() => {
    const mobile = window.matchMedia('(max-width: 768px)').matches;
    const expanded = mobile ? false : readSidebarExpanded();
    setSidebarExpanded(expanded);
    applyShellClasses(expanded);
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)');
    const closeOnPhone = () => {
      if (!mq.matches) return;
      setSidebarExpanded(false);
      applyShellClasses(false);
    };
    mq.addEventListener('change', closeOnPhone);
    return () => mq.removeEventListener('change', closeOnPhone);
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !sidebarExpanded) return;
      setSidebarExpanded(false);
      applyShellClasses(false);
      if (window.matchMedia('(max-width: 768px)').matches) {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, '0');
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [sidebarExpanded]);

  function toggleSidebar() {
    setSidebarExpanded((prev) => {
      const next = !prev;
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      }
      applyShellClasses(next);
      return next;
    });
  }

  return (
    <>
      <PortalSidebar {...props} sidebarExpanded={sidebarExpanded} onToggleSidebar={toggleSidebar} />
      <PortalTopBar
        user={props.user}
        branding={props.branding}
        onLogout={props.onLogout}
        onToggleSidebar={toggleSidebar}
        sidebarExpanded={sidebarExpanded}
      />
    </>
  );
}
