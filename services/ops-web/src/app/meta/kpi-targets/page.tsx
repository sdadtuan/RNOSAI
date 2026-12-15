'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaKpiTargetsEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaKpiTargetsEnabled();
  return <MetaStudioScreen screen="kpi" enabled={enabled} offText="Mục tiêu KPI đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
