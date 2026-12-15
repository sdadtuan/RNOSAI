'use client';

import { metaBrandKbEnabled } from '@/lib/meta/flags';

export default function MetaBrandKbPage() {
  if (!metaBrandKbEnabled()) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Brand Kit và Knowledge Base đang tắt.</p>
      </main>
    );
  }
  return (
    <main style={{ padding: '2rem' }}>
      <h1>Knowledge Base</h1>
      <p>Nhập nguồn. Người duyệt phải khác người tạo và có kb_source:approve.</p>
    </main>
  );
}
