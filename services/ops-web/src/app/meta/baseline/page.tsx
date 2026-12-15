'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaDecisionLogEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaDecisionLogEnabled();
  return <MetaStudioScreen screen="baseline" mode="read" enabled={enabled} offText="Độ đầy đủ dữ liệu nền đang tắt." />;
}
