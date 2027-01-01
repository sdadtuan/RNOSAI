/** Rows a node asks the results repository to store. Behaviour of the node stays in seo-nodes.ts. */

export interface PersistIssue {
  url: string | null;
  category: string;
  code: string;
  severity: string;
  message: string;
  suggestion: string | null;
  source: string;
  status: string;
}

export interface PersistPage {
  url: string;
  statusCode: number | null;
  indexable: boolean | null;
  canonical: string | null;
  title: string | null;
  metaDesc: string | null;
  h1: string | null;
  h1Count: number | null;
  wordCount: number | null;
  inlinks: number;
  isOrphan: boolean;
  textExcerpt: string | null;
  contentHash: string | null;
  schemaTypes: string[];
  hreflang: Array<{ lang: string; href: string }>;
  redirectTo: string | null;
  fetchError: string | null;
}

export interface PersistAudit {
  score: number | null;
  pagesChecked: number;
  summary: Record<string, unknown>;
  issues: PersistIssue[];
}

export type SeoPersist =
  | ({
      kind: 'crawl';
      pages: PersistPage[];
      https?: Array<{ url: string; https: boolean | null; redirectTo: string | null }>;
      contentStats?: Array<{
        url: string;
        h2Count: number;
        imageCount: number;
        imagesMissingAlt: number;
        internalLinks: number;
        externalLinks: number;
        faqCount: number;
        titleLength: number;
        metaDescLength: number;
        wordCount: number;
        schemaTypes: string[];
        pageType: string;
        qualityScore: number;
      }>;
    } & PersistAudit)
  | ({ kind: 'geo_onsite' } & PersistAudit)
  | {
      kind: 'page_metrics';
      rows: Array<{
        url: string;
        strategy: string;
        perfScore: number | null;
        lcpMs: number | null;
        inpMs: number | null;
        cls: number | null;
        cruxLcp: number | null;
        cruxInp: number | null;
        cruxCls: number | null;
        cruxAvailable: boolean;
      }>;
    }
  | {
      kind: 'gsc';
      daily: Array<{ day: string; clicks: number; impressions: number; ctr: number | null; position: number | null }>;
      queries: Array<{
        windowStart: string;
        windowEnd: string;
        query: string;
        page: string;
        clicks: number;
        impressions: number;
        ctr: number | null;
        position: number | null;
      }>;
    }
  | {
      kind: 'geo_results';
      rows: Array<{
        promptId: string | null;
        engine: string;
        brandMentioned: boolean | null;
        brandPosition: number | null;
        ownDomainCited: boolean | null;
        citationUrls: string[];
        citationDomains: string[];
        citationTitles: string[];
        competitorsMentioned: string[];
        answerExcerpt: string | null;
        sentiment: string | null;
        webSearchUsed: boolean;
        error: string | null;
        estCostUsd: number | null;
      }>;
    }
  | {
      kind: 'keywords';
      metrics: Array<{
        keyword: string;
        locationCode: number;
        languageCode: string;
        searchVolume: number | null;
        keywordDifficulty: number | null;
      }>;
      embeddings: Array<{ kind: 'keyword' | 'page'; refKey: string; model: string; dims: number; embedding: number[]; contentHash: string | null }>;
      clusters: Array<{
        clusterKey: string;
        label: string;
        intent: string | null;
        mainKeyword: string;
        keywordCount: number;
        keywords: unknown;
        totalVolume: number | null;
        targetUrl: string | null;
        action: string | null;
        priorityScore: number | null;
        method: string | null;
      }>;
    }
  | {
      kind: 'ranks';
      rows: Array<{
        keyword: string;
        checkDate: string;
        rankAbsolute: number | null;
        foundUrl: string | null;
        costUsd: number | null;
        device: string | null;
        targetMatch: boolean | null;
        top10: unknown[];
        serpFeatures: string[];
        depthUsed?: number | null;
      }>;
    }
  | { kind: 'onpage'; issues: PersistIssue[] }
  | {
      kind: 'schema';
      proposals: Array<{ schemaType: string; jsonld: Record<string, unknown>; validation: Record<string, unknown>; reason: Record<string, unknown> }>;
    }
  | { kind: 'brief'; clusterId: string | null; brief: Record<string, unknown>; draftMd: string | null; serpSummary: Record<string, unknown> }
  | { kind: 'links'; suggestions: Array<{ targetUrl: string; sourceUrl: string; anchorText: string | null; relevance: number | null }> };

export const PERSISTED_NODE_TYPES = new Set([
  'seo_site_crawl',
  'seo_pagespeed',
  'seo_gsc_pull',
  'seo_geo_visibility',
  'seo_onpage_audit',
  'seo_geo_onsite',
  'seo_keyword_research',
  'seo_content_brief',
  'seo_schema_proposal',
  'seo_internal_links',
  'seo_rank_tracking',
]);
