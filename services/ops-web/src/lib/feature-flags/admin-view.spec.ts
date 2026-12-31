import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FeatureFlagAdminView } from '@/components/feature-flags/FeatureFlagAdminView';
import { canEnable, confirmReady, filterFlags, type FlagCard } from './admin-view';

const planning: FlagCard = {
  name: 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED',
  label: 'Lập kế hoạch nội dung',
  enabled: false,
  source: 'default_off',
  dangerous: false,
  prerequisites: [{ id: 'migration:content-e2-planning', ok: false, blocking: true, hint: 'Áp migration' }],
  depends_on: [],
  dependents: ['PTT_META_AGENT_CONTENT_GENERATION_ENABLED'],
  last_reason: null,
  updated_by: null,
  updated_at: null,
  restart_required: null,
};

const publishReal: FlagCard = {
  ...planning,
  name: 'PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED',
  label: 'Đăng bài thật',
  dangerous: true,
  prerequisites: [{ id: 'pilot_target_ids', ok: true, blocking: true, hint: 'ok' }],
};

describe('feature flag admin view', () => {
  it('renders groups, prerequisite marks, and locks enable when checks fail', () => {
    const html = renderToStaticMarkup(
      createElement(FeatureFlagAdminView, {
        flags: [planning, publishReal],
        canWrite: true,
        safety: { k0_active: true, k6_active: false, breakers: [{ breaker_code: 'CB-12' }] },
      }),
    );
    expect(html).toContain('GĐ0–GĐ1');
    expect(html).toContain('Content Agent');
    expect(html).toContain('❌');
    expect(html).toContain('thao tác ghi đang bị khóa');
    expect(html).toContain('disabled');
    expect(canEnable(planning)).toBe(false);
    expect(canEnable(publishReal)).toBe(true);
  });

  it('filters by search and dangerous mode', () => {
    expect(filterFlags([planning, publishReal], 'publish_real', 'all', 'all')).toHaveLength(1);
    expect(filterFlags([planning, publishReal], '', 'all', 'dangerous').map((flag) => flag.name)).toEqual([
      publishReal.name,
    ]);
  });

  it('requires a typed flag name before a dangerous enable', () => {
    expect(confirmReady(publishReal, true, 'bat thu', '')).toBe(false);
    expect(confirmReady(publishReal, true, 'bat thu', publishReal.name)).toBe(true);
    const html = renderToStaticMarkup(
      createElement(FeatureFlagAdminView, {
        flags: [publishReal],
        canWrite: true,
        safety: { breakers: [{ breaker_code: 'CB-12' }] },
        pilotTargetIds: ['123'],
      }),
    );
    expect(html).toContain('CB-12');
    expect(html).toContain('PILOT_TARGET_IDS');
  });

  it('hides toggles in read-only mode', () => {
    const html = renderToStaticMarkup(
      createElement(FeatureFlagAdminView, {
        flags: [publishReal],
        canWrite: false,
        safety: {},
      }),
    );
    expect(html).toContain('Chỉ đọc');
    expect(html).not.toContain('>Bật<');
  });
});
