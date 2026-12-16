'use client';

import { Suspense } from 'react';
import { RecommendationsScreen } from '@/components/meta-agent/RecommendationsScreen';

export default function Page() {
  return (
    <Suspense
      fallback={
        <main style={{ padding: '2rem' }}>
          <p className="muted">Đang tải Đề xuất & hành động…</p>
        </main>
      }
    >
      <RecommendationsScreen />
    </Suspense>
  );
}
