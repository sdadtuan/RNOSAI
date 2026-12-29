export type SeoClientSiteDraft = {
  id: string;
  project_name: string;
  domain: string;
  industry: string;
};

export function changedSeoClientSiteFields(
  original: SeoClientSiteDraft | undefined,
  draft: SeoClientSiteDraft,
): { project_name?: string; domain?: string; industry?: string } | null {
  const next = {
    project_name: draft.project_name.trim(),
    domain: draft.domain.trim(),
    industry: draft.industry.trim(),
  };
  if (!original) return next;
  const patch: { project_name?: string; domain?: string; industry?: string } = {};
  if (next.project_name !== original.project_name.trim()) patch.project_name = next.project_name;
  if (next.domain !== original.domain.trim()) patch.domain = next.domain;
  if (next.industry !== original.industry.trim()) patch.industry = next.industry;
  return Object.keys(patch).length > 0 ? patch : null;
}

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
