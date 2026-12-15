export function PortalHealthShare({ enabled, rejected7d }: { enabled: boolean; rejected7d: number }) {
  if (!enabled || rejected7d <= 0) return null;
  return <p>Ad bị từ chối 7 ngày: {rejected7d}.</p>;
}
