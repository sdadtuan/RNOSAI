import { emitSeoItems, severityGroup } from './seo-emit';

const base = { domain: 'pttstore.com', previousScore: null as number | null, knownCritical: [] as string[] };

describe('SEO item emit', () => {
  it('emits the section 5.1 class for each workflow and does not use one severity', () => {
    const cases: Array<{ code: string; output: Record<string, unknown>; kinds: string[]; extra?: Partial<typeof base> }> = [
      {
        code: 'WF01',
        extra: { previousScore: 90, knownCritical: [] },
        output: { score: 70, issues: [{ code: 'NOINDEX_IN_SITEMAP', severity: 'critical', message: 'noindex', url: 'https://pttstore.com/a', is_new: true }, { code: 'HTTP_4XX', severity: 'high', message: '404', url: 'https://pttstore.com/b' }] },
        kinds: ['alert', 'alert', 'proposal'],
      },
      { code: 'WF02', output: { persist: { rows: [{ url: 'https://pttstore.com/', lcpMs: 1000, inpMs: 10, cls: 0.01, perfScore: 90 }] } }, kinds: [] },
      { code: 'WF02', output: { persist: { rows: [{ url: 'https://pttstore.com/', lcpMs: 9000, inpMs: 10, cls: 0.01, perfScore: 10 }] } }, kinds: ['alert'] },
      { code: 'WF03', output: { issues: [{ severity: 'high', message: 'title' }] }, kinds: ['proposal'] },
      { code: 'WF04', output: { clickDrop: { deltaPct: -40 }, cannibalization: { queries: ['spa'] } }, kinds: ['alert', 'alert'] },
      { code: 'WF05', output: { capReached: true, negativeCount: 5 }, kinds: ['alert', 'alert'] },
      { code: 'WF06', output: { issues: [{ code: 'NO_ORG_SCHEMA', severity: 'high', message: 'org' }] }, kinds: [] },
      { code: 'WF08', output: { title: 'Báo cáo', criticalCount: 2 }, kinds: ['report'] },
      { code: 'WF09', output: { waitingBudget: true, provider: 'openai' }, kinds: ['alert'] },
      { code: 'WF11', output: { targetKeyword: 'spa', draftMd: 'nháp' }, kinds: ['proposal', 'proposal'] },
      { code: 'WF12', output: { clusters: [{ totalVolume: 2000 }] }, kinds: ['proposal'] },
      { code: 'WF13', output: { proposals: [{ schemaType: 'Organization', valid: true, jsonld: {} }] }, kinds: ['proposal'] },
      { code: 'WF14', output: { suggestions: [{ orphanUrl: 'https://pttstore.com/a' }] }, kinds: ['proposal'] },
      { code: 'WF15', output: { rows: [{ keyword: 'spa', previous: 4, rank: 12 }] }, kinds: ['alert'] },
      { code: 'WF15', output: { rows: [{ keyword: 'spa', previous: 4, rank: 3 }] }, kinds: [] },
    ];
    const severities = new Set<string>();
    for (const row of cases) {
      const items = emitSeoItems({ ...base, workflowCode: row.code, ...row.extra }, row.output);
      expect(items.map((item) => item.kind)).toEqual(row.kinds);
      items.forEach((item) => severities.add(item.severity));
      if (row.code === 'WF06') expect(items).toEqual([]);
      if (row.code === 'WF11') expect(items[1].parent).toBe('brief');
      if (row.code === 'WF01' && row.kinds.includes('proposal')) expect(items.some((item) => item.proposalType === 'technical_fix')).toBe(true);
    }
    expect(severities.size).toBeGreaterThan(1);
    expect(severityGroup('critical')).toBe('critical');
    expect(severityGroup('high')).toBe('warning');
    expect(severityGroup('medium')).toBe('warning');
    expect(severityGroup('low')).toBe('info');
    expect(severityGroup('info')).toBe('info');
  });

  it('does not alert a critical issue that was already known', () => {
    const items = emitSeoItems(
      { ...base, workflowCode: 'WF01', knownCritical: ['NOINDEX_IN_SITEMAP|https://pttstore.com/a'] },
      { score: 80, issues: [{ code: 'NOINDEX_IN_SITEMAP', severity: 'critical', message: 'noindex', url: 'https://pttstore.com/a' }] },
    );
    expect(items.filter((item) => item.kind === 'alert')).toHaveLength(0);
    expect(items.some((item) => item.proposalType === 'technical_fix')).toBe(true);
  });

  it('repeats a critical alert when the known key omits the page url', () => {
    const items = emitSeoItems(
      { ...base, workflowCode: 'WF01', knownCritical: ['NOINDEX_IN_SITEMAP|'] },
      { score: 80, issues: [{ code: 'NOINDEX_IN_SITEMAP', severity: 'critical', message: 'noindex', url: 'https://pttstore.com/a' }] },
    );
    expect(items.some((item) => item.fingerprint === 'NOINDEX_IN_SITEMAP|https://pttstore.com/a')).toBe(true);
  });

  it('alerts when the technical score drops by 10 or more', () => {
    const items = emitSeoItems(
      { ...base, workflowCode: 'WF01', previousScore: 80 },
      { score: 69, issues: [] },
    );
    expect(items.some((item) => item.fingerprint === 'score-drop|pttstore.com' && item.severity === 'high')).toBe(true);
  });
});
