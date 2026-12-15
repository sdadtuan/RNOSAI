'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaAlertDispatchEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaAlertDispatchEnabled();
  return <MetaStudioScreen screen="notify" mode="toggle" enabled={enabled} offText="Thông báo và đồng ý Zalo đang tắt." />;
}
