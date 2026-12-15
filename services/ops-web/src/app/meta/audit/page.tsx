'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaAuditRulesEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaAuditRulesEnabled();
  return <MetaStudioScreen screen="audit" enabled={enabled} offText="Audit chiến dịch đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
