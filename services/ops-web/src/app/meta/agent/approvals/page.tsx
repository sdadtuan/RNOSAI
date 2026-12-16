'use client';

import { Suspense } from 'react';
import { ApprovalsScreen } from '@/components/meta-agent/ApprovalsScreen';

export default function Page() {
  return (
    <Suspense
      fallback={
        <main style={{ padding: '2rem' }}>
          <p className="muted">Đang tải Hàng duyệt…</p>
        </main>
      }
    >
      <ApprovalsScreen />
    </Suspense>
  );
}
