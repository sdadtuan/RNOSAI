import { isTransientLlmError, isUsableSalesBrief, retryDelayMs, salesBriefToOrchBrief } from './ai-sales-brief.util';

describe('salesBriefToOrchBrief', () => {
  const sales = {
    company_name: 'Trà sữa Demo',
    industry: 'fnb',
    contact_name: 'Tu',
    job_title: 'mkt_director',
    budget_authority: 'direct',
    services: ['item:676'],
    biggest_problem: 'quá vắng khách',
    marketing_goal: 'doanh thu tăng lên 500tr/tháng',
    target_customers: 'học sinh, sinh viên',
    region: 'hồ chí minh',
    channels: ['google', 'facebook'],
    budget_band: '50_100',
    timeline_band: 'this_month',
    call_notes: 'sẵn sàng ký',
  };

  it('normalises the Sales brief without blocking', () => {
    const b = salesBriefToOrchBrief(sales, 'dich-vu-seo-tong-the');
    expect(b.source).toBe('sales_brief');
    expect(b.customer_name).toBe('Trà sữa Demo');
    expect(b.needs).toEqual(['quá vắng khách']);
    expect(b.goals).toEqual(['doanh thu tăng lên 500tr/tháng']);
    expect(b.budget_hint).toBe('50–100 triệu/tháng');
    expect(b.timeline).toBe('Ngay trong tháng');
    expect(b.blocking).toBe(false);
    expect(b.service_slug).toBe('dich-vu-seo-tong-the');
    expect(JSON.stringify(b)).not.toContain('phone');
  });

  it('detects a usable Sales brief', () => {
    expect(isUsableSalesBrief(sales)).toBe(true);
    expect(isUsableSalesBrief({})).toBe(false);
    expect(isUsableSalesBrief(null)).toBe(false);
  });
});

describe('isTransientLlmError', () => {
  it('retries overload, rate limit, gateway errors and timeouts', () => {
    expect(isTransientLlmError('LLM HTTP 503: [{"error":{"code":503,"status":"UNAVAILABLE"}}]')).toBe(true);
    expect(isTransientLlmError('LLM HTTP 429: rate limit exceeded')).toBe(true);
    expect(isTransientLlmError('LLM HTTP 500: internal')).toBe(true);
    expect(isTransientLlmError('LLM HTTP 502: bad gateway')).toBe(true);
    expect(isTransientLlmError('LLM HTTP 504: gateway timeout')).toBe(true);
    expect(isTransientLlmError('LLM timeout sau 120000ms')).toBe(true);
  });

  it('does not retry auth, billing or exhausted credit', () => {
    expect(isTransientLlmError('LLM HTTP 401: invalid_api_key')).toBe(false);
    expect(isTransientLlmError('LLM HTTP 402: billing_not_configured')).toBe(false);
    expect(isTransientLlmError('LLM HTTP 429: {"code":"credit_balance_exhausted","message":"You have no credits remaining."}')).toBe(false);
    expect(isTransientLlmError('LLM HTTP 400: bad request')).toBe(false);
  });

  it('backs off 1, 3, 10 minutes', () => {
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(2)).toBe(180_000);
    expect(retryDelayMs(3)).toBe(600_000);
    expect(retryDelayMs(4)).toBe(600_000);
  });
});
