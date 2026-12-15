'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaDigestEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaDigestEnabled();
  return <MetaStudioScreen screen="digest" enabled={enabled} offText="Báo cáo ngày và tuần đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
