import { parseSeoImport } from './seo-excel-import';
export { buildImportTemplate, buildSeoExport } from './seo-excel-build';
export type { ExportTables } from './seo-excel-build';

export interface ImportError {
  sheet: string;
  row: number;
  field: string;
  message: string;
}

export interface SeoImportBundle {
  customerId: string;
  customerName: string;
  clientId: string | null;
  projectId: string | null;
  projectName: string;
  domain: string;
  baseUrl: string;
  sitemapUrl: string | null;
  gscProperty: string | null;
  industry: string | null;
  urlPattern?: string | null;
  language: string;
  market: string;
  competitors: Array<{ name: string; domain: string; aliases: string[] }>;
  seeds: Array<{ industry: string | null; keyword: string; source: string; active: boolean }>;
  brandNames: string[];
  entity: {
    orgType: string;
    legalName: string;
    alternateNames: string[];
    logoUrl: string | null;
    sameAs: string[];
    addressCountry: string;
    faq: Array<{ q: string; a: string }>;
    faqPageUrl: string | null;
  };
  tracked: Array<{
    keyword: string;
    targetUrl: string | null;
    locationCode: number;
    languageCode: string;
    device: 'desktop' | 'mobile';
    depth: number;
    priority: number;
    active: boolean;
  }>;
  prompts: Array<{ industry: string | null; intent: string | null; promptText: string; priority: number }>;
  workflows: string[];
  caps?: Array<{ provider: string; dailyCapUsd: number; enabled: boolean }>;
  projectKind?: string | null;
  /** SERIAL id from seo_aeo.seo_projects. Not the spend-scope project_id UUID. */
  seoProjectId?: string | null;
  /** Existing SEO Agent site. When set, onboarding updates this site instead of inserting another website. */
  siteId?: string | null;
  confirmDomainChange?: boolean;
  channel?: 'crm' | 'pdf' | null;
  instantiateWorkflows?: boolean;
  aiDailyCapUsd?: number | null;
  dataforseoDailyCapUsd?: number | null;
}

export async function parseSeoWorkbook(buffer: Buffer): Promise<{ errors: ImportError[]; bundle: SeoImportBundle | null }> {
  const parsed = await parseSeoImport(buffer);
  if (parsed.errors.length || !parsed.bundles[0]) return { errors: parsed.errors, bundle: null };
  return { errors: [], bundle: parsed.bundles[0] };
}
