export function seoDomainChangeWarning(input: {
  domainChanged: boolean;
  gscConnected: boolean;
  ga4Connected: boolean;
}): string | null {
  if (!input.domainChanged) return null;
  if (!input.gscConnected && !input.ga4Connected) return null;
  const sources = [input.gscConnected ? 'GSC' : '', input.ga4Connected ? 'GA4' : ''].filter(Boolean).join(' và ');
  return `Đổi domain có thể ảnh hưởng kết nối ${sources}. Kết nối hiện tại được giữ nguyên. Tiếp tục lưu?`;
}
