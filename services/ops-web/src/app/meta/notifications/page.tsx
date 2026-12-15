'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaAlertDispatchEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaAlertDispatchEnabled();
  return <MetaStudioScreen screen="notify" enabled={enabled} offText="Thông báo và đồng ý Zalo đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
