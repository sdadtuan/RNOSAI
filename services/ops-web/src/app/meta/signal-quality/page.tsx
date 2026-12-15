'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaSignalQualityEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaSignalQualityEnabled();
  return <MetaStudioScreen screen="signal" enabled={enabled} offText="Chất lượng tín hiệu đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
