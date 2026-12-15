'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaSacAuditEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaSacAuditEnabled();
  return <MetaStudioScreen screen="sac" mode="sac" enabled={enabled} offText="Khai báo Special Ad Categories đang tắt." />;
}
