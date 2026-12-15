'use client';

import { META_STUDIO_NAV, MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaDecisionLogEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaDecisionLogEnabled();
  return <MetaStudioScreen screen="baseline" enabled={enabled} offText="Độ đầy đủ dữ liệu nền đang tắt." nav={enabled ? META_STUDIO_NAV : undefined} />;
}
