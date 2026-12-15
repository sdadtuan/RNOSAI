'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaSignalQualityEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaSignalQualityEnabled();
  return <MetaStudioScreen screen="signal" mode="read" enabled={enabled} offText="Chất lượng tín hiệu đang tắt." />;
}
