'use client';

import { Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  PageToolbar,
  StaffPageShell,
  type BreadcrumbItem,
} from '@/components/layout';
import { SeoWorkspaceNav } from '@/components/seo/SeoWorkspaceNav';
import { SeoWorkspaceScopeBar } from '@/components/seo/SeoWorkspaceScopeBar';
import { fetchSeoClients, type SeoHubClientRow } from '@/lib/api';
import { getAccessToken, type StoredStaffUser } from '@/lib/auth';
import { buildSeoWorkspaceNav } from '@/lib/seo/module-nav';
import {
  formatSeoProjectLabel,
  primarySeoDomain,
  seoPeriodLabelFromSearch,
  seoScopeStatusText,
  withSeoWorkspaceHref,
} from '@/lib/seo-uat-batch5-5';
import { seoCustomerIdFromPath } from '@/lib/seo-uat-batch3';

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

function useSeoWorkspaceClients(enabled: boolean) {
  const [clients, setClients] = useState<SeoHubClientRow[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const token = getAccessToken();
    if (!token) return;
    void fetchSeoClients(token)
      .then((out) => setClients(out.clients ?? []))
      .catch(() => setClients([]));
  }, [enabled]);
  return clients;
}

function ScopedModuleNav({ user }: { user: StoredStaffUser | null }) {
  const { pathname, search } = useScopedSeoHref();
  const groups = useMemo(
    () =>
      buildSeoWorkspaceNav(user).map((group) => ({
        ...group,
        links: group.links.map((link) => ({
          ...link,
          href: withSeoWorkspaceHref(link.href, { pathname, search }),
        })),
      })),
    [user, pathname, search],
  );
  return <SeoWorkspaceNav groups={groups} ariaLabel="SEO workspace" />;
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
  const clients = useSeoWorkspaceClients(Boolean(user));
  const customerId =
    new URLSearchParams(search).get('customer_id') || seoCustomerIdFromPath(pathname) || '';
  const selected = clients.find((row) => String(row.customer_id) === customerId) ?? null;
  const duplicateName = Boolean(
    selected &&
      clients.filter((row) => row.customer_name.trim() === selected.customer_name.trim()).length > 1,
  );
  const projectLabel = selected
    ? formatSeoProjectLabel({
        name: selected.customer_name,
        domain: primarySeoDomain(selected.domains),
        customerId: selected.customer_id,
        duplicateName,
      })
    : customerId
      ? formatSeoProjectLabel({ customerId })
      : '';
  const scopeText = seoScopeStatusText({
    name: selected?.customer_name,
    domain: selected ? primarySeoDomain(selected.domains) : '',
    customerId: customerId || undefined,
    duplicateName,
    periodLabel: seoPeriodLabelFromSearch(search),
  });

  const baseCrumb = breadcrumb ?? [{ label: 'SEO / AEO', href: '/seo/hub' }, { label: title }];
  const withProject =
    projectLabel && !baseCrumb.some((item) => item.label === projectLabel)
      ? [baseCrumb[0], { label: projectLabel }, ...baseCrumb.slice(1)]
      : baseCrumb;
  const scopedBreadcrumb = withProject.map((item) =>
    item.href ? { ...item, href: withSeoWorkspaceHref(item.href, { pathname, search }) } : item,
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
      <SeoWorkspaceScopeBar text={scopeText} />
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
