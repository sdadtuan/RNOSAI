'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { PageToolbar, StaffPageShell, type BreadcrumbItem } from '@/components/layout';
import { clearSession, getStoredUser, type StoredStaffUser } from '@/lib/auth';
import { canViewMetaAgent } from '@/lib/meta-agent/caps';
import { metaAgentEnabled } from '@/lib/meta-agent/flags';
import './meta-agent.css';

type MetaAgentPageShellProps = {
  title: string;
  subtitle?: string;
  breadcrumb?: BreadcrumbItem[];
  actions?: ReactNode;
  children: ReactNode;
};

export function MetaAgentPageShell({ title, subtitle, breadcrumb, actions, children }: MetaAgentPageShellProps) {
  const router = useRouter();
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setUser(getStoredUser());
    setReady(true);
  }, []);

  const logout = () => {
    clearSession();
    router.push('/login');
  };

  if (!metaAgentEnabled()) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Tính năng đang tắt.</p>
      </main>
    );
  }
  if (ready && !canViewMetaAgent(user)) {
    return (
      <StaffPageShell user={user} onLogout={logout}>
        <p className="error">Thiếu quyền xem Meta Ads Agent.</p>
      </StaffPageShell>
    );
  }

  return (
    <StaffPageShell
      user={user}
      onLogout={logout}
      loading={!ready}
      breadcrumb={breadcrumb ?? [{ label: 'Meta Ads Agent', href: '/meta/agent' }, { label: title }]}
    >
      <PageToolbar title={title} subtitle={subtitle} actions={actions} />
      <div className="maa">{children}</div>
    </StaffPageShell>
  );
}
