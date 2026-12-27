import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContentCa1AutoPanels } from '@/components/meta-agent/ContentCa1AutoScreen';
import { autoLabel, canManageCa1Auto, canQuickTakedown, canViewCa1Auto } from './content-ca1-auto';

const log = [{
  id: 'l1',
  content_item_id: 'i1',
  mode: 'auto',
  decision: 'approved',
  trust_score: 0.9,
  nearest_content_id: 'n1',
  similarity: 0.2,
  checks: {
    compliance_and_template: { pass: true },
    no_price_claim: { pass: true },
    no_real_person_or_photoreal: { pass: true },
    no_sac_or_restricted: { pass: true },
    trust_score: { pass: true },
    dedup: { pass: true },
  },
}];
const scores = [{
  id: 't1', template_id: 'tpl', pillar_id: null, shadow_posts: 4,
  agreement_rate: 0.75, reject_rate: 0, enabled: false, disabled_reason: 'quick_takedown',
}];
const jobs = [
  { id: 'j1', state: 'PUBLISHED', auto_approved: true, caption: 'Bài giới thiệu.' },
  { id: 'j2', state: 'QUEUED', auto_approved: true, caption: 'Bài chờ đăng.' },
];

describe('Content Agent E11 ops-web', () => {
  it('caps xem, quản lý và gỡ nhanh', () => {
    expect(canViewCa1Auto(['content_ca1_auto:view'])).toBe(true);
    expect(canManageCa1Auto(['content_ca1_auto:view'])).toBe(false);
    expect(canManageCa1Auto(['content_ca1_auto:manage'])).toBe(true);
    expect(canQuickTakedown(['content_ca1_auto:quick_takedown'])).toBe(true);
    expect(autoLabel(true)).toBe('tự duyệt');
  });

  it('render log 6 điều kiện, Trust Score, bật lại, gỡ nhanh và huỷ', () => {
    const html = renderToStaticMarkup(createElement(ContentCa1AutoPanels, {
      caps: ['content_ca1_auto:view', 'content_ca1_auto:manage', 'content_ca1_auto:quick_takedown'],
      log, scores, jobs, enabled: true, role: 'editor',
    }));
    expect(html).toContain('tự duyệt');
    expect(html).toContain('compliance_and_template');
    expect(html).toContain('trust_score');
    expect(html).toContain('n1');
    expect(html).toContain('Bật lại');
    expect(html).toContain('Gỡ nhanh');
    expect(html).toContain('Huỷ');
    expect(html).toContain('quick_takedown');
  });

  it('Approver thấy gỡ nhanh và không thấy bật lại', () => {
    const html = renderToStaticMarkup(createElement(ContentCa1AutoPanels, {
      caps: ['content_ca1_auto:view', 'content_ca1_auto:quick_takedown'],
      log, scores, jobs, enabled: true, role: 'approver',
    }));
    expect(html).toContain('Gỡ nhanh');
    expect(html).not.toContain('Bật lại');
  });

  it('ẩn khi cờ tắt', () => {
    const html = renderToStaticMarkup(createElement(ContentCa1AutoPanels, {
      caps: ['content_ca1_auto:view'], log, scores, jobs, enabled: false, role: 'editor',
    }));
    expect(html).toBe('');
  });
});
