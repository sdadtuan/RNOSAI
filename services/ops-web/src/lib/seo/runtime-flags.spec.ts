/** @vitest-environment jsdom */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api', () => ({ API_BASE: '' }));
vi.mock('@/lib/auth', () => ({ getAccessToken: () => 'tok' }));

import * as flags from './flags';
import { setSeoRuntimeFlags } from './runtime-flags';
import { loadSeoRuntimeFlags, useSeoRuntimeFlags } from './use-seo-runtime-flags';

const MAP: Record<string, () => boolean> = {
  SEO_REPORT_MANUAL_INPUTS_ENABLED: flags.seoReportManualInputsEnabled,
  SEO_GSC_INDEX_ENABLED: flags.seoGscIndexEnabled,
  SEO_GA4_REPORT_ENABLED: flags.seoGa4ReportEnabled,
  SEO_PSI_DESKTOP_ENABLED: flags.seoPsiDesktopEnabled,
  SEO_CONTENT_AUDIT_DETAIL_ENABLED: flags.seoContentAuditDetailEnabled,
  SEO_COMPETITOR_ENABLED: flags.seoCompetitorEnabled,
  SEO_KEYWORD_MAPPING_ENABLED: flags.seoKeywordMappingEnabled,
  SEO_TRENDS_ENABLED: flags.seoTrendsEnabled,
  SEO_RANK_DEPTH_100_ENABLED: flags.seoRankDepth100Enabled,
  SEO_GSC_AI_ENABLED: flags.seoGscAiEnabled,
  SEO_AI_OVERVIEW_ENABLED: flags.seoAiOverviewEnabled,
  SEO_REPORT_FULL_ENABLED: flags.seoReportFullEnabled,
};
const NAMES = Object.keys(MAP);
const allOn = Object.fromEntries(NAMES.map((n) => [n, { enabled: true }]));
const reply = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body }));

let hour = 0;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 3_600_000 * ++hour);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('SEO runtime flags', () => {
  it('ignores NEXT_PUBLIC_SEO_* and follows the API', () => {
    setSeoRuntimeFlags(null);
    for (const name of NAMES) vi.stubEnv(`NEXT_PUBLIC_${name}`, '1');
    for (const name of NAMES) expect(MAP[name]()).toBe(false);
    for (const name of NAMES) {
      vi.stubEnv(`NEXT_PUBLIC_${name}`, '0');
      setSeoRuntimeFlags({ [name]: { enabled: true } });
      expect(NAMES.filter((n) => MAP[n]())).toEqual([name]);
    }
  });

  it('re-renders once flags load', async () => {
    vi.stubGlobal('fetch', reply({ flags: allOn }));
    function Probe() {
      useSeoRuntimeFlags();
      return createElement('p', null, flags.seoReportFullEnabled() ? 'on' : 'off');
    }
    setSeoRuntimeFlags(null);
    vi.setSystemTime(Date.now() + 60_000);
    render(createElement(Probe));
    expect(screen.getByText('off')).toBeTruthy();
    expect(await screen.findByText('on')).toBeTruthy();
  });

  it('turns everything off when the API fails', async () => {
    setSeoRuntimeFlags(allOn);
    vi.stubGlobal('fetch', reply({ flags: allOn }, false));
    await loadSeoRuntimeFlags(true);
    expect(flags.seoReportFullEnabled()).toBe(false);
    setSeoRuntimeFlags(allOn);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    await loadSeoRuntimeFlags(true);
    expect(flags.seoGscIndexEnabled()).toBe(false);
  });

  it('subscribes every component that reads a report flag', () => {
    const src = resolve(__dirname, '../..');
    const readers = [...Object.values(MAP).map((fn) => fn.name), 'seoAiVisibilityTabEnabled'];
    const pattern = new RegExp(`\\b(${readers.join('|')})\\(\\)`);
    const files = (readdirSync(join(src), { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !/\.(spec|test)\./.test(f));
    let count = 0;
    for (const file of files) {
      const text = readFileSync(join(src, file), 'utf8');
      for (const name of NAMES) expect(text.includes(`NEXT_PUBLIC_${name}`), file).toBe(false);
      if (file.endsWith(join('lib', 'seo', 'flags.ts')) || !pattern.test(text)) continue;
      count += 1;
      expect(text.includes('useSeoRuntimeFlags();'), file).toBe(true);
    }
    expect(count).toBeGreaterThanOrEqual(12);
  });
});
