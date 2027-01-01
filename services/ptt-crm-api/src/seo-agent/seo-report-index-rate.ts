/** GĐ1-B2 index rate for the monthly report. KPI 12 stays the indexed page count. */

export interface ReportIndexRateInput {
  indexed: number | null;
  inspected: number | null;
  sitemapXmlCount: number | null;
  kpi11: number | null;
}

export interface ReportIndexRate {
  rate: number | null;
  complete: boolean;
  label: string | null;
  reason: string | null;
  display: string;
}

const MISSING = 'Chưa có dữ liệu';

export function reportIndexRate(input: ReportIndexRateInput): ReportIndexRate {
  if (input.indexed == null || input.inspected == null) {
    return missing('chưa có kết quả URL Inspection trong kỳ');
  }
  const xml = input.sitemapXmlCount;
  const complete = xml != null && xml > 0 && input.inspected >= xml;
  if (complete) {
    if (input.kpi11 == null || input.kpi11 <= 0) return missing('chưa có KPI 11 từ Sitemaps API');
    const rate = input.indexed / input.kpi11;
    return {
      rate,
      complete: true,
      label: null,
      reason: null,
      display: formatRate(rate),
    };
  }
  if (input.inspected <= 0) return missing('chưa kiểm URL sitemap');
  const rate = input.indexed / input.inspected;
  const total = xml != null && xml > 0 ? xml : input.inspected;
  const label = `đã kiểm ${input.inspected}/${total} URL sitemap`;
  return {
    rate,
    complete: false,
    label,
    reason: null,
    display: `${formatRate(rate)} (${label})`,
  };
}

function missing(reason: string): ReportIndexRate {
  return {
    rate: null,
    complete: false,
    label: null,
    reason,
    display: `${MISSING}. Lý do: ${reason}.`,
  };
}

function formatRate(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}
