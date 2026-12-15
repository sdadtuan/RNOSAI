'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaSacAuditEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaSacAuditEnabled();
  return <MetaStudioScreen screen="sac" enabled={enabled} offText="Khai báo Special Ad Categories đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
