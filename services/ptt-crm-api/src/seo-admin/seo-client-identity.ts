export type SeoSettingsIdentity = {
  customer_id: number;
  domains: string[];
  markets: string[];
  industry: string;
  contract_tier: string;
};

export type SeoAgentSiteIdentity = {
  id?: string;
  customer_id: number;
  project_id: string | null;
  seo_project_id: number | null;
  project_name: string;
  domain: string;
  industry: string;
  market_code: string;
  active: boolean;
};

export type SeoProjectIdentity = {
  id: number;
  customer_id: number;
  name: string;
};

export type SeoClientIdentity = {
  customer_id: number;
  customer_name: string;
  domains: string[];
  markets: string[];
  industry: string;
  contract_tier: string;
  settings_ok: boolean;
};

function trimText(value: unknown): string {
  return String(value ?? '').trim();
}

function uniquePreserve(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = trimText(value);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function sitesForCustomer(sites: SeoAgentSiteIdentity[], customerId: number): SeoAgentSiteIdentity[] {
  return sites.filter((site) => Number(site.customer_id) === customerId);
}

function projectsForCustomer(projects: SeoProjectIdentity[], customerId: number): SeoProjectIdentity[] {
  return projects.filter((project) => Number(project.customer_id) === customerId);
}

function projectNameForCustomer(params: {
  customerId: number;
  sites: SeoAgentSiteIdentity[];
  projects: SeoProjectIdentity[];
}): string {
  const ownSites = sitesForCustomer(params.sites, params.customerId);
  const siteNames = uniquePreserve(ownSites.map((site) => site.project_name));
  if (siteNames.length > 0) return siteNames.join(', ');

  const ownProjects = projectsForCustomer(params.projects, params.customerId);
  const linkedIds = new Set(
    ownSites
      .map((site) => site.seo_project_id)
      .filter((id): id is number => id != null && Number.isFinite(id)),
  );
  const linkedProjects = ownProjects.filter((project) => linkedIds.has(project.id));
  const projectPool = linkedProjects.length > 0 ? linkedProjects : ownProjects;
  const projectNames = uniquePreserve(projectPool.map((project) => project.name));
  return projectNames[0] ?? '';
}

export function collectSeoCustomerIds(params: {
  settings: Array<{ customer_id: number }>;
  projects: Array<{ customer_id: number; id?: number; name?: string }>;
  sites: Array<{ customer_id: number; domain?: string | null }>;
}): number[] {
  const ids = new Set<number>();
  for (const row of params.settings) ids.add(Number(row.customer_id));
  for (const row of params.projects) ids.add(Number(row.customer_id));
  for (const row of params.sites) {
    if (trimText(row.domain)) ids.add(Number(row.customer_id));
  }
  return [...ids].filter((id) => Number.isFinite(id)).sort((a, b) => a - b);
}

export function resolveSeoClientIdentity(params: {
  customerId: number;
  settings: SeoSettingsIdentity | null;
  sites: SeoAgentSiteIdentity[];
  projects: SeoProjectIdentity[];
  crmName: string;
}): SeoClientIdentity {
  const customerId = Number(params.customerId);
  const ownSites = sitesForCustomer(params.sites, customerId).filter((site) => trimText(site.domain));
  const settingsDomains = uniquePreserve(params.settings?.domains ?? []);
  const siteDomains = uniquePreserve(ownSites.map((site) => site.domain));
  const hasAgentWebsite = ownSites.length > 0;
  const domains = hasAgentWebsite ? siteDomains : settingsDomains;
  const settingsIndustry = trimText(params.settings?.industry);
  const siteIndustry = uniquePreserve(ownSites.map((site) => site.industry))[0] ?? '';
  const industry = hasAgentWebsite ? siteIndustry || settingsIndustry : settingsIndustry;
  const settingsMarkets = uniquePreserve(params.settings?.markets ?? []);
  const siteMarkets = uniquePreserve(ownSites.map((site) => site.market_code));
  const markets = settingsMarkets.length > 0 ? settingsMarkets : siteMarkets;
  const projectName = projectNameForCustomer({
    customerId,
    sites: params.sites,
    projects: params.projects,
  });
  const customerName = projectName || trimText(params.crmName) || `SEO Client #${customerId}`;
  return {
    customer_id: customerId,
    customer_name: customerName,
    domains,
    markets,
    industry,
    contract_tier: trimText(params.settings?.contract_tier) || 'standard',
    settings_ok: domains.length > 0 || Boolean(industry),
  };
}
