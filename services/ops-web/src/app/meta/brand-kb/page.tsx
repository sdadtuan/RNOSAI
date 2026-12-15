'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaBrandKbEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaBrandKbEnabled();
  return <MetaStudioScreen screen="brand" mode="brand" enabled={enabled} offText="Brand Kit và Knowledge Base đang tắt." />;
}
