import { BadRequestException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { SeoAgentService } from './seo-agent.service';
import { SeoImportBundle } from './seo-excel';
import { parseSeoWorkbook } from './seo-excel';
import { requireOnboardingProject } from './seo-onboarding.util';

const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function bundle(overrides: Partial<SeoImportBundle> = {}): SeoImportBundle {
  return {
    customerId: '42',
    customerName: 'PTT Store',
    clientId: CLIENT,
    projectId: null,
    projectName: 'PTT Store',
    domain: 'pttstore.com',
    baseUrl: 'https://pttstore.com',
    sitemapUrl: null,
    gscProperty: null,
    industry: 'spa',
    language: 'vi',
    market: 'VN',
    competitors: [],
    seeds: [],
    brandNames: ['PTT'],
    entity: {
      orgType: 'Organization',
      legalName: 'PTT',
      alternateNames: [],
      logoUrl: null,
      sameAs: [],
      addressCountry: 'VN',
      faq: [],
      faqPageUrl: null,
    },
    tracked: [],
    prompts: [],
    workflows: [],
    instantiateWorkflows: false,
    ...overrides,
  };
}

describe('onboarding project is required', () => {
  const scope = { restricted: false, allowedClientIds: [] as string[] };

  function harness() {
    const saved: SeoImportBundle[] = [];
    const saveOnboarding = jest.fn(async (bundle: SeoImportBundle) => {
      saved.push(bundle);
      return { siteId: 'site-1', projectId: 'site-1', workflowIds: [] as string[] };
    });
    const repo = {
      resolveExistingClient: jest.fn(async () => CLIENT),
      saveOnboarding,
    };
    return { service: new SeoAgentService(repo as never), saveOnboarding, saved, repo };
  }

  it.each([
    ['empty string', { projectName: '' }],
    ['spaces', { projectName: '   ' }],
    ['missing name', { projectName: undefined }],
    ['only a domain', { projectName: '' }],
  ])('returns 400 project_required for %s', async (_label, overrides) => {
    const { service, saveOnboarding, repo } = harness();
    const input = bundle(overrides);
    if (_label === 'missing name') delete (input as { projectName?: string }).projectName;
    await expect(service.onboard(input, scope, null, null)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.onboard(input, scope, null, null)).rejects.toMatchObject({
      response: { error: 'project_required' },
      status: 400,
    });
    expect(saveOnboarding).not.toHaveBeenCalled();
    expect(repo.resolveExistingClient).not.toHaveBeenCalled();
    expect(input.domain).toBe('pttstore.com');
  });

  it('accepts a new project name and does not substitute the domain', async () => {
    const { service, saved } = harness();
    const result = await service.onboard(bundle({ projectName: '  Spa Hà Nội  ' }), scope, null, null);
    expect(result?.siteId).toBe('site-1');
    expect(saved[0]).toEqual(expect.objectContaining({ projectName: 'Spa Hà Nội', domain: 'pttstore.com', seoProjectId: null }));
    expect(saved[0].projectName).not.toBe(saved[0].domain);
  });

  it('accepts an existing seo project id when the typed name is blank', async () => {
    const { service, saved } = harness();
    const result = await service.onboard(bundle({ projectName: '   ', seoProjectId: '15' }), scope, null, null);
    expect(result?.status).toBe('draft');
    expect(saved[0]).toEqual(expect.objectContaining({ projectName: '', seoProjectId: '15' }));
    expect(saved[0].projectName).not.toBe(saved[0].domain);
  });

  it('keeps a name the user typed even when it equals the domain', () => {
    expect(requireOnboardingProject({ projectName: 'pttstore.com', seoProjectId: null })).toEqual({
      projectName: 'pttstore.com',
      seoProjectId: null,
    });
  });

  it('does not copy the domain into projectName when the Excel project cell is blank', async () => {
    const workbook = new ExcelJS.Workbook();
    const site = workbook.addWorksheet('Khách hàng & Dự án');
    site.addRow(['title']);
    site.addRow(['note']);
    site.addRow(['customer_id (CRM)', 'du_an', 'domain', 'base_url']);
    site.addRow(['42', '', 'pttstore.com', 'https://pttstore.com']);
    const blank = await parseSeoWorkbook(Buffer.from(await workbook.xlsx.writeBuffer()));
    // Multi-site parser: a blank du_an is a row error, never a domain fallback.
    expect(blank.bundle).toBeNull();
    expect(blank.errors.some((error) => error.field === 'du_an')).toBe(true);
    site.getRow(4).getCell(2).value = 'Spa';
    const named = await parseSeoWorkbook(Buffer.from(await workbook.xlsx.writeBuffer()));
    expect(named.errors.some((error) => error.field === 'du_an')).toBe(false);
  });
});
