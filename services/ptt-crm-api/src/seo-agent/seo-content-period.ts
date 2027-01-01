/** Period article plan and index status. Reads already-stored CRM values. */

export interface ContentPlanRow {
  plannedCount: number;
  approvalStatus: string;
  enteredBy: string;
  enteredAt: string;
  updatedBy: string;
  updatedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
}

export interface ContentArticleRow {
  id: number;
  title: string;
  url: string | null;
  published: boolean;
  indexed: boolean | null;
  indexDisplay: string;
}

export interface ContentPeriodReport {
  flagOn: boolean;
  period: string;
  plannedCount: number | null;
  plannedReason: string | null;
  publishedCount: number | null;
  publishedReason: string | null;
  indexedCount: number | null;
  indexedReason: string | null;
  articlesWithoutIndexData: number | null;
  articles: ContentArticleRow[];
  audit: Array<Record<string, unknown>>;
  auditReason: string | null;
  plan: ContentPlanRow | null;
  manualLabel: string | null;
}

const INDEX_MISSING = 'Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.';

export function publishedArticleUrl(input: { publishedUrl: string | null; slug: string; baseUrl: string | null }): string | null {
  const stored = (input.publishedUrl || '').trim();
  if (stored) return stored;
  const slug = (input.slug || '').trim();
  if (/^https?:\/\//i.test(slug)) return slug;
  const base = (input.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base || !slug) return null;
  return `${base}/${slug.replace(/^\/+/, '')}`;
}

export function articleIndexStatus(inspection: { indexed: boolean; coverageState: string | null; inspectedAt: string } | null): {
  indexed: boolean | null;
  display: string;
  coverageState: string | null;
} {
  if (!inspection) return { indexed: null, display: INDEX_MISSING, coverageState: null };
  return {
    indexed: inspection.indexed,
    display: inspection.indexed ? 'Đã index' : 'Chưa index',
    coverageState: inspection.coverageState,
  };
}

export function buildContentPeriodReport(input: {
  flagOn: boolean;
  period: string;
  plan: ContentPlanRow | null;
  articles: ContentArticleRow[] | null;
  audit?: Array<Record<string, unknown>> | null;
  auditReason?: string | null;
}): ContentPeriodReport {
  if (!input.flagOn) {
    return {
      flagOn: false,
      period: input.period,
      plannedCount: null,
      plannedReason: 'Chưa có dữ liệu. Lý do: cờ audit nội dung đang tắt.',
      publishedCount: null,
      publishedReason: 'Chưa có dữ liệu. Lý do: cờ audit nội dung đang tắt.',
      indexedCount: null,
      indexedReason: 'Chưa có dữ liệu. Lý do: cờ audit nội dung đang tắt.',
      articlesWithoutIndexData: null,
      articles: [],
      audit: [],
      auditReason: 'Chưa có dữ liệu. Lý do: cờ audit nội dung đang tắt.',
      plan: null,
      manualLabel: null,
    };
  }
  const approved = input.plan?.approvalStatus === 'approved';
  const articles = input.articles;
  const missingIndex = articles?.filter((row) => row.indexed == null).length ?? null;
  const indexedKnown = articles?.filter((row) => row.indexed === true).length ?? null;
  return {
    flagOn: true,
    period: input.period,
    plannedCount: approved ? input.plan!.plannedCount : null,
    plannedReason: approved
      ? null
      : input.plan
        ? 'Chưa có dữ liệu. Lý do: kế hoạch chưa được CEO/MKL duyệt.'
        : 'Chưa có dữ liệu. Lý do: chưa nhập kế hoạch số bài.',
    publishedCount: articles == null ? null : articles.filter((row) => row.published).length,
    publishedReason: articles == null ? 'Chưa có dữ liệu. Lý do: chưa đọc được bài trong CRM.' : null,
    indexedCount: articles == null ? null : (missingIndex === articles.length && articles.length > 0 ? null : indexedKnown),
    indexedReason: articles == null
      ? 'Chưa có dữ liệu. Lý do: chưa đọc được bài trong CRM.'
      : missingIndex && missingIndex === articles.length && articles.length > 0
        ? INDEX_MISSING
        : missingIndex
          ? `${INDEX_MISSING} ${missingIndex} bài chưa có kết quả kiểm.`
          : null,
    articlesWithoutIndexData: missingIndex,
    articles: articles ?? [],
    audit: input.audit ?? [],
    auditReason: input.auditReason ?? (input.audit && input.audit.length ? null : 'Chưa có dữ liệu. Lý do: chưa crawl WF01 với audit nội dung.'),
    plan: input.plan,
    manualLabel: input.plan ? 'nhập tay' : null,
  };
}
