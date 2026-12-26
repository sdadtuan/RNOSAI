import {
  canViewSeoAeo,
  canViewSeoAuthority,
  canViewSeoAutomations,
  canViewSeoBi,
  canViewSeoCms,
  canViewSeoContent,
  canViewSeoExperiments,
  canViewSeoFreshness,
  canViewSeoGateA,
  canViewSeoGovernance,
  canViewSeoHub,
  canViewSeoRanks,
  canViewSeoReports,
  canViewSeoResearch,
  canViewSeoStrategy,
  canViewSeoTechnical,
} from '@/lib/seo/caps';
import {
  seoAeoEnabled,
  seoAuthorityEnabled,
  seoAutomationsEnabled,
  seoBiEnabled,
  seoCmsEnabled,
  seoContentEnabled,
  seoExperimentsEnabled,
  seoFreshnessEnabled,
  seoGateAEnabled,
  seoGovernanceEnabled,
  seoHubEnabled,
  seoRanksEnabled,
  seoReportsEnabled,
  seoResearchEnabled,
  seoStrategyEnabled,
  seoTechnicalEnabled,
} from '@/lib/seo/flags';
import type { StoredStaffUser } from '@/lib/auth';
import {
  buildSeoWorkspaceNavGroups,
  flattenSeoWorkspaceLinks,
  type SeoWorkspaceNavGroup,
  type SeoWorkspaceNavLink,
} from '@/lib/seo-uat-batch5-5';

export type ModuleNavLink = {
  href: string;
  label: string;
};

function canSeeSeoHref(user: StoredStaffUser | null, href: string): boolean {
  if (href === '/seo/hub' || href === '/seo/clients' || href === '/seo/agent') return true;
  if (href === '/seo/research') return seoResearchEnabled() && canViewSeoResearch(user);
  if (href === '/seo/content') return seoContentEnabled() && canViewSeoContent(user);
  if (href === '/seo/technical') return seoTechnicalEnabled() && canViewSeoTechnical(user);
  if (href === '/seo/reports') return seoReportsEnabled() && canViewSeoReports(user);
  if (href === '/seo/strategy') return seoStrategyEnabled() && canViewSeoStrategy(user);
  if (href === '/seo/governance') return seoGovernanceEnabled() && canViewSeoGovernance(user);
  if (href === '/seo/aeo') return seoAeoEnabled() && canViewSeoAeo(user);
  if (href === '/seo/authority') return seoAuthorityEnabled() && canViewSeoAuthority(user);
  if (href === '/seo/ranks') return seoRanksEnabled() && canViewSeoRanks(user);
  if (href === '/seo/automations') return seoAutomationsEnabled() && canViewSeoAutomations(user);
  if (href === '/seo/freshness') return seoFreshnessEnabled() && canViewSeoFreshness(user);
  if (href === '/seo/experiments') return seoExperimentsEnabled() && canViewSeoExperiments(user);
  if (href === '/seo/bi') return seoBiEnabled() && canViewSeoBi(user);
  if (href === '/seo/cms') return seoCmsEnabled() && canViewSeoCms(user);
  if (href === '/seo/gate-a') return seoGateAEnabled() && canViewSeoGateA(user);
  return false;
}

export function buildSeoWorkspaceNav(user: StoredStaffUser | null): SeoWorkspaceNavGroup[] {
  if (!seoHubEnabled() || !canViewSeoHub(user)) return [];
  return buildSeoWorkspaceNavGroups()
    .map((group) => ({
      ...group,
      links: group.links.filter((link) => canSeeSeoHref(user, link.href)),
    }))
    .filter((group) => group.links.length > 0);
}

export function buildSeoModuleLinks(user: StoredStaffUser | null): ModuleNavLink[] {
  return flattenSeoWorkspaceLinks(buildSeoWorkspaceNav(user)).map((link: SeoWorkspaceNavLink) => ({
    href: link.href,
    label: link.label,
  }));
}
