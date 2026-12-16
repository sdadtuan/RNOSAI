import { describe, expect, it } from 'vitest';
import {
  acceptanceRate,
  actionSummary,
  canAcceptRow,
  canDecideRow,
  clientLabel,
  confidenceView,
  countByStatus,
  effectiveStatus,
  failureMessage,
  feedbackErrorText,
  filterByStatus,
  impactSummary,
  maskPii,
  NOT_SET,
  policyView,
  RecommendationsApiError,
  riskView,
  statusView,
  type RecommendationRow,
} from './recommendations';

const NOW = new Date('2026-12-16T05:00:00Z');
const FUTURE = '2026-12-17T05:00:00Z';
const PAST = '2026-12-15T05:00:00Z';

function row(patch: Partial<RecommendationRow> = {}): RecommendationRow {
  return {
    id: '00000000-0000-4000-8000-0000000000c1',
    client_id: 'client-a',
    ad_account_id: 'act_1',
    type: 'budget',
    object_id: 'cmp_1',
    action: { old: 5000000, new: 4600000, children: [] },
    reason: 'CPL tăng',
    expected_impact: { low: null, high: null },
    confidence: 'thấp',
    risk_level: 'chua_cau_hinh',
    playbook_code: 'FR-6.1',
    status: 'chờ duyệt',
    expires_at: FUTURE,
    created_at: PAST,
    weak_label: null,
    policy: null,
    can_decide: true,
    ...patch,
  };
}

describe('null shows "Chưa chốt", never 0', () => {
  it('risk, confidence, impact and action', () => {
    expect(riskView('chua_cau_hinh').label).toBe(NOT_SET);
    expect(riskView(null).label).toBe(NOT_SET);
    expect(riskView('R3').label).toBe('R3');
    expect(confidenceView(null).label).toBe(NOT_SET);
    expect(impactSummary({ low: null, high: null })).toBe(NOT_SET);
    expect(impactSummary(null)).toBe(NOT_SET);
    expect(actionSummary({ old: null, new: 4 })).toBe(NOT_SET);
    expect(actionSummary(null)).toBe(NOT_SET);
  });

  it('acceptance rate is null with no feedback, not 0%', () => {
    expect(acceptanceRate([])).toEqual({ pct: null, decided: 0 });
    expect(acceptanceRate([{ decision: 'reject', n: 2 }])).toEqual({ pct: 0, decided: 2 });
    expect(
      acceptanceRate([
        { decision: 'accept', n: 3 },
        { decision: 'edit_accept', n: 1 },
        { decision: 'reject', n: 4 },
      ]),
    ).toEqual({ pct: 50, decided: 8 });
  });
});

describe('action summary', () => {
  it('shows the change from the numbers in the row and nothing else', () => {
    expect(actionSummary({ old: 5000000, new: 4600000 })).toBe('5.000.000 → 4.600.000 ₫ (−8%)');
    expect(actionSummary({ old: '3000000', new: '3450000' })).toBe('3.000.000 → 3.450.000 ₫ (+15%)');
    expect(actionSummary({ old: 0, new: 100 })).toBe('0 → 100 ₫');
  });
});

describe('status and permissions', () => {
  it('colours each stored status and keeps unknown text visible', () => {
    expect(statusView('chờ duyệt').tone).toBe('info');
    expect(statusView('accepted_manual').tone).toBe('ok');
    expect(statusView('từ chối').tone).toBe('error');
    expect(statusView('hoãn').tone).toBe('warn');
    expect(statusView('hết hạn').tone).toBe('dark');
    expect(statusView('lạ')).toEqual({ label: 'lạ', tone: 'muted' });
    expect(statusView(null).label).toBe(NOT_SET);
  });

  it('a pending row past its expiry is shown as expired and cannot be decided', () => {
    const late = row({ expires_at: PAST });
    expect(effectiveStatus(late, NOW)).toBe('hết hạn');
    expect(canDecideRow(late, NOW)).toBe(false);
    expect(canDecideRow(row(), NOW)).toBe(true);
  });

  it('decided rows and viewers never get decision buttons', () => {
    expect(canDecideRow(row({ status: 'accepted_manual' }), NOW)).toBe(false);
    expect(canDecideRow(row({ status: 'từ chối' }), NOW)).toBe(false);
    expect(canDecideRow(row({ can_decide: false }), NOW)).toBe(false);
    expect(canDecideRow(row({ can_decide: undefined }), NOW)).toBe(false);
  });

  it('a policy DENY row (REJECTED_BY_POLICY) has no accept or postpone buttons even if the server said yes, only reject', () => {
    const denied = row({ policy: { decision: 'DENY', explanation: 'Ad set đang học' }, can_decide: true });
    expect(canAcceptRow(denied, NOW)).toBe(false);
    expect(canDecideRow(denied, NOW)).toBe(true);
    expect(canAcceptRow(row({ policy: { decision: 'REQUIRE_APPROVAL', explanation: '' } }), NOW)).toBe(true);
  });

  it('counts and filters by the effective status', () => {
    const rows = [row(), row({ id: 'b', expires_at: PAST }), row({ id: 'c', status: 'hoãn' })];
    expect(countByStatus(rows, NOW)).toEqual({ 'chờ duyệt': 1, 'hết hạn': 1, hoãn: 1 });
    expect(filterByStatus(rows, 'hết hạn', NOW).map((r) => r.id)).toEqual(['b']);
    expect(filterByStatus(rows, 'all', NOW)).toHaveLength(3);
  });
});

describe('policy never shows ALLOW_AUTO', () => {
  it('maps every value and hides the auto result', () => {
    expect(policyView(null).label).toBe('Chưa đánh giá policy');
    expect(policyView({ decision: 'DENY', explanation: '' }).tone).toBe('error');
    expect(policyView({ decision: 'REQUIRE_APPROVAL', explanation: '' }).label).toBe('Cần duyệt');
    const auto = policyView({ decision: 'ALLOW_AUTO', explanation: '' });
    expect(auto.label).toBe('Cần duyệt');
    expect(JSON.stringify(auto)).not.toContain('ALLOW_AUTO');
  });
});

describe('isolation and privacy', () => {
  it('the browser does not filter clients: that is the server job, so the module exposes no such helper', async () => {
    const mod = (await import('./recommendations')) as Record<string, unknown>;
    expect(mod.restrictToClients).toBeUndefined();
    expect(mod.recommendationCapsHeader).toBeUndefined();
  });

  it('the client column shows the name from the API, or a short code, never another API call', () => {
    expect(clientLabel({ client_id: 'a1c10000-0000-4000-8000-0000000019c1', client_name: 'Khách mẫu A1' })).toBe('Khách mẫu A1');
    expect(clientLabel({ client_id: 'a1c10000-0000-4000-8000-0000000019c1', client_name: '  ' })).toBe('Khách a1c10000');
    expect(clientLabel({ client_id: 'a1c10000-0000-4000-8000-0000000019c1' })).toBe('Khách a1c10000');
  });

  it('masks email and phone numbers in free text', () => {
    const text = maskPii('Liên hệ an@example.com hoặc 0901234567 và +84 912 345 678');
    expect(text).not.toMatch(/@example\.com/);
    expect(text).not.toMatch(/0901234567|912 345 678/);
    expect(text).toContain('[email]');
    expect(maskPii(null)).toBe('');
  });
});

describe('error text', () => {
  it('maps API failures to a state, not a blank page', () => {
    expect(failureMessage(new RecommendationsApiError('flag_off', 'recommendations_disabled', 200)).kind).toBe('flag_off');
    expect(failureMessage(new RecommendationsApiError('forbidden', 'missing_cap', 403)).kind).toBe('forbidden');
    expect(failureMessage(new Error('network')).kind).toBe('error');
    expect(feedbackErrorText(new RecommendationsApiError('error', 'reason_required', 200))).toBe('Cần nhập lý do từ chối.');
    expect(failureMessage(new RecommendationsApiError('auth', 'Unauthorized', 401)).kind).toBe('auth');
    expect(failureMessage(new RecommendationsApiError('tenant', 'tenant_ambiguous', 403)).kind).toBe('tenant');
    expect(feedbackErrorText(new RecommendationsApiError('error', 'recommendation_expired', 409))).toContain('hết hạn');
    expect(feedbackErrorText(new RecommendationsApiError('error', 'rejected_by_policy', 409))).toContain('DENY');
    expect(feedbackErrorText(new RecommendationsApiError('error', 'not_pending', 409))).toContain('không còn chờ duyệt');
    expect(feedbackErrorText(new RecommendationsApiError('error', 'not_found', 404))).toContain('Không tìm thấy');
  });
});
