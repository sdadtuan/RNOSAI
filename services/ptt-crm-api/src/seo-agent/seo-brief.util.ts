export interface ContentBriefDraft {
  targetKeyword: string;
  targetUrl: string | null;
  brief: Record<string, unknown>;
  draftMd: string;
  serpSnapshot: unknown;
  needsVerification: boolean;
}

function realLinksOnly(markdown: string, pages: string[]): string {
  const allowed = new Set(pages.map((url) => url.replace(/\/$/, '')));
  return markdown.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (full, label: string, href: string) => {
    if (allowed.has(href.replace(/\/$/, ''))) return full;
    return `${label} [CẦN XÁC MINH]`;
  });
}

export function normalizeContentBrief(input: {
  targetKeyword: string;
  targetUrl?: string | null;
  raw: unknown;
  knownPages: string[];
  serpSnapshot: unknown;
}): ContentBriefDraft {
  const record = (input.raw && typeof input.raw === 'object') ? input.raw as Record<string, unknown> : {};
  const brief = (record.brief && typeof record.brief === 'object') ? record.brief as Record<string, unknown> : {};
  let draft = String(record.draft_md ?? record.draftMd ?? '').trim();
  if (!draft) draft = `# ${input.targetKeyword}\n\n[CẦN XÁC MINH]`;
  draft = realLinksOnly(draft, input.knownPages);
  if (!draft.includes('[CẦN XÁC MINH]')) draft = `${draft}\n\n[CẦN XÁC MINH]`;
  const links = Array.isArray(brief.internal_links) ? brief.internal_links : [];
  const allowed = new Set(input.knownPages.map((url) => url.replace(/\/$/, '')));
  brief.internal_links = links.filter((link) => {
    const url = typeof link === 'string' ? link : String((link as { url?: string })?.url ?? '');
    return allowed.has(url.replace(/\/$/, ''));
  });
  return {
    targetKeyword: input.targetKeyword,
    targetUrl: input.targetUrl ?? null,
    brief,
    draftMd: draft,
    serpSnapshot: input.serpSnapshot,
    needsVerification: true,
  };
}
