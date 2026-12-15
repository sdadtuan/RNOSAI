'use client';

function brandKbEnabled(): boolean {
  const raw = (process.env.NEXT_PUBLIC_PTT_META_AGENT_BRAND_KB_ENABLED ?? '0').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

export default function PortalKbPage() {
  if (!brandKbEnabled()) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Nguồn kiến thức đang tắt.</p>
      </main>
    );
  }
  return (
    <main style={{ padding: '2rem' }}>
      <h1>Nguồn của khách</h1>
      <p>Chỉ nguồn của khách này. Duyệt khi tenant bật và người duyệt khác người tạo.</p>
    </main>
  );
}
