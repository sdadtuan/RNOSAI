'use client';

import { metaAccountHealthEnabled } from '@/lib/meta/flags';

export default function MetaAccountHealthPage() {
  if (!metaAccountHealthEnabled()) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Sức khoẻ tài khoản đang tắt.</p>
      </main>
    );
  }
  return (
    <main style={{ padding: '2rem' }}>
      <h1>Sức khoẻ tài khoản</h1>
      <p>Chỉ đọc. Không sửa thanh toán, admin hay xác minh.</p>
    </main>
  );
}
