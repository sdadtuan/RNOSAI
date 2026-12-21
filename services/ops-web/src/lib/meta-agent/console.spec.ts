import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConsoleApiError,
  consoleErrorText,
  dictionarySummary,
  fetchAuditPdf,
  fetchPreflight,
  levelChangeOptions,
  levelView,
  paramStatusView,
  ruleResults,
  saveAutonomy,
  selectableLevels,
  severityView,
  showValue,
  toFailure,
  validateAdAccount,
  validateClient,
  validateObjectId,
  validatePlaybookCode,
  validateUntil,
  verdictView,
  writableLevels,
  groupParams,
  paramGroup,
  llmStateView,
  percent,
} from './console';

const manager = { can_manage_autonomy: true, can_lower_autonomy: true, max_level: 'L1', audit_log_enabled: true };
const lowerOnly = { can_manage_autonomy: false, can_lower_autonomy: true, max_level: 'L1', audit_log_enabled: true };

describe('hiển thị giá trị chưa chốt', () => {
  it('null, rỗng và không có đều là "Chưa chốt", không phải 0', () => {
    expect(showValue(null)).toBe('Chưa chốt');
    expect(showValue(undefined)).toBe('Chưa chốt');
    expect(showValue('  ')).toBe('Chưa chốt');
    expect(showValue(0)).toBe('0');
    expect(showValue(NaN)).toBe('Chưa chốt');
  });
  it('tham số chưa có số nhận nhãn Chưa chốt', () => {
    expect(paramStatusView('null').label).toBe('Chưa chốt');
    expect(paramStatusView('đã chốt').label).toBe('Đã chốt');
    expect(paramStatusView('mặc định đề xuất, cần duyệt').label).toBe('Đề xuất, chờ duyệt');
  });
  it('không có mức tự chủ tự động nào ngoài L0 và L1', () => {
    expect(levelView('L0').label).toContain('L0');
    expect(levelView('L2').label).toBe('Chưa chốt');
    expect(levelView('ALLOW_AUTO').label).toBe('Chưa chốt');
  });
  it('verdict và mức độ lạ không bị tô là đạt', () => {
    expect(verdictView('PASS').tone).toBe('ok');
    expect(verdictView('???').tone).toBe('muted');
    expect(severityView('critical').tone).toBe('error');
    expect(severityView(null).label).toBe('Chưa chốt');
  });
  it('kết quả luật chỉ lấy mã luật và verdict', () => {
    expect(ruleResults([{ rule_id: 'PF-01', verdict: 'warn', secret: 'x' }, { verdict: 'PASS' }, 'bad'])).toEqual([
      { rule: 'PF-01', verdict: 'WARN' },
    ]);
    expect(ruleResults(null)).toEqual([]);
  });
  it('từ điển chỉ là số lượng, thiếu thì Chưa chốt', () => {
    const rows = [{ client_id: 'c1', severity: 'high', terms: 4 }];
    expect(dictionarySummary('c1', rows)).toBe('high: 4');
    expect(dictionarySummary('c2', rows)).toBe('Chưa chốt');
  });
});

describe('nút chỉ hiện khi hợp lệ và có quyền', () => {
  it('quản lý thấy L0 và L1, người chỉ hạ chỉ thấy L0, không quyền thì không có gì', () => {
    expect(selectableLevels(manager)).toEqual(['L0', 'L1']);
    expect(selectableLevels(lowerOnly)).toEqual(['L0']);
    expect(selectableLevels({ can_manage_autonomy: false, can_lower_autonomy: false, max_level: 'L1' })).toEqual([]);
    expect(selectableLevels({ ...manager, max_level: 'L0' })).toEqual(['L0']);
  });
  it('autonomy.max_level chưa chốt (null) thì chỉ còn L0, giống máy chủ', () => {
    expect(writableLevels(null)).toEqual(['L0']);
    expect(writableLevels('L2')).toEqual(['L0']);
    expect(writableLevels('L1')).toEqual(['L0', 'L1']);
    expect(selectableLevels({ ...manager, max_level: null })).toEqual(['L0']);
    expect(levelChangeOptions('L0', { ...manager, max_level: null })).toEqual([]);
  });
  it('mã lỗi sở hữu Ad account và đối tượng có chữ dễ hiểu', () => {
    expect(consoleErrorText(new ConsoleApiError('forbidden', 'ad_account_scope_denied', 403))).toContain('không gắn với khách');
    expect(consoleErrorText(new ConsoleApiError('forbidden', 'object_scope_denied', 403))).toContain('không thuộc khách');
  });
  it('nút đổi nhanh bỏ mức hiện tại; nhật ký audit tắt thì không có nút nào', () => {
    expect(levelChangeOptions('L0', manager)).toEqual(['L1']);
    expect(levelChangeOptions('L1', lowerOnly)).toEqual(['L0']);
    expect(levelChangeOptions('L0', lowerOnly)).toEqual([]);
    expect(levelChangeOptions('L0', { ...manager, audit_log_enabled: false })).toEqual([]);
  });
});

describe('kiểm tra form', () => {
  it('Ad account, playbook, đối tượng và khách', () => {
    expect(validateAdAccount('')).toBe('Cần nhập Ad account.');
    expect(validateAdAccount('act 1')).not.toBe('');
    expect(validateAdAccount('act_000001')).toBe('');
    expect(validatePlaybookCode('pb-07')).toBe('');
    expect(validatePlaybookCode('PB7')).not.toBe('');
    expect(validateObjectId('cmp_1:x')).toBe('');
    expect(validateObjectId('có dấu')).not.toBe('');
    expect(validateClient('')).toBe('Cần chọn khách.');
  });
  it('ngày hết hạn ghim: để trống được, quá khứ thì lỗi', () => {
    const now = new Date('2026-12-16T00:00:00Z');
    expect(validateUntil('', now)).toBe('');
    expect(validateUntil('2026-12-15T10:00', now)).not.toBe('');
    expect(validateUntil('2026-12-20T10:00', now)).toBe('');
    expect(validateUntil('abc', now)).toBe('Ngày giờ không hợp lệ.');
  });
});

describe('lỗi', () => {
  it('mã lỗi của máy chủ thành câu tiếng Việt, không lộ mã lạ như một lời hứa', () => {
    expect(consoleErrorText(new ConsoleApiError('forbidden', 'lower_only', 403))).toContain('hạ mức');
    expect(consoleErrorText(new ConsoleApiError('forbidden', 'role_forbidden', 403))).toBe('Vai trò của bạn không được xem mục này.');
    expect(consoleErrorText(new ConsoleApiError('forbidden', 'something_else', 403))).toBe('Bạn không có quyền xem mục này.');
    expect(consoleErrorText(new ConsoleApiError('flag_off', 'settings_disabled', 200))).toBe('Tính năng đang tắt.');
    expect(consoleErrorText(new ConsoleApiError('error', 'Internal Server Error', 500))).toBe('Không tải được dữ liệu. Kiểm tra kết nối rồi thử lại.');
    expect(consoleErrorText(new Error('x'))).toContain('Không tải được');
    expect(toFailure(new ConsoleApiError('auth', 'x', 401)).kind).toBe('auth');
  });
});

describe('gọi API: chỉ Bearer, không header quyền', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stub(status: number, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) {
    const fn = vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }));
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  it('ghi mức tự chủ không gửi quyền, tenant hay người thực hiện', async () => {
    const fn = stub(201, { ok: true });
    await saveAutonomy('tok', { client_id: 'c', ad_account_id: 'act_1', level: 'L1' });
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/api/v1/meta-agent/settings/autonomy');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok');
    expect(Object.keys(headers).map((k) => k.toLowerCase()).filter((k) => k.startsWith('x-'))).toEqual([]);
    expect(Object.keys(JSON.parse(String(init.body))).sort()).toEqual(['ad_account_id', 'client_id', 'level']);
  });

  it('ok:false với cờ tắt thành flag_off; 409 thành conflict', async () => {
    stub(200, { ok: false, error: 'preflight_disabled' });
    await expect(fetchPreflight('t')).rejects.toMatchObject({ kind: 'flag_off' });
    stub(409, { error: 'level_unchanged' });
    await expect(saveAutonomy('t', { client_id: 'c', ad_account_id: 'a', level: 'L0' })).rejects.toMatchObject({ kind: 'conflict', code: 'level_unchanged' });
  });

  it('bộ lọc pre-flight đi theo query, thiếu thì không gửi', async () => {
    const fn = stub(200, { ok: true, checks: [], summary: {}, config: [], dictionary: [], clients: [], access: { scope: 'tenant' } });
    await fetchPreflight('t', { client_id: 'abc', verdict: 'WARN' });
    expect(String((fn.mock.calls[0] as unknown[])[0])).toContain('/preflight?client_id=abc&verdict=WARN');
    await fetchPreflight('t');
    expect(String((fn.mock.calls[1] as unknown[])[0]).endsWith('/preflight')).toBe(true);
  });

  it('PDF: JSON lỗi thành ConsoleApiError, PDF thật thành Blob, token không nằm trong URL', async () => {
    const off = stub(200, { ok: false, error: 'audit_full_disabled' });
    await expect(fetchAuditPdf('secret-token')).rejects.toMatchObject({ kind: 'flag_off' });
    expect(String((off.mock.calls[0] as unknown[])[0])).not.toContain('secret-token');
    stub(200, '%PDF-1.4', { 'content-type': 'application/pdf' });
    const blob = await fetchAuditPdf('t');
    expect(blob.size).toBeGreaterThan(0);
  });
});

describe('tab Tham số: tìm và nhóm theo tiền tố', () => {
  const rows = [
    { key: 'llm.daily_cap_usd', value: '50', source: 'owner', status: 'đã chốt' },
    { key: 'autonomy.max_level', value: 'L1', source: 'Phụ lục A', status: 'đã chốt' },
    { key: 'utm.content_holds', value: 'ad_id', source: 'FR-11.3', status: 'đã chốt' },
    { key: 'llm.cap_warn_ratio', value: '0.70', source: 'owner', status: 'đã chốt' },
    { key: 'utm.click_param', value: null, source: 'FR-11.3', status: 'null' },
  ];
  it('tiền tố là phần trước dấu chấm đầu tiên', () => {
    expect(paramGroup('llm.daily_cap_usd')).toBe('llm');
    expect(paramGroup('PB-02.min_hours_since_start')).toBe('PB-02');
    expect(paramGroup('nodot')).toBe('nodot');
  });
  it('gom theo nhóm, giữ thứ tự gốc', () => {
    expect(groupParams(rows, '').map((g) => [g.group, g.rows.length])).toEqual([
      ['llm', 2],
      ['autonomy', 1],
      ['utm', 2],
    ]);
  });
  it('tìm theo tên, giá trị hoặc nguồn; chọn nhóm thì chỉ còn nhóm đó', () => {
    expect(groupParams(rows, 'WARN').flatMap((g) => g.rows.map((r) => r.key))).toEqual(['llm.cap_warn_ratio']);
    expect(groupParams(rows, 'ad_id').flatMap((g) => g.rows.map((r) => r.key))).toEqual(['utm.content_holds']);
    expect(groupParams(rows, 'chưa chốt').flatMap((g) => g.rows.map((r) => r.key))).toEqual(['utm.click_param']);
    expect(groupParams(rows, '', 'utm').map((g) => g.group)).toEqual(['utm']);
    expect(groupParams(rows, 'zzz')).toEqual([]);
  });
});

describe('tab LLM: trạng thái hạn mức', () => {
  it('mỗi trạng thái có chữ riêng; null là Chưa chốt', () => {
    expect(llmStateView('warn').label).toBe('Cảnh báo');
    expect(llmStateView('light_only').label).toBe('Chỉ dùng mô hình nhẹ');
    expect(llmStateView('stopped').tone).toBe('error');
    expect(llmStateView(null).label).toBe('Chưa chốt');
  });
  it('tỷ lệ hiển thị phần trăm, thiếu thì Chưa chốt', () => {
    expect(percent(0.7)).toBe('70%');
    expect(percent(null)).toBe('Chưa chốt');
  });
});
