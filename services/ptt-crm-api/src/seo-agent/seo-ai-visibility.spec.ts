import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { SeoAiVisibilityController } from './seo-ai-visibility.controller';
import { parseScreenshot, SeoAiVisibilityService } from './seo-ai-visibility.service';
import { SeoReportInputsService } from './seo-report-inputs.service';

const OPEN = { restricted: false, allowedClientIds: [] as string[] };
const SHOT = {
  query: 'spa ha noi',
  captured_on: '2026-12-04',
  has_ai_overview: true,
  brand_mentioned: true,
  competitors_mentioned: ['Rival'],
  cited_urls: ['https://example.test/a'],
};

describe('GĐ3-D MH14 AI visibility', () => {
  const previousGsc = process.env.SEO_GSC_AI_ENABLED;
  const previousOverview = process.env.SEO_AI_OVERVIEW_ENABLED;
  const previousManual = process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED;

  afterEach(() => {
    restore('SEO_GSC_AI_ENABLED', previousGsc);
    restore('SEO_AI_OVERVIEW_ENABLED', previousOverview);
    restore('SEO_REPORT_MANUAL_INPUTS_ENABLED', previousManual);
  });

  it('rejects a malformed screenshot and keeps the MH14 reader equal to the report reader', async () => {
    process.env.SEO_GSC_AI_ENABLED = '1';
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    expect(() => parseScreenshot({ query: 'spa' })).toThrow(BadRequestException);
    const service = visibilityService();
    const screen = await service.readForCustomer('5', '2026-12', '', OPEN);
    const report = await service.readAiVisibilityForReport('5', '2026-12', '');
    expect(screen).toEqual(report);
    expect(screen.gscAi.siteClicks).toBe(10);
    expect(screen.aiOverview.rows?.[0]?.source).toBe('serp');
    expect(screen.wf05.engines?.[0]?.results).toBe(1);
  });

  it('shows missing data with a reason and does not turn a missing source into zero', async () => {
    delete process.env.SEO_GSC_AI_ENABLED;
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const service = visibilityService({ gscEmpty: true, overviewEmpty: true, geoEmpty: true });
    const screen = await service.readAiVisibilityForReport('5', '2026-12');
    expect(screen.gscAi.reason).toBe('tắt cờ');
    expect(screen.gscAi.siteClicks).toBeNull();
    expect(screen.aiOverview.reason).toBe('chưa kiểm');
    expect(screen.wf05.reason).toBe('chưa có kết quả WF05 trong kỳ');
  });

  it('hides an unapproved screenshot, writes the snapshot on approve, and removes it on reject', async () => {
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const store = screenshotStore();
    const service = visibilityService({ store });
    const created = await service.createScreenshot({
      customer_id: '5',
      period: '2026-12',
      file_name: 'overview.png',
      value_json: SHOT,
    }, OPEN, 'seo@example.test');
    expect(created.entered_by).toBe('seo@example.test');
    expect(created.entered_at).toBeTruthy();
    expect(store.checks).toEqual([]);

    await expect(service.decideScreenshot(created.id, 'approved', OPEN, 'am@example.test', 'acm')).rejects.toBeInstanceOf(ForbiddenException);

    const approved = await service.decideScreenshot(created.id, 'approved', OPEN, 'ceo@example.test', 'ceo');
    expect(approved.approval_status).toBe('approved');
    expect(store.checks).toHaveLength(1);
    expect(store.checks[0]?.source).toBe('screenshot');

    await expect(service.decideScreenshot(created.id, 'approved', OPEN, 'ceo@example.test', 'ceo')).rejects.toMatchObject({
      response: { error: 'manual_input_not_pending' },
    });

    await service.decideScreenshot(created.id, 'rejected', OPEN, 'mkl@example.test', 'mkl');
    expect(store.inputs[0]?.approval_status).toBe('rejected');
    expect(store.checks).toEqual([]);
  });

  it('blocks MH20 from creating a screenshot and sends MH20 approval through the snapshot path', async () => {
    process.env.SEO_REPORT_MANUAL_INPUTS_ENABLED = '1';
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const calls: string[] = [];
    const inputs = new SeoReportInputsService(
      { getManualInput: async () => ({ id: '11111111-1111-4111-8111-111111111111', customer_id: '5', input_type: 'ai_overview_screenshot' }) } as never,
      { customerSites: async () => ({ name: 'Mẫu', sites: [{ clientId: null }] }) } as never,
      undefined,
      undefined,
      { decideScreenshot: async () => { calls.push('screenshot'); return { id: '11111111-1111-4111-8111-111111111111', approval_status: 'approved', manual_label: 'nhập tay' }; } } as never,
    );
    await expect(inputs.createManualInput({
      customer_id: '5', period: '2026-12', input_type: 'ai_overview_screenshot', value_json: SHOT, file_name: 'a.png',
    }, OPEN, 'seo@example.test')).rejects.toMatchObject({ response: { error: 'gd3_screenshot_use_mh14' } });
    const decided = await inputs.decideManualInput('11111111-1111-4111-8111-111111111111', 'approved', OPEN, 'ceo@example.test', 'ceo');
    expect(calls).toEqual(['screenshot']);
    expect(decided.approval_status).toBe('approved');
  });

  it('reads stored rows while outbound fetch is blocked and keeps report modules free of external clients', async () => {
    process.env.SEO_GSC_AI_ENABLED = '1';
    process.env.SEO_AI_OVERVIEW_ENABLED = '1';
    const blocked = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('network blocked'); }) as typeof fetch;
    try {
      const service = visibilityService();
      const screen = await service.readAiVisibilityForReport('5', '2026-12');
      expect(screen.gscAi.siteClicks).toBe(10);
    } finally {
      globalThis.fetch = blocked;
    }
    for (const file of ['seo-monthly-report.repository.ts', 'seo-monthly-report.service.ts', 'seo-ai-visibility.service.ts']) {
      const imports = readFileSync(join(__dirname, file), 'utf8').split('\n').filter((line) => line.startsWith('import ')).join('\n');
      expect(imports).not.toMatch(/from '\.\/seo-gsc'|from '\.\/seo-gsc-ai'|from '\.\/seo-ai-overview'|openai|dataforseo/i);
    }
  });

  it('rejects a customer outside staff scope', async () => {
    const controller = new SeoAiVisibilityController(
      { readForCustomer: async () => ({}) } as never,
      { customerSites: async () => ({ name: 'X', sites: [{ clientId: 'client-a' }] }) } as never,
      { resolveForRequest: async () => ({ restricted: true, allowedClientIds: ['client-b'] }) } as never,
      {} as never,
    );
    await expect(controller.screen({ staffUser: { staffId: '1' } } as never, '5', '2026-12', '')).rejects.toMatchObject({
      response: { error: 'client_scope_denied' },
    });
  });

  it('keeps both flags off as missing tab data', async () => {
    delete process.env.SEO_GSC_AI_ENABLED;
    delete process.env.SEO_AI_OVERVIEW_ENABLED;
    const screen = await visibilityService().readAiVisibilityForReport('5', '2026-12');
    expect(screen.tabVisible).toBe(false);
    expect(screen.gscAi.reason).toBe('tắt cờ');
  });
});

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function visibilityService(input: {
  gscEmpty?: boolean;
  overviewEmpty?: boolean;
  geoEmpty?: boolean;
  store?: ReturnType<typeof screenshotStore>;
} = {}) {
  const store = input.store ?? screenshotStore();
  const gscAi = {
    readGscAiForReport: async () => input.gscEmpty
      ? { reason: 'chưa đồng bộ', siteClicks: null, siteImpressions: null, days: [], pages: [] }
      : { reason: null, siteClicks: 10, siteImpressions: 100, days: [], pages: [] },
  };
  const overview = {
    readAiOverviewForReport: async () => input.overviewEmpty
      ? { reason: 'chưa kiểm', rows: [], checkedQueries: 0 }
      : { reason: null, rows: [{ query: 'spa ha noi', source: 'serp', hasAiOverview: true }], checkedQueries: 1 },
  };
  const inputs = {
    insertManualInput: async (row: { actor: string; fileName: string; valueJson: unknown; customerId: string; period: string }) => {
      const created = {
        id: '11111111-1111-4111-8111-111111111111',
        customer_id: row.customerId,
        period: row.period,
        input_type: 'ai_overview_screenshot',
        value_json: row.valueJson,
        file_name: row.fileName,
        entered_by: row.actor,
        entered_at: '2026-12-04T00:00:00.000Z',
        approval_status: 'pending',
      };
      store.inputs.push(created);
      return created;
    },
    getManualInput: async (id: string) => store.inputs.find((row) => row.id === id) ?? null,
    decideManualInput: async (id: string, status: string) => {
      const row = store.inputs.find((item) => item.id === id);
      if (!row) return null;
      row.approval_status = status;
      return row;
    },
    listManualInputs: async () => store.inputs,
  };
  const service = new SeoAiVisibilityService(
    { databaseUrl: 'postgresql://unused' } as never,
    inputs as never,
    { customerSites: async () => ({ name: 'X', sites: [{ clientId: null }] }) } as never,
    gscAi as never,
    overview as never,
  );
  (service as unknown as { pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> } }).pool = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes("to_regclass('public.seo_ai_overview_checks')")) return { rows: [{ name: 'seo_ai_overview_checks' }] };
      if (sql.includes("to_regclass('public.seo_agent_geo_results')")) return { rows: [{ name: 'seo_agent_geo_results' }] };
      if (sql.includes('FROM seo_agent_sites')) return { rows: [{ id: '22222222-2222-4222-8222-222222222222' }] };
      if (sql.includes('FROM seo_agent_geo_results')) {
        if (input.geoEmpty) return { rows: [] };
        return { rows: [{ engine: 'openai', brand_mentioned: true, brand_position: 1, own_domain_cited: true, citation_urls: [], citation_domains: [], competitors_mentioned: [], ran_at: '2026-12-02', prompt_text: 'spa' }] };
      }
      if (sql.includes('INSERT INTO seo_ai_overview_checks')) {
        store.checks.push({ source: 'screenshot', query: String(values?.[3] ?? '') });
      }
      if (sql.includes('DELETE FROM seo_ai_overview_checks')) store.checks = [];
      return { rows: [] };
    },
  };
  return service;
}

function screenshotStore() {
  return {
    inputs: [] as Array<Record<string, unknown> & { id: string; approval_status: string }>,
    checks: [] as Array<{ source: string; query: string }>,
  };
}
