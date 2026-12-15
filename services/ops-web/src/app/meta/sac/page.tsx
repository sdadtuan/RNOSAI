'use client';

import { metaSacAuditEnabled } from '@/lib/meta/flags';

export default function MetaSacPage() {
  if (!metaSacAuditEnabled()) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Khai báo Special Ad Categories đang tắt.</p>
      </main>
    );
  }
  return (
    <main style={{ padding: '2rem' }}>
      <h1>Khai báo SAC</h1>
      <p>Người khai không tự duyệt. Quốc gia nhà quảng cáo chưa biết thì cần người xác nhận.</p>
    </main>
  );
}
