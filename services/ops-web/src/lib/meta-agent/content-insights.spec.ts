import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContentInsightsPanels } from '@/components/meta-agent/ContentInsightsScreen';
import { canProposeBoost, canViewInsights } from './content-insights';

const posts = [{
  id: 'i1', job_id: 'j1', target_id: 't1', channel: 'fb_page', meta_object_id: '111',
  date: '2026-12-30', metrics: { reach: 12, engagement: null, clicks: 3 },
}];
const ranking = [{
  job_id: 'j1', channel: 'fb_page', objective: 'awareness', rank_metric: 'reach',
  rank_value: 12, client_median: 8, percentile: 90, eligible_for_boost: false,
  reason: 'top_post_percentile_unset',
}];
const proposals = [{
  id: 'p1', job_id: 'j1', status: 'PROPOSED', requires_ca3: true, ai_disclosure_required: true,
  ai_disclosure_note: 'cần kiểm khi tạo ad thật', blocked_reason: 'kill_switch_active:K1', cr_id: null,
  manual_note: null, ad_account_id: null, daily_budget: 10, duration_days: 2, currency: 'VND',
  caption_excerpt: 'Bài giới thiệu.', channel: 'fb_page', permalink: 'https://example.invalid/p',
  rank_metric: 'reach', rank_value: 12, client_median: 8, percentile: 90,
}];
const report = {
  sentences: ['Đã đăng 1 bài.'],
  published: [{ job_id: 'j1', channel: 'fb_page' }],
  boost_results: [{ proposal_id: 'p1', label: 'chỉ báo yếu', confidence: 'thấp' }],
  limits: [],
};

describe('Content Agent E10 ops-web', () => {
  it('caps xem insights và đề xuất boost', () => {
    expect(canViewInsights(['content_insights:view'])).toBe(true);
    expect(canProposeBoost(['content_insights:view'])).toBe(false);
    expect(canProposeBoost(['content_boost:propose'])).toBe(true);
  });

  it('render bảng insights, xếp hạng, CA3, form xác nhận và nhãn chỉ báo yếu', () => {
    const html = renderToStaticMarkup(createElement(ContentInsightsPanels, {
      caps: ['content_insights:view', 'content_boost:propose'],
      posts, ranking, reasons: ['top_post_percentile_unset', 'insufficient_data'],
      proposals, report, insightsEnabled: true,
    }));
    expect(html).toContain('Insights theo bài');
    expect(html).toContain('Xếp hạng theo pillar');
    expect(html).toContain('top_post_percentile_unset');
    expect(html).toContain('CA3');
    expect(html).toContain('cần kiểm');
    expect(html).toContain('Xác nhận đề xuất');
    expect(html).toContain('chỉ báo yếu');
    expect(html).toContain('Bài giới thiệu.');
    expect(html).toContain('fb_page');
    expect(html).toContain('https://example.invalid/p');
    expect(html).toContain('trung vị 8');
    expect(html).toContain('10 VND');
    expect(html).toContain('kill_switch_active:K1');
    expect(html).not.toContain('Threads');
    expect(html).not.toContain('Group');
    expect(html).not.toContain('ACTIVE');
  });

  it('ẩn khi cờ E10 tắt và ẩn nút xác nhận khi thiếu cap', () => {
    const hidden = renderToStaticMarkup(createElement(ContentInsightsPanels, {
      caps: ['content_insights:view'], posts, ranking, reasons: [], proposals, report, insightsEnabled: false,
    }));
    expect(hidden).toBe('');
    const viewOnly = renderToStaticMarkup(createElement(ContentInsightsPanels, {
      caps: ['content_insights:view'], posts, ranking, reasons: [], proposals, report, insightsEnabled: true,
    }));
    expect(viewOnly).not.toContain('Xác nhận đề xuất');
  });

  it('hiện nút huỷ cho CR_PENDING_MANUAL và lỗi thao tác', () => {
    const html = renderToStaticMarkup(createElement(ContentInsightsPanels, {
      caps: ['content_insights:view', 'content_boost:propose'],
      posts, ranking, reasons: [], insightsEnabled: true, report,
      proposals: [{
        ...proposals[0], status: 'CR_PENDING_MANUAL', manual_note: 'cần tạo CR nháp thủ công',
        blocked_reason: 'cần tạo CR nháp thủ công',
      }],
      actionError: 'boost_cap_exceeded',
    }));
    expect(html).toContain('Huỷ xác nhận');
    expect(html).toContain('boost_cap_exceeded');
  });
});
