'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaSeasonalityEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaSeasonalityEnabled();
  return <MetaStudioScreen screen="season" mode="add" enabled={enabled} offText="Lịch mùa vụ đang tắt." />;
}
