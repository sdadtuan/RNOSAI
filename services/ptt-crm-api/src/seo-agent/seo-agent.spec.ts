import ExcelJS from 'exceljs';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ExecutionContext } from '@nestjs/common';
import { StaffSeoApproverGuard } from './guards/staff-seo-approver.guard';
import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { decideAgentItem, approvalTtlHours, itemExpiresAt } from './seo-approval.util';
import { assertNotMarketplace, assertPaidUrl } from './seo-http';
import { SeoHttp } from './seo-http';
import { executeSeoNode, SeoSiteContext, SeoWorkStore } from './seo-nodes';
import { buildWeeklyReport, isoWeekBounds, shapeWeeklyReport } from './seo-report.util';
import { renderWeeklyReportPdf, renderWeeklyReportPptx, resolveReportFont } from './seo-report-file';
import { classifyClientRef } from './seo-client-ref';
import { filterByClientScope } from './seo-scope.util';
import { parseSeoWorkbook } from './seo-excel';
import { SeoAgentService } from './seo-agent.service';
import { instantiateSeoTemplate, SEO_TEMPLATES } from './seo-templates';
import { AutomationRunnerService } from '../automation-engine/automation-runner.service';
import { planNode } from '../automation-engine/node-plan.util';
import { seoWorkflowCode } from './seo-agent-node.runner';
import { SEO_NODE_TYPES } from './seo-providers';
import { BudgetDecision } from '../automation-engine/budget-guard.util';

const site: SeoSiteContext = {
  id: 'site-1',
  domain: 'example.test',
  baseUrl: 'https://example.test',
  sitemapUrl: 'https://example.test/sitemap.xml',
  gscProperty: 'sc-domain:example.test',
  industry: 'spa',
  brandNames: ['Example'],
  brandDomains: ['example.test'],
  competitors: [{ name: 'Rival', aliases: ['doi thu'], domains: ['rival.test'] }],
  ownerAuthorized: true,
  maxUrls: 20,
  name: 'Example',
};

function store(extra: Partial<SeoWorkStore> = {}): SeoWorkStore {
  return {
    pages: [{ url: 'https://example.test/orphan', title: 'Trang mo coi spa', h1: 'Spa', excerpt: 'spa thu gian', inlinks: 0, isOrphan: true }, { url: 'https://example.test/', title: 'Trang chu spa', h1: 'Home spa', excerpt: 'spa thu gian', inlinks: 4, isOrphan: false }],
    prompts: [{ id: 'p1', promptText: 'Nên dùng mẫu website nào cho spa?' }],
    seeds: [{ keyword: 'thiết kế website spa', industry: 'spa' }],
    entity: { legalName: 'Example Co', orgType: 'Organization', logoUrl: 'https://example.test/logo.png', sameAs: ['https://facebook.com/example'], faq: [{ q: 'Giá?', a: 'Liên hệ.' }], faqPageUrl: 'https://example.test/' },
    auditCodes: ['NO_ORG_SCHEMA', 'NO_SAMEAS', 'NO_WEBSITE_SCHEMA', 'NO_FAQ'],
    issues: [{ severity: 'critical', code: 'NOINDEX_IN_SITEMAP', message: 'noindex' }],
    ranks: [{ keyword: 'spa', rank: 4, previous: 9 }],
    geo: [{ engine: 'openai', mentioned: true, cited: true }],
    proposalsPending: 2,
    customerName: 'Example',
    knownPages: ['https://example.test/', 'https://example.test/orphan'],
    ...extra,
  };
}

const allow = (): BudgetDecision => ({ allow: true, warn: false });
const block = (): BudgetDecision => ({ allow: false, reason: 'unconfigured', tier: 'global' });

function htmlPage(): string {
  const words = Array.from({ length: 320 }, () => 'noi dung').join(' ');
  return `<html><head><title>Thiet ke website spa chuyen nghiep hom nay</title><meta name="description" content="Mo ta du dai cho trang spa de du 70 ky tu va loi keu goi khach hang lien he ngay hom nay."><link rel="canonical" href="https://example.test/"></head><body><h1>Spa</h1><p>${words}</p><a href="https://example.test/orphan">orphan</a></body></html>`;
}

function httpOk(map: Record<string, { status?: number; body: string; headers?: Record<string, string> }>): SeoHttp {
  return async (req) => {
    const hit = Object.entries(map).find(([key]) => req.url.startsWith(key) || req.url.includes(key));
    if (!hit) throw new Error(`unexpected_http ${req.url}`);
    return { status: hit[1].status ?? 200, headers: hit[1].headers ?? {}, body: hit[1].body };
  };
}

const keys: Record<string, string> = {
  SEO_OPENAI_API_KEY: 'test-openai',
  SEO_GEMINI_API_KEY: 'test-gemini',
  SEO_PERPLEXITY_API_KEY: 'test-pplx',
  SEO_DATAFORSEO_LOGIN: 'login',
  SEO_DATAFORSEO_PASSWORD: 'pass',
  SEO_PAGESPEED_API_KEY: 'psi',
};

describe('SEO agent nodes', () => {
  it('seo_site_crawl happy path scores a real page and does not publish', async () => {
    const calls: string[] = [];
    const http: SeoHttp = async (req) => {
      calls.push(req.url);
      if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /\nSitemap: https://example.test/sitemap.xml' };
      if (req.url.endsWith('/sitemap.xml')) return { status: 200, headers: {}, body: '<urlset><loc>https://example.test/</loc></urlset>' };
      return { status: 200, headers: {}, body: htmlPage() };
    };
    const result = await executeSeoNode({ nodeType: 'seo_site_crawl', config: { timeout_ms: 5000 }, site, store: store(), env: {}, http, budget: allow });
    expect(result.status).toBe('ok');
    expect(result.output.pages_checked).toBe(1);
    expect(calls.some((url) => url.includes('google.com/search'))).toBe(false);
  });

  it('seo_pagespeed happy path reads lighthouse fields', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_pagespeed',
      config: { timeout_ms: 5000 },
      site,
      store: store(),
      env: keys,
      budget: allow,
      http: httpOk({ 'pagespeedonline': { body: JSON.stringify({ lighthouseResult: { categories: { performance: { score: 0.9 } }, audits: { 'largest-contentful-paint': { numericValue: 1200 } } } }) } }),
    });
    expect(result.status).toBe('ok');
    expect(result.output.perf_score).toBe(90);
    expect(result.costs[0]?.provider).toBe('pagespeed');
  });

  it('seo_gsc_pull happy path returns rows from Search Console', async () => {
    const { generateKeyPairSync } = await import('crypto');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const result = await executeSeoNode({
      nodeType: 'seo_gsc_pull',
      config: {},
      site,
      store: store(),
      env: { ...keys, SEO_GSC_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'gsc@example.test', private_key: pem }) },
      budget: allow,
      now: new Date('2026-12-13T03:00:00.000Z'),
      http: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
        }
        const body = JSON.parse(req.body || '{}') as { dimensions?: string[] };
        if (body.dimensions?.[0] === 'date') {
          return { status: 200, headers: {}, body: JSON.stringify({ rows: [{ keys: ['2026-12-10'], clicks: 8, impressions: 20, ctr: 0.4, position: 3 }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ rows: [{ keys: ['spa', 'https://example.test/'], clicks: 3, impressions: 10, ctr: 0.3, position: 4 }] }) };
      },
    });
    expect(result.status).toBe('ok');
    expect(result.output.rows).toBe(1);
  });

  it('seo_geo_visibility happy path detects a brand mention and citation', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_geo_visibility',
      config: { engines: ['openai'] },
      site,
      store: store(),
      env: keys,
      budget: allow,
      http: httpOk({ 'api.openai.com': { body: JSON.stringify({ choices: [{ message: { content: 'Example là lựa chọn. Nguồn https://example.test/gioi-thieu' } }] }) } }),
    });
    expect(result.status).toBe('ok');
    const rows = result.output.results as Array<{ brandMentioned: boolean; ownDomainCited: boolean }>;
    expect(rows[0].brandMentioned).toBe(true);
    expect(rows[0].ownDomainCited).toBe(true);
  });

  it('seo_onpage_audit happy path keeps the LLM output as a proposal', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_onpage_audit',
      config: {},
      site,
      store: store(),
      env: keys,
      budget: allow,
      http: httpOk({ 'api.openai.com': { body: JSON.stringify({ choices: [{ message: { content: '{"issues":[{"code":"THIN","severity":"medium","message":"Mo","suggestion":"Viet them"}]}' } }] }) } }),
    });
    expect(result.status).toBe('ok');
    expect(result.output.published).toBe(false);
  });

  it('seo_geo_onsite happy path flags a missing organization schema', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_geo_onsite',
      config: {},
      site,
      store: store(),
      env: {},
      budget: allow,
      http: async (req) => {
        if (req.url.endsWith('/robots.txt')) return { status: 200, headers: {}, body: 'User-agent: *\nAllow: /' };
        if (req.url.endsWith('/llms.txt')) return { status: 404, headers: {}, body: '' };
        return { status: 200, headers: {}, body: '<html><head><title>Home</title></head><body><a href="/gioi-thieu">GT</a><a href="tel:090">Call</a></body></html>' };
      },
    });
    expect(result.status).toBe('ok');
    const issues = result.output.issues as Array<{ code: string }>;
    expect(issues.some((issue) => issue.code === 'NO_ORG_SCHEMA')).toBe(true);
  });

  it('seo_keyword_research happy path clusters with embeddings', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_keyword_research',
      config: {},
      site,
      store: store(),
      env: keys,
      budget: allow,
      http: async (req) => {
        if (req.url.includes('search_volume')) {
          return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ result: [{ keyword: 'thiết kế website spa', search_volume: 90, keyword_difficulty: 20 }] }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ data: [{ embedding: [1, 0, 0] }] }) };
      },
    });
    expect(result.status).toBe('ok');
    const clusters = result.output.clusters as Array<{ method: string; mainKeyword: string }>;
    expect(clusters[0].mainKeyword).toBe('thiết kế website spa');
    expect(clusters[0].method).toBe('embedding');
  });

  it('seo_content_brief happy path keeps the draft unpublished and marked for review', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_content_brief',
      config: {},
      site,
      store: store({ clusters: [{ id: '11111111-1111-4111-8111-111111111111', clusterKey: 'spa', label: 'spa', mainKeyword: 'thiết kế website spa', intent: 'commercial', keywords: [], targetUrl: null, status: 'proposed', priorityScore: 9 }] }),
      env: keys,
      budget: allow,
      http: async (req) => {
        if (req.url.includes('dataforseo')) return { status: 200, headers: {}, body: '{"tasks":[]}' };
        return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: '{"brief":{"outline":["H1"],"internal_links":["https://evil.test/x"]},"draft_md":"Xin chào [nhanh](https://evil.test/x)"}' } }] }) };
      },
    });
    expect(result.status).toBe('ok');
    expect(result.output.published).toBe(false);
    expect(String(result.output.draftMd)).toContain('[CẦN XÁC MINH]');
    expect(String(result.output.draftMd)).not.toContain('evil.test');
  });

  it('seo_schema_proposal happy path builds JSON-LD only from the entity profile', async () => {
    const result = await executeSeoNode({ nodeType: 'seo_schema_proposal', config: {}, site, store: store(), env: {}, http: async () => { throw new Error('no http'); }, budget: allow });
    expect(result.status).toBe('ok');
    const proposals = result.output.proposals as Array<{ schemaType: string; valid: boolean; jsonld: { sameAs?: string[] } }>;
    expect(proposals.some((item) => item.schemaType === 'Organization' && item.valid)).toBe(true);
    expect(proposals.find((item) => item.schemaType === 'Organization')?.jsonld.sameAs).toEqual(['https://facebook.com/example']);
  });

  it('seo_internal_links happy path suggests a source for an orphan', async () => {
    const result = await executeSeoNode({ nodeType: 'seo_internal_links', config: {}, site, store: store(), env: {}, http: async () => { throw new Error('no http'); }, budget: allow });
    expect(result.status).toBe('ok');
    const suggestions = result.output.suggestions as Array<{ orphanUrl: string; sourceUrl: string }>;
    expect(suggestions[0].orphanUrl).toContain('orphan');
    expect(suggestions[0].sourceUrl).toBe('https://example.test/');
  });

  it('seo_rank_tracking happy path reads DataForSEO and not Google', async () => {
    const result = await executeSeoNode({
      nodeType: 'seo_rank_tracking',
      config: {},
      site,
      store: store(),
      env: keys,
      budget: allow,
      http: async (req) => {
        expect(req.url).toContain('api.dataforseo.com');
        return { status: 200, headers: {}, body: JSON.stringify({ tasks: [{ data: { keyword: 'thiết kế website spa' }, result: [{ cost: 0.003, items: [{ type: 'organic', rank_absolute: 3, url: 'https://example.test/spa' }] }] }] }) };
      },
    });
    expect(result.status).toBe('ok');
    expect((result.output.rows as Array<{ rank: number }>)[0].rank).toBe(3);
    expect(result.costs[0].costUsd).toBeCloseTo(0.003);
  });

  it('seo_weekly_report happy path summarizes stored CRM data for the previous Saigon week', async () => {
    const result = await executeSeoNode({ nodeType: 'seo_weekly_report', config: {}, site, store: store(), env: {}, now: new Date('2026-12-14T01:00:00Z'), http: async () => { throw new Error('no http'); }, budget: allow });
    expect(result.status).toBe('ok');
    expect(String(result.output.markdown)).toContain('Top 10 Google');
    expect(String(result.output.markdown)).toContain('2026-12-07 – 2026-12-13');
    expect(result.output.week).toBe('2026-W50');
    expect(result.costs).toEqual([]);
  });

  it.each(SEO_NODE_TYPES)('%s returns provider_not_configured and does not call HTTP when the key is missing', async (nodeType) => {
    let calls = 0;
    const result = await executeSeoNode({
      nodeType,
      config: nodeType.startsWith('seo_geo_visibility') ? { engines: ['openai'], provider: 'openai' } : { provider: nodeType === 'seo_gsc_pull' ? 'gsc' : nodeType === 'seo_pagespeed' ? 'pagespeed' : 'openai' },
      site,
      store: store(),
      env: {},
      budget: allow,
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '' }; },
    });
    expect(result.status).toBe('provider_not_configured');
    expect(result.error).toBe('provider_not_configured');
    expect(calls).toBe(0);
    expect(result.costs).toEqual([]);
  });

  it.each(SEO_NODE_TYPES)('%s budget block stops before any paid call', async (nodeType) => {
    let calls = 0;
    const result = await executeSeoNode({
      nodeType,
      config: { provider: 'openai', billable: true, estimated_cost_usd: 0.1, engines: ['openai'] },
      site,
      store: store(),
      env: keys,
      budget: block,
      http: async () => { calls += 1; return { status: 200, headers: {}, body: '' }; },
    });
    expect(result.status).toBe('waiting_budget');
    expect(calls).toBe(0);
  });
});

describe('SEO agent approval', () => {
  const staffAuth = { me: jest.fn(), hasCap: jest.fn() };
  const guard = new StaffSeoApproverGuard(staffAuth as never);
  const context = (req: object): ExecutionContext => ({ switchToHttp: () => ({ getRequest: () => req }) } as ExecutionContext);

  it('returns 403 when a non-approver decides an agent item', async () => {
    staffAuth.me.mockResolvedValue({ position_code: 'mkt-01', caps: [] });
    staffAuth.hasCap.mockReturnValue(true);
    await expect(guard.canActivate(context({ staffAuthVia: 'jwt', staffUser: { sub: 'u' } }))).rejects.toBeInstanceOf(ForbiddenException);
    const decision = decideAgentItem({
      positionCode: 'admin',
      status: 'pending',
      expiresAt: new Date(Date.now() + 3600_000),
      now: new Date(),
      decision: 'approved',
      note: null,
    });
    expect(decision.httpStatus).toBe(403);
    expect(decision.siteMutated).toBe(false);
    const missingNote = decideAgentItem({
      positionCode: 'ceo',
      status: 'pending',
      expiresAt: new Date(Date.now() + 3600_000),
      now: new Date(),
      decision: 'rejected',
      note: '   ',
    });
    expect(missingNote.httpStatus).toBe(400);
    expect(missingNote.error).toBe('reject_note_required');
    expect(missingNote.siteMutated).toBe(false);
  });

  it('lets a CEO approve without mutating the site and expires past the configured TTL', () => {
    const now = new Date('2026-12-13T00:00:00.000Z');
    const fresh = decideAgentItem({
      positionCode: 'ceo',
      status: 'pending',
      expiresAt: itemExpiresAt(now, approvalTtlHours(null)),
      now,
      decision: 'approved',
      note: null,
    });
    expect(approvalTtlHours(null)).toBe(48);
    expect(fresh.ok).toBe(true);
    expect(fresh.siteMutated).toBe(false);
    const stale = decideAgentItem({
      positionCode: 'mkl',
      status: 'pending',
      expiresAt: now,
      now: new Date(now.getTime() + 1000),
      decision: 'approved',
      note: null,
    });
    expect(stale.httpStatus).toBe(409);
    expect(stale.error).toBe('item_expired');
    expect(stale.nextStatus).toBe('expired');
    expect(stale.siteMutated).toBe(false);
  });
});

describe('client ref', () => {
  it('keeps a real uuid, a text code, and rejects a lookalike uuid', () => {
    expect(classifyClientRef('ptt')).toEqual({ kind: 'code', value: 'ptt' });
    expect(classifyClientRef('11111111-1111-4111-8111-111111111111').kind).toBe('uuid');
    expect(classifyClientRef('12345678-1234-1234-1234-123456789abc')).toEqual({ kind: 'invalid_uuid' });
    expect(classifyClientRef('')).toEqual({ kind: 'empty' });
  });
});

describe('SEO templates', () => {
  it('keeps every WF01–WF17, WF20 and WF21 instantiation as draft', () => {
    expect(SEO_TEMPLATES).toHaveLength(20);
    expect(SEO_TEMPLATES.find((template) => template.code === 'WF16')?.nodes.some((node) => node.nodeType === 'seo_index_coverage')).toBe(true);
    expect(SEO_TEMPLATES.find((template) => template.code === 'WF17')?.nodes.some((node) => node.nodeType === 'seo_competitor_links')).toBe(true);
    expect(SEO_TEMPLATES.find((template) => template.code === 'WF20')?.nodes.some((node) => node.nodeType === 'seo_trends')).toBe(true);
    expect(SEO_TEMPLATES.find((template) => template.code === 'WF21')?.nodes.some((node) => node.nodeType === 'seo_gsc_ai_pull')).toBe(true);
    expect(SEO_TEMPLATES.find((template) => template.code === 'WF21')?.cron).toBe('30 6 * * *');
    expect(SEO_TEMPLATES.find((template) => template.code === 'WF18')?.nodes.some((node) => node.nodeType === 'seo_ai_overview_check')).toBe(true);
    expect(SEO_TEMPLATES.find((template) => template.code === 'WF18')?.cron).toBe('0 4 * * 3');
    for (const template of SEO_TEMPLATES) {
      const created = instantiateSeoTemplate(template, {
        customerId: '12',
        customerName: 'PTT Store',
        projectId: null,
        clientId: null,
        siteId: null,
        requestedStatus: 'active',
      });
      expect(created.status).toBe('draft');
      expect(created.activates).toBe(false);
      expect(created.definition.requested_status_ignored).toBe('active');
      expect(created.name).toBe(`${template.name} · PTT Store`);
      expect(created.name.endsWith('· 12')).toBe(false);
    }
    const fallback = instantiateSeoTemplate(SEO_TEMPLATES[0], {
      customerId: '12',
      projectId: null,
      clientId: null,
      siteId: null,
    });
    expect(fallback.name.endsWith('· 12')).toBe(true);
    for (const code of ['WF01', 'WF02', 'WF04', 'WF05', 'WF06', 'WF15']) {
      expect(SEO_TEMPLATES.find((template) => template.code === code)?.nodes.some((node) => node.nodeType === 'approval')).toBe(false);
    }
    for (const code of ['WF03', 'WF08', 'WF11', 'WF12', 'WF13', 'WF14']) {
      expect(SEO_TEMPLATES.find((template) => template.code === code)?.nodes.filter((node) => node.nodeType === 'approval')).toHaveLength(1);
    }
  });

  it('still runs a batch-2 draft that has trigger, work, and approval', () => {
    const old = [
      { node_key: 'trigger_1', node_type: 'trigger', config_json: {}, next_node_key: 'work_1' },
      { node_key: 'work_1', node_type: 'seo_site_crawl', config_json: { site_id: 'site' }, next_node_key: 'approval_1' },
      { node_key: 'approval_1', node_type: 'approval', config_json: { title: 'Duyệt' }, next_node_key: null },
    ];
    const trigger = planNode(old[0], {});
    expect(trigger.kind).toBe('continue');
    const work = planNode(old[1], {});
    expect(work.kind).toBe('seo');
    if (work.kind === 'seo') expect(work.nodeType).toBe('seo_site_crawl');
    const approval = planNode(old[2], { seo_approval_title: 'Audit' });
    expect(approval.kind).toBe('approval');
  });

  it('gives an unknown node no workflow, so it emits nothing', () => {
    expect(seoWorkflowCode('seo_site_crawl')).toBe('WF01');
    expect(seoWorkflowCode('not_a_node')).toBeNull();
  });

  it('skips alerts when an old draft reaches its approval node', async () => {
    const insertApproval = jest.fn(async (input: { payload: Record<string, unknown> }) => {
      expect(input.payload.seo_item_id).toBeUndefined();
      return 'approval-generic';
    });
    const ensureApproval = jest.fn(async () => 'approval-proposal');
    const itemKind = jest.fn(async (id: string) => (id === 'alert-1' ? 'alert' : 'proposal'));
    const repo = {
      getExecution: async () => ({
        id: 'exec-1',
        workflow_id: 'wf-1',
        client_id: null,
        customer_id: '42',
        project_id: null,
        entity_type: null,
        entity_id: null,
        status: 'pending',
        idempotency_key: null,
        current_node_key: 'approval_1',
        context_json: { seo_item_id: 'alert-1', seo_proposal_ids: ['alert-1'] },
        error_message: null,
      }),
      findWorkflow: async () => ({ id: 'wf-1', status: 'active' }),
      listNodes: async () => [{ node_key: 'approval_1', node_type: 'approval', config_json: { title: 'Duyệt' }, next_node_key: null }],
      markExecution: async () => undefined,
      nextAttempt: async () => 1,
      approvalTtlHours: async () => 48,
      approverUserIds: async () => ['user-1'],
      insertApproval,
      insertStep: async () => undefined,
    };
    const runner = new AutomationRunnerService(repo as never, { create: async () => undefined } as never, undefined, {
      itemKind,
      ensureApproval,
    } as never);
    await runner.run('exec-1');
    expect(ensureApproval).not.toHaveBeenCalled();
    expect(insertApproval).toHaveBeenCalledTimes(1);
    expect(itemKind).toHaveBeenCalledWith('alert-1');
  });

  it('attaches one approval per proposal and leaves the alert out', async () => {
    const ensureApproval = jest.fn(async (id: string) => (id === 'proposal-1' ? 'approval-1' : null));
    const insertApproval = jest.fn(async () => 'should-not');
    const repo = {
      getExecution: async () => ({
        id: 'exec-2',
        workflow_id: 'wf-1',
        client_id: null,
        customer_id: '42',
        project_id: null,
        entity_type: null,
        entity_id: null,
        status: 'pending',
        idempotency_key: null,
        current_node_key: 'approval_1',
        context_json: { seo_item_id: 'proposal-1', seo_proposal_ids: ['proposal-1', 'alert-1'] },
        error_message: null,
      }),
      findWorkflow: async () => ({ id: 'wf-1', status: 'active' }),
      listNodes: async () => [{ node_key: 'approval_1', node_type: 'approval', config_json: { title: 'Duyệt' }, next_node_key: null }],
      markExecution: async () => undefined,
      nextAttempt: async () => 1,
      approvalTtlHours: async () => 48,
      approverUserIds: async () => [],
      insertApproval,
      insertStep: async () => undefined,
    };
    const runner = new AutomationRunnerService(repo as never, { create: async () => undefined } as never, undefined, {
      itemKind: async (id: string) => (id === 'alert-1' ? 'alert' : 'proposal'),
      ensureApproval,
    } as never);
    await runner.run('exec-2');
    expect(ensureApproval).toHaveBeenCalledTimes(1);
    expect(ensureApproval).toHaveBeenCalledWith('proposal-1', 'approval_1');
    expect(insertApproval).not.toHaveBeenCalled();
  });

  it('creates a high alert when an execution fails for good', async () => {
    const insertLinkedItem = jest.fn(async () => ({ itemId: 'alert-new', approvalId: null }));
    const execution = {
      id: 'exec-fail',
      workflow_id: 'wf-1',
      client_id: null,
      customer_id: '42',
      project_id: null,
      entity_type: null,
      entity_id: null,
      status: 'pending',
      idempotency_key: null,
      current_node_key: 'work_1',
      context_json: { site_id: 'site-1' },
      error_message: null,
    };
    const repo = {
      getExecution: async () => execution,
      findWorkflow: async () => ({ id: 'wf-1', status: 'active' }),
      listNodes: async () => [{ node_key: 'work_1', node_type: 'assign_task', config_json: {}, next_node_key: null }],
      markExecution: async () => undefined,
      nextAttempt: async () => 1,
      insertStep: async () => undefined,
      approverUserIds: async () => ['user-1'],
    };
    const runner = new AutomationRunnerService(repo as never, { create: async () => undefined } as never, undefined, {
      alertExists: async () => false,
      insertLinkedItem,
    } as never);
    await runner.run('exec-fail');
    expect(insertLinkedItem).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'alert',
      severity: 'high',
      workflowCode: 'WF09',
      expiresAt: null,
    }));
  });
});

describe('item routes', () => {
  it('declares counts, events, and links before the item id route', () => {
    const source = readFileSync(join(__dirname, 'seo-agent.controller.ts'), 'utf8');
    const counts = source.indexOf("@Get('items/counts')");
    const events = source.indexOf("@Get('items/:id/events')");
    const links = source.indexOf("@Get('items/:id/links')");
    const item = source.indexOf("@Get('items/:id')\n");
    expect(counts).toBeGreaterThan(0);
    expect(events).toBeGreaterThan(counts);
    expect(links).toBeGreaterThan(events);
    expect(item).toBeGreaterThan(links);
  });

  it('returns 400 for a non-uuid item id and does not query', async () => {
    const queried = jest.fn();
    const service = new SeoAgentService({ getItem: queried } as never);
    await expect(service.getItem('counts', { restricted: false, allowedClientIds: [] })).rejects.toBeInstanceOf(BadRequestException);
    expect(queried).not.toHaveBeenCalled();
  });

  it('returns 400 when customer_id is not numeric', async () => {
    const service = new SeoAgentService({} as never, undefined, { expireTogether: jest.fn(), listItems: jest.fn() } as never);
    await expect(service.listItems({ restricted: false, allowedClientIds: [] }, { customer_id: 'abc' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('SEO staff client scope', () => {
  it('hides other clients and rows with no client_id when scope is restricted', () => {
    const rows = [
      { id: 'a', client_id: '11111111-1111-4111-8111-111111111111' },
      { id: 'b', client_id: '22222222-2222-4222-8222-222222222222' },
      { id: 'c', client_id: null },
    ];
    const visible = filterByClientScope(rows, { restricted: true, allowedClientIds: ['11111111-1111-4111-8111-111111111111'] });
    expect(visible.map((row) => row.id)).toEqual(['a']);
    expect(filterByClientScope(rows, { restricted: false, allowedClientIds: [] })).toHaveLength(3);
  });
});

describe('SEO excel import', () => {
  it('reports validation errors and does not return a bundle', async () => {
    const workbook = new ExcelJS.Workbook();
    const siteSheet = workbook.addWorksheet('Khách hàng & Dự án');
    siteSheet.addRow(['title']);
    siteSheet.addRow(['note']);
    siteSheet.addRow(['client_id', 'customer_id (CRM)', 'domain', 'base_url', 'sitemap_url']);
    siteSheet.addRow(['not-a-uuid', 'abc', '', 'notaurl', 'ftp://x']);
    const seeds = workbook.addWorksheet('Từ khoá gốc');
    seeds.addRow(['t']);
    seeds.addRow(['n']);
    seeds.addRow(['keyword', 'source']);
    seeds.addRow(['', 'manual']);
    const tracked = workbook.addWorksheet('Từ khoá theo dõi');
    tracked.addRow(['t']);
    tracked.addRow(['n']);
    tracked.addRow(['keyword', 'device', 'depth']);
    tracked.addRow(['spa', 'tablet', '0']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const parsed = await parseSeoWorkbook(buffer);
    expect(parsed.bundle).toBeNull();
    expect(parsed.errors.some((error) => error.field === 'domain')).toBe(true);
    expect(parsed.errors.some((error) => error.field === 'customer_id (CRM)')).toBe(true);
    expect(parsed.errors.some((error) => error.field === 'base_url')).toBe(true);
    expect(parsed.errors.some((error) => error.field === 'keyword')).toBe(true);
    expect(parsed.errors.some((error) => error.field === 'device')).toBe(true);
    expect(parsed.errors.some((error) => error.field === 'client_id')).toBe(false);
  });
});

describe('SEO weekly report files', () => {
  it('renders a PDF and a PPTX from the weekly report model', async () => {
    const model = buildWeeklyReport({
      customerName: 'PTT',
      domain: 'example.test',
      periodFrom: '2026-12-06',
      periodTo: '2026-12-13',
      issues: [],
      ranks: [],
      geo: [],
      proposalsPending: 1,
    });
    const pdf = await renderWeeklyReportPdf(model);
    const pptx = await renderWeeklyReportPptx(model);
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    expect(pdf.toString('latin1')).toContain('MediaBox');
    expect(pdf.toString('latin1')).toContain('BeVietnamPro');
    expect(pptx.subarray(0, 2).toString()).toBe('PK');
    expect(pptx.toString('utf8')).toContain('PTT');
    expect(pptx.toString('utf8')).not.toContain('[object Object]');
    expect(model.markdown).toContain('chưa có');
    expect(model.markdown).not.toContain('0%');
    expect(model.avgRank).toBeNull();
    expect(model.top10).toBeNull();
  });

  it('shapes a stored report with scope and the real approval status', () => {
    const pending = shapeWeeklyReport({
      id: 'abc',
      title: 'Báo cáo tuần',
      customer_id: '42',
      customer_name: 'PTT',
      item_id: 'item-1',
      item_status: 'pending',
      period_from: '2026-12-07',
      period_to: '2026-12-13',
      content_md: 'nội dung',
      projects: [{ id: '9', name: 'SEO', domain: 'pttads.vn' }],
      kpis: { proposals: { approved: 2, total: 5, pending: 1 } },
    });
    expect(pending.pdf_url).toBeNull();
    expect(pending.status).toBe('pending_approval');
    expect(pending.item_id).toBe('item-1');
    expect((pending.scope as { projects: Array<{ domain: string }> }).projects[0].domain).toBe('pttads.vn');
    expect(JSON.stringify(pending.kpis)).not.toContain('clicks');
    const approved = shapeWeeklyReport({
      id: 'abc',
      item_status: 'approved',
      item_id: 'item-1',
      period_from: '2026-12-07',
      period_to: '2026-12-13',
      customer_id: '42',
      customer_name: 'PTT',
      projects: [{ id: '9', name: 'SEO', domain: 'pttads.vn' }],
      kpis: { proposals: { approved: 2, total: 5, pending: 1 } },
    });
    expect(approved.status).toBe('approved');
    expect(approved.pdf_url).toBe('/api/v1/seo-agent/reports/abc/pdf');
  });

  it('uses Monday to Sunday for an ISO week and fails when the font directory is missing', () => {
    const bounds = isoWeekBounds('2026-W50');
    expect(bounds.from).toBe('2026-12-07');
    expect(bounds.to).toBe('2026-12-13');
    expect(bounds.endExclusive).toBe('2026-12-14');
    expect(new Date(`${bounds.from}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(resolveReportFont('Regular')).toMatch(/BeVietnamPro-Regular\.ttf$/);
    expect(() => resolveReportFont('Regular', ['/tmp/seo-fonts-missing'])).toThrow(/assets\/fonts/);
  });

  it('keeps a local-midnight DATE on 2026-W50 when TZ is Asia/Saigon', () => {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '-e', `
      const { calendarDay, shapeWeeklyReport } = require(${JSON.stringify(join(__dirname, 'seo-report.util.ts'))});
      const from = new Date(2026, 11, 7);
      const to = new Date(2026, 11, 13);
      const shaped = shapeWeeklyReport({ id: 'a', period_from: from, period_to: to, kpis: {}, customer_id: '42', customer_name: 'PTT', projects: [] });
      const week = shaped.week;
      if (calendarDay(from) !== '2026-12-07' || week.iso !== '2026-W50' || week.from !== '2026-12-07' || week.to !== '2026-12-13') {
        console.error(JSON.stringify({ day: calendarDay(from), iso: from.toISOString(), week }));
        process.exit(1);
      }
    `], { env: { ...process.env, TZ: 'Asia/Saigon' }, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'Asia/Saigon date check failed');
    expect(result.status).toBe(0);
  });
});

describe('SEO migration', () => {
  const sql = readFileSync(join(__dirname, '../../../../deploy/sql/seo-agent.sql'), 'utf8');
  const rollback = readFileSync(join(__dirname, '../../../../deploy/sql/seo-agent-rollback.sql'), 'utf8');

  it('is additive, transactional, and does not activate workflows', () => {
    expect(sql.startsWith('--')).toBe(true);
    expect(sql).toContain('BEGIN;');
    expect(sql.trimEnd().endsWith('COMMIT;'));
    expect(rollback).toContain('BEGIN;');
    expect(rollback.trimEnd().endsWith('COMMIT;'));
    expect(sql.toLowerCase()).not.toContain('insert into');
    expect(sql.toLowerCase()).not.toContain('delete from');
    expect(sql.toLowerCase()).not.toContain("status = 'active'");
    expect(sql).toContain('seo_site_crawl');
    expect(sql).toContain("'gsc'");
    expect(rollback).not.toContain('seo_site_crawl');
  });
});

describe('SEO provider hosts', () => {
  it('refuses Google SERP and marketplace hosts', () => {
    expect(() => assertPaidUrl('https://www.google.com/search?q=spa')).toThrow('serp_scrape_denied');
    expect(() => assertPaidUrl('https://www.google.com/maps')).toThrow('provider_host_denied');
    expect(() => assertNotMarketplace('https://shopee.vn/san-pham')).toThrow('marketplace_or_serp_denied');
    expect(() => assertPaidUrl('https://api.dataforseo.com/v3/serp/google/organic/live/advanced')).not.toThrow();
  });
});
