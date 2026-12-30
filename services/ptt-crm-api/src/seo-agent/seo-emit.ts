import { issueSuggestion } from '../seo-common/seo-uat-consolidated';

export type ItemKind = 'proposal' | 'alert' | 'report';
export type ItemSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface EmittedItem {
  kind: ItemKind;
  proposalType: string;
  severity: ItemSeverity;
  title: string;
  summary: string | null;
  payload: Record<string, unknown>;
  /** Alert dedupe key. Same site + workflow + fingerprint inside 24h is skipped. */
  fingerprint: string | null;
  /** Set on the draft so it points at the brief emitted in the same call. */
  parent?: 'brief';
}

export interface EmitContext {
  workflowCode: string;
  domain: string;
  previousScore: number | null;
  /** code|url keys already stored before this run. */
  knownCritical: string[];
}

const MEASUREMENT = new Set(['WF01', 'WF02', 'WF04', 'WF05', 'WF06', 'WF15']);

export function severityGroup(severity: string): 'critical' | 'warning' | 'info' {
  if (severity === 'critical') return 'critical';
  if (severity === 'high' || severity === 'medium') return 'warning';
  return 'info';
}

export function refPrefix(proposalType: string): string {
  if (proposalType === 'technical_fix') return 'tech';
  if (proposalType === 'content_brief') return 'brief';
  if (proposalType === 'content_draft') return 'content_draft';
  if (proposalType === 'internal_links') return 'links:run_';
  if (proposalType === 'keyword_cluster') return 'cluster';
  if (proposalType === 'schema_jsonld') return 'schema';
  if (proposalType === 'report') return 'report';
  if (proposalType === 'alert') return 'alert';
  return proposalType;
}

/** Maps a node output to the items section 5.1 allows. WF06 returns none. */
export function emitSeoItems(input: EmitContext, output: Record<string, unknown>): EmittedItem[] {
  const code = input.workflowCode.toUpperCase();
  const domain = input.domain || 'site';
  if (code === 'WF06') return [];
  if (code === 'WF01') return emitCrawl(domain, input, output);
  if (code === 'WF02') return emitPagespeed(domain, output);
  if (code === 'WF03') return [onpageItem(domain, output)];
  if (code === 'WF04') return emitGsc(domain, output);
  if (code === 'WF05') return emitGeo(domain, output);
  if (code === 'WF08') return [reportItem(domain, output)];
  if (code === 'WF09') return emitBudget(output);
  if (code === 'WF11') return emitBrief(domain, output);
  if (code === 'WF12') return [clusterItem(domain, output)];
  if (code === 'WF13') return [schemaItem(domain, output)];
  if (code === 'WF14') return [linksItem(domain, output)];
  if (code === 'WF15') return emitRanks(domain, output);
  if (MEASUREMENT.has(code)) return [];
  return [];
}

function issuesOf(output: Record<string, unknown>): Array<Record<string, unknown>> {
  const persist = output.persist as { issues?: Array<Record<string, unknown>> } | undefined;
  const raw = (output.issues as Array<Record<string, unknown>>) || persist?.issues || [];
  return raw;
}

function emitCrawl(domain: string, input: EmitContext, output: Record<string, unknown>): EmittedItem[] {
  const items: EmittedItem[] = [];
  if (output.skipped === 'sitemap_unreachable') {
    items.push({
      kind: 'alert',
      proposalType: 'alert',
      severity: 'high',
      title: `Sitemap không tới được ${domain}`,
      summary: 'sitemap_unreachable',
      fingerprint: `sitemap-unreachable|${domain}`,
      payload: { detail: 'sitemap_unreachable' },
    });
    return items;
  }
  const issues = issuesOf(output);
  const known = new Set(input.knownCritical);
  const freshCritical = issues.filter((issue) => {
    if (String(issue.severity) !== 'critical') return false;
    const key = `${issue.code}|${issue.url ?? ''}`;
    return issue.is_new === true || !known.has(key);
  });
  for (const issue of freshCritical) {
    items.push({
      kind: 'alert',
      proposalType: 'alert',
      severity: 'critical',
      title: `Vấn đề nghiêm trọng: ${issue.code}`,
      summary: String(issue.message || ''),
      fingerprint: `${issue.code}|${issue.url ?? ''}`,
      payload: { detail: String(issue.message || ''), urls: issue.url ? [String(issue.url)] : [] },
    });
  }
  const score = Number(output.score);
  if (input.previousScore != null && Number.isFinite(score)) {
    const drop = input.previousScore - score;
    if (drop >= 10) {
      items.push({
        kind: 'alert',
        proposalType: 'alert',
        severity: drop >= 25 ? 'critical' : 'high',
        title: `Điểm kỹ thuật giảm ${Math.round(drop)}`,
        summary: `${input.previousScore} → ${score}`,
        fingerprint: `score-drop|${domain}`,
        payload: { metric: 'technical_score', before: input.previousScore, after: score, delta_pct: null, detail: `Điểm giảm ${drop}` },
      });
    }
  }
  const groups = new Map<string, { code: string; severity: ItemSeverity; count: number; urls: string[]; suggestion: string }>();
  for (const issue of issues) {
    const severity = String(issue.severity);
    if (severity !== 'critical' && severity !== 'high') continue;
    const code = String(issue.code || '');
    const bucket = groups.get(code) || { code, severity: severity as ItemSeverity, count: 0, urls: [], suggestion: '' };
    bucket.count += 1;
    if (issue.url) bucket.urls.push(String(issue.url));
    if (!bucket.suggestion) bucket.suggestion = issueSuggestion(code, issue.suggestion != null ? String(issue.suggestion) : '');
    if (severity === 'critical') bucket.severity = 'critical';
    groups.set(code, bucket);
  }
  if (groups.size) {
    const worst: ItemSeverity = [...groups.values()].some((group) => group.severity === 'critical') ? 'critical' : 'high';
    items.push({
      kind: 'proposal',
      proposalType: 'technical_fix',
      severity: worst,
      title: `Sửa kỹ thuật ${domain}`,
      summary: `${groups.size} nhóm vấn đề`,
      fingerprint: null,
      payload: {
        issue_groups: [...groups.values()].map((group) => ({
          code: group.code,
          severity: group.severity,
          count: group.count,
          sample_urls: group.urls.slice(0, 5),
          urls: group.urls,
          suggestion: issueSuggestion(group.code, group.suggestion),
        })),
      },
    });
  }
  return items;
}

function emitPagespeed(domain: string, output: Record<string, unknown>): EmittedItem[] {
  const rows = ((output.persist as { rows?: Array<Record<string, unknown>> })?.rows) || [];
  const breaches = rows.filter((row) => {
    const lcp = Number(row.lcpMs ?? row.lcp_ms);
    const inp = Number(row.inpMs ?? row.inp_ms);
    const cls = Number(row.cls);
    const perf = Number(row.perfScore ?? row.perf_score);
    return (Number.isFinite(lcp) && lcp > 4000) || (Number.isFinite(inp) && inp > 500) || (Number.isFinite(cls) && cls > 0.25) || (Number.isFinite(perf) && perf < 50);
  });
  if (!breaches.length) return [];
  const worst = breaches.some((row) => Number(row.lcpMs ?? row.lcp_ms) > 8000 || Number(row.perfScore ?? row.perf_score) < 25);
  return [{
    kind: 'alert',
    proposalType: 'alert',
    severity: worst ? 'critical' : 'high',
    title: `CWV vượt ngưỡng ${domain}`,
    summary: `${breaches.length} URL`,
    fingerprint: `cwv|${domain}`,
    payload: { urls: breaches.map((row) => String(row.url || '')), detail: 'LCP > 4000ms, INP > 500ms, CLS > 0.25 hoặc lab perf < 50' },
  }];
}

function onpageItem(domain: string, output: Record<string, unknown>): EmittedItem {
  const issues = issuesOf(output);
  const severity: ItemSeverity = issues.some((issue) => issue.severity === 'critical')
    ? 'critical'
    : issues.some((issue) => issue.severity === 'high')
      ? 'high'
      : issues.length
        ? 'medium'
        : 'low';
  return {
    kind: 'proposal',
    proposalType: 'onpage',
    severity,
    title: `On-page ${domain}`,
    summary: `${issues.length} gợi ý`,
    fingerprint: null,
    payload: { pages: Array.isArray(output.pages) && output.pages.length ? output.pages : [{ url: String((issues[0]?.url as string) || output.url || ''), issues }] },
  };
}

function emitGsc(domain: string, output: Record<string, unknown>): EmittedItem[] {
  const items: EmittedItem[] = [];
  if (output.skipped === 'gsc_property_not_verified') {
    items.push({
      kind: 'alert',
      proposalType: 'alert',
      severity: 'high',
      title: `GSC chưa xác minh ${domain}`,
      summary: 'gsc_property_not_verified',
      fingerprint: `gsc-property|${domain}`,
      payload: { detail: 'gsc_property_not_verified' },
    });
    return items;
  }
  const drop = output.clickDrop as { deltaPct?: number } | null | undefined;
  if (drop) {
    const delta = Number(drop.deltaPct ?? 0);
    items.push({
      kind: 'alert',
      proposalType: 'alert',
      severity: delta <= -50 ? 'critical' : 'high',
      title: `Click GSC giảm ${domain}`,
      summary: `${delta}%`,
      fingerprint: `gsc-drop|${domain}`,
      payload: { metric: 'clicks', delta_pct: delta, detail: 'Click giảm so với 28 ngày trước' },
    });
  }
  const cannibal = output.cannibalization as { queries?: string[] } | undefined;
  if (cannibal?.queries?.length) {
    items.push({
      kind: 'alert',
      proposalType: 'alert',
      severity: 'medium',
      title: `Cannibalization ${domain}`,
      summary: `${cannibal.queries.length} query`,
      fingerprint: `gsc-cannibal|${domain}`,
      payload: { detail: cannibal.queries.slice(0, 20).join(', ') },
    });
  }
  return items;
}

function emitGeo(domain: string, output: Record<string, unknown>): EmittedItem[] {
  const items: EmittedItem[] = [];
  if (output.capReached === true) {
    items.push({
      kind: 'alert',
      proposalType: 'alert',
      severity: 'high',
      title: `GEO chạm trần ${domain}`,
      summary: 'waiting_budget',
      fingerprint: `geo-cap|${domain}`,
      payload: { detail: 'waiting_budget: geo' },
    });
  }
  const negative = Number(output.negativeCount ?? 0);
  if (negative >= 3 || output.negativeSpike === true) {
    items.push({
      kind: 'alert',
      proposalType: 'alert',
      severity: negative >= 5 ? 'critical' : 'high',
      title: `Sentiment GEO tiêu cực ${domain}`,
      summary: `${negative} câu`,
      fingerprint: `geo-sentiment|${domain}`,
      payload: { detail: 'Negative sentiment spike', metric: 'sentiment' },
    });
  }
  return items;
}

function reportItem(domain: string, output: Record<string, unknown>): EmittedItem {
  const critical = Number(output.criticalCount ?? 0);
  return {
    kind: 'report',
    proposalType: 'report',
    severity: critical > 0 ? 'high' : 'info',
    title: String(output.seo_approval_title || output.title || `Báo cáo tuần ${domain}`),
    summary: null,
    fingerprint: null,
    payload: { report_id: output.report_id ?? null },
  };
}

function emitBudget(output: Record<string, unknown>): EmittedItem[] {
  if (output.waitingBudget === true) {
    return [{
      kind: 'alert',
      proposalType: 'alert',
      severity: 'high',
      title: `waiting_budget: ${output.provider || 'provider'}`,
      summary: 'Chạy bị chặn vì trần',
      fingerprint: `budget-wait|${output.provider || 'all'}`,
      payload: { detail: `waiting_budget: ${output.provider || 'provider'}` },
    }];
  }
  return [{
    kind: 'alert',
    proposalType: 'alert',
    severity: 'medium',
    title: `Ngân sách đạt 80% ${output.provider || ''}`.trim(),
    summary: '80%',
    fingerprint: `budget-80|${output.provider || 'all'}`,
    payload: { detail: '80% of cap', metric: 'budget' },
  }];
}

function emitBrief(domain: string, output: Record<string, unknown>): EmittedItem[] {
  const keyword = String(output.targetKeyword || domain);
  return [
    {
      kind: 'proposal',
      proposalType: 'content_brief',
      severity: 'medium',
      title: `Brief: ${keyword}`,
      summary: 'Chưa đăng',
      fingerprint: null,
      payload: {
        cluster: { label: keyword, main_keyword: keyword },
        outline: Array.isArray((output.brief as { outline?: unknown })?.outline) ? (output.brief as { outline: unknown[] }).outline : [],
        faq: Array.isArray((output.brief as { faq?: unknown })?.faq) ? (output.brief as { faq: unknown[] }).faq : [],
      },
    },
    {
      kind: 'proposal',
      proposalType: 'content_draft',
      severity: 'low',
      title: `Bản nháp: ${keyword}`,
      summary: 'Cần xác minh',
      fingerprint: null,
      parent: 'brief',
      payload: { title: keyword, draft_md: String(output.draftMd || ''), word_count: String(output.draftMd || '').split(/\s+/).filter(Boolean).length },
    },
  ];
}

function clusterItem(domain: string, output: Record<string, unknown>): EmittedItem {
  const clusters = (output.clusters as Array<Record<string, unknown>>) || [];
  const volume = clusters.reduce((sum, cluster) => sum + Number(cluster.totalVolume || cluster.total_volume || 0), 0);
  return {
    kind: 'proposal',
    proposalType: 'keyword_cluster',
    severity: volume >= 1000 ? 'high' : 'medium',
    title: `Cụm từ khoá ${domain}`,
    summary: `${clusters.length} cụm`,
    fingerprint: null,
    payload: { clusters },
  };
}

function schemaItem(domain: string, output: Record<string, unknown>): EmittedItem {
  const proposals = (output.proposals as Array<Record<string, unknown>>) || [];
  const invalid = proposals.some((proposal) => proposal.valid === false || proposal.status === 'invalid');
  return {
    kind: 'proposal',
    proposalType: 'schema_jsonld',
    severity: invalid ? 'medium' : 'low',
    title: `Schema ${domain}`,
    summary: `${proposals.length} schema`,
    fingerprint: null,
    payload: { schema_type: proposals[0]?.schemaType ?? null, jsonld: proposals[0]?.jsonld ?? {} },
  };
}

function linksItem(domain: string, output: Record<string, unknown>): EmittedItem {
  const suggestions = (output.suggestions as unknown[]) || (output.persist as { suggestions?: unknown[] })?.suggestions || [];
  return {
    kind: 'proposal',
    proposalType: 'internal_links',
    severity: suggestions.length > 10 ? 'medium' : 'low',
    title: `Link nội bộ ${domain}`,
    summary: `${suggestions.length} gợi ý`,
    fingerprint: null,
    payload: {
      suggestion_total: suggestions.length,
      orphan_count: new Set((suggestions as Array<{ orphanUrl?: string; targetUrl?: string }>).map((item) => item.orphanUrl || item.targetUrl || '')).size,
    },
  };
}

function emitRanks(domain: string, output: Record<string, unknown>): EmittedItem[] {
  const rows = (output.rows as Array<Record<string, unknown>>) || [];
  const left = rows.filter((row) => {
    const previous = Number(row.previous);
    const rank = row.rank == null ? null : Number(row.rank);
    return Number.isFinite(previous) && previous <= 10 && (rank == null || rank > 10);
  });
  if (!left.length) return [];
  const fromTop3 = left.some((row) => Number(row.previous) <= 3);
  return [{
    kind: 'alert',
    proposalType: 'alert',
    severity: fromTop3 ? 'high' : 'medium',
    title: `Từ khoá rời top 10 ${domain}`,
    summary: left.map((row) => String(row.keyword)).join(', '),
    fingerprint: `rank-drop|${domain}`,
    payload: { detail: 'Rời top 10', urls: left.map((row) => String(row.keyword)) },
  }];
}
