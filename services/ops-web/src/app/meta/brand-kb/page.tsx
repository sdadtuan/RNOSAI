'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaBrandKbEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaBrandKbEnabled();
  return <MetaStudioScreen screen="brand" enabled={enabled} offText="Brand Kit và Knowledge Base đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
