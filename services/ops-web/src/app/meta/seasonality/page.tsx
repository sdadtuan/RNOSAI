'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaSeasonalityEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaSeasonalityEnabled();
  return <MetaStudioScreen screen="season" enabled={enabled} offText="Lịch mùa vụ đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
