'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaDigestEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaDigestEnabled();
  return <MetaStudioScreen screen="digest" mode="read" enabled={enabled} offText="Báo cáo ngày và tuần đang tắt." />;
}
