'use client';

import { Suspense, useMemo, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  ModuleSubNav,
  PageToolbar,
  StaffPageShell,
  type BreadcrumbItem,
} from '@/components/layout';
import { buildSeoModuleLinks } from '@/lib/seo/module-nav';
import { withSeoCustomerHref } from '@/lib/seo-uat-batch3';
import type { StoredStaffUser } from '@/lib/auth';

type SeoPageShellProps = {
  user: StoredStaffUser | null;
  onLogout: () => void;
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  breadcrumb?: BreadcrumbItem[];
  breadcrumbExtra?: ReactNode;
  showModuleNav?: boolean;
  hideToolbar?: boolean;
  width?: 'default' | 'wide' | 'narrow';
  loading?: boolean;
  children: ReactNode;
};

function useScopedSeoHref() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  return { pathname, search };
}

function ScopedModuleNav({ user }: { user: StoredStaffUser | null }) {
  const { pathname, search } = useScopedSeoHref();
  const moduleLinks = useMemo(
    () =>
      buildSeoModuleLinks(user).map((link) => ({
        ...link,
        href: withSeoCustomerHref(link.href, { pathname, search }),
      })),
    [user, pathname, search],
  );
  return <ModuleSubNav links={moduleLinks} ariaLabel="SEO module" />;
}

function ScopedShell({
  user,
  onLogout,
  title,
  subtitle,
  actions,
  breadcrumb,
  breadcrumbExtra,
  showModuleNav = true,
  hideToolbar = false,
  width = 'wide',
  loading,
  children,
}: SeoPageShellProps) {
  const { pathname, search } = useScopedSeoHref();
  const scopedBreadcrumb = (breadcrumb ?? [{ label: 'SEO / AEO', href: '/seo/hub' }, { label: title }]).map((item) =>
    item.href ? { ...item, href: withSeoCustomerHref(item.href, { pathname, search }) } : item,
  );

  return (
    <StaffPageShell
      user={user}
      onLogout={onLogout}
      breadcrumb={scopedBreadcrumb}
      breadcrumbExtra={breadcrumbExtra}
      width={width}
      loading={loading}
    >
      {hideToolbar ? null : <PageToolbar title={title} subtitle={subtitle} actions={actions} />}
      {showModuleNav ? <ScopedModuleNav user={user} /> : null}
      {children}
    </StaffPageShell>
  );
}

export function SeoPageShell(props: SeoPageShellProps) {
  const fallbackCrumb = props.breadcrumb ?? [{ label: 'SEO / AEO', href: '/seo/hub' }, { label: props.title }];
  return (
    <Suspense
      fallback={
        <StaffPageShell
          user={props.user}
          onLogout={props.onLogout}
          breadcrumb={fallbackCrumb}
          breadcrumbExtra={props.breadcrumbExtra}
          width={props.width}
          loading={props.loading}
        >
          {props.children}
        </StaffPageShell>
      }
    >
      <ScopedShell {...props} />
    </Suspense>
  );
}
