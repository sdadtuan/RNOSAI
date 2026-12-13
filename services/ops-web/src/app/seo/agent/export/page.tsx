'use client';

import { Suspense } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { canViewSeoHub } from '@/lib/seo/caps';
import { ExportDialog } from '@/components/seo-agent/ExportDialog';
import { SeoScopeBar } from '@/components/seo-agent/SeoScopeBar';
import { useSeoScope } from '@/components/seo-agent/useSeoScope';
import { SkeletonRows } from '@/components/seo-agent/bits';

function ExportInner() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const { scope, setScope } = useSeoScope();
  return (
    <SeoPageShell user={user} onLogout={logout} title="Xuất Excel" showModuleNav={false} hideToolbar breadcrumb={[{ label: 'SEO / AEO', href: '/seo/hub' }, { label: 'SEO Agent', href: '/seo/agent' }, { label: 'Xuất Excel' }]} breadcrumbExtra={token ? <SeoScopeBar token={token} value={scope} onChange={setScope} /> : null}>
      <div className="seo-agent-page" data-sa="screen-07">
        {loading ? <SkeletonRows /> : null}
        {error ? <p className="error-card">{error}</p> : null}
        {token ? <ExportDialog token={token} open page onClose={() => undefined} initialCustomerId={scope.customerId} /> : null}
      </div>
    </SeoPageShell>
  );
}

export default function SeoExportPage() {
  return <Suspense fallback={<SkeletonRows />}><ExportInner /></Suspense>;
}
