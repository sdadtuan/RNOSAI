import { describe, expect, it } from 'vitest';
import {
  acceptanceRate,
  actionSummary,
  canDecideRow,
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
  restrictToClients,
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
    expect(canDecideRow(late, true, NOW)).toBe(false);
    expect(canDecideRow(row(), true, NOW)).toBe(true);
  });

  it('decided rows and viewers never get decision buttons', () => {
    expect(canDecideRow(row({ status: 'accepted_manual' }), true, NOW)).toBe(false);
    expect(canDecideRow(row({ status: 'từ chối' }), true, NOW)).toBe(false);
    expect(canDecideRow(row(), false, NOW)).toBe(false);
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
  it('a client-restricted staff user only sees those clients', () => {
    const rows = [row({ id: 'a', client_id: 'client-a' }), row({ id: 'b', client_id: 'client-b' })];
    expect(restrictToClients(rows, ['client-a']).map((r) => r.id)).toEqual(['a']);
    expect(restrictToClients(rows, []).map((r) => r.id)).toEqual(['a', 'b']);
    expect(restrictToClients(rows, undefined)).toHaveLength(2);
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
    expect(feedbackErrorText(new RecommendationsApiError('forbidden', 'tenant_scope_denied', 403))).toContain('không còn chờ duyệt');
  });
});
