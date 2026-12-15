'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaKpiTargetsEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaKpiTargetsEnabled();
  return <MetaStudioScreen screen="kpi" mode="edit" enabled={enabled} offText="Mục tiêu KPI đang tắt." />;
}
