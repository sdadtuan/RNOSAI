'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaAuditRulesEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaAuditRulesEnabled();
  return <MetaStudioScreen screen="audit" mode="read" enabled={enabled} offText="Audit chiến dịch đang tắt." />;
}
