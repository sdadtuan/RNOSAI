'use client';

import { PortalPageShell } from '@/components/PortalPageShell';
import { PortalContentApprovals } from '@/components/PortalContentApprovals';
import { portalContentEnabled } from '@/lib/portal/content-approvals';

export default function PortalContentApprovalsPage() {
  return (
    <PortalPageShell breadcrumb={[{ label: 'Meta Ads', href: '/meta' }, { label: 'Duyệt nội dung' }]} width="default">
      {({ token }) => (
        <>
          <h1>Duyệt nội dung</h1>
          {portalContentEnabled() ? (
            <PortalContentApprovals token={token} />
          ) : (
            <div className="card" role="status" data-testid="portal-content-approvals-flag-off">
              <b>Tính năng đang tắt</b>
              <p>Trang này chưa được bật.</p>
            </div>
          )}
        </>
      )}
    </PortalPageShell>
  );
}
