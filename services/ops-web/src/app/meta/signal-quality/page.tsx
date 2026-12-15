'use client';

import { metaSignalQualityEnabled } from '@/lib/meta/flags';

export default function MetaSignalQualityPage() {
  if (!metaSignalQualityEnabled()) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Chất lượng tín hiệu đang tắt.</p>
      </main>
    );
  }
  return (
    <main style={{ padding: '2rem' }}>
      <h1>Chất lượng tín hiệu</h1>
      <p>Chỉ đọc. không có dữ liệu</p>
      <p>chỉ số nội bộ, không phải EMQ của Meta</p>
    </main>
  );
}
