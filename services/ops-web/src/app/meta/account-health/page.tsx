'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaAccountHealthEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaAccountHealthEnabled();
  return <MetaStudioScreen screen="health" enabled={enabled} offText="Sức khoẻ tài khoản đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
