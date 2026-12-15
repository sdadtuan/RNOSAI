'use client';

import { MetaStudioScreen } from '@/components/meta/MetaStudioScreen';
import { metaAccountHealthEnabled } from '@/lib/meta/flags';

export default function Page() {
  const enabled = metaAccountHealthEnabled();
  return <MetaStudioScreen screen="health" mode="confirm" enabled={enabled} offText="Sức khoẻ tài khoản đang tắt." />;
}
