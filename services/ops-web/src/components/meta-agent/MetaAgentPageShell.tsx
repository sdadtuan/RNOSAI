'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { PageToolbar, StaffPageShell, type BreadcrumbItem } from '@/components/layout';
import { clearSession, getStoredUser, type StoredStaffUser } from '@/lib/auth';
import { canViewMetaAgent } from '@/lib/meta-agent/caps';
import { metaAgentEnabled } from '@/lib/meta-agent/flags';
import './meta-agent.css';

/** Tên cờ dài: chỉ cho phép xuống dòng sau dấu gạch dưới, không cắt giữa từ (điện thoại 390px). */
export function FlagName({ name }: { name: string }) {
  const parts = name.split('_');
  return (
    <span className="maa-param maa-param--flag">
      {parts.map((part, index) => (
        <span key={`${part}-${index}`}>
          {part}
          {index < parts.length - 1 ? <>_<wbr /></> : null}
        </span>
      ))}
    </span>
  );
}

type MetaAgentPageShellProps = {
  title: string;
  subtitle?: string;
  breadcrumb?: BreadcrumbItem[];
  actions?: ReactNode;
  /** Cờ riêng của trang. Tắt thì hiện "Tính năng đang tắt" và không dựng nội dung (không gọi API). */
  featureEnabled?: boolean;
  /** Tên cờ hiển thị cho người vận hành khi trang đang tắt. */
  featureFlagName?: string;
  children: ReactNode;
};

export function MetaAgentPageShell({
  title,
  subtitle,
  breadcrumb,
  actions,
  featureEnabled = true,
  featureFlagName,
  children,
}: MetaAgentPageShellProps) {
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
        <p className="error" role="alert">Thiếu quyền xem Meta Ads Agent.</p>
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
      <div className="maa">
        {featureEnabled ? (
          children
        ) : (
          <div className="maa-callout maa-callout--info" role="status" data-testid="maa-feature-off">
            <b>Tính năng đang tắt</b>
            <span>
              Trang này đang tắt.
              {featureFlagName ? (
                <>
                  {' '}Cờ <FlagName name={featureFlagName} /> chưa được bật.
                </>
              ) : null}
            </span>
          </div>
        )}
      </div>
    </StaffPageShell>
  );
}
