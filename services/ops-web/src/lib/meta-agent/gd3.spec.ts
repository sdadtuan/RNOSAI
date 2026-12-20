import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BreakerView, CrDetailView, KillSwitchView, TokenView } from '@/components/meta-agent/Gd3Parts';
import { buildMetaAgentNav } from '@/components/ops-nav-meta-agent';
import { ConsoleApiError, GD3_FLAG_OFF_CODES } from './console';
import {
  countdown,
  crAction,
  crButtons,
  crStatusView,
  evidenceReady,
  gd3Can,
  gd3ErrorText,
  killCan,
  killConfirmReady,
  listChangeRequests,
  reasonReady,
  scopeClassView,
  UNDO_CLOSED_TEXT,
  undoExpiredHint,
  type CrDetail,
} from './gd3';

const NOW = new Date('2026-12-20T10:00:00Z');
const in15 = new Date(NOW.getTime() + 15 * 60_000).toISOString();
const in24h = new Date(NOW.getTime() + 24 * 3600_000).toISOString();
const ago = new Date(NOW.getTime() - 60_000).toISOString();

function cr(over: Partial<CrDetail> = {}): CrDetail {
  return {
    id: '11111111-2222-3333-4444-555555555555',
    client_id: 'c',
    status: 'PENDING_APPROVAL',
    risk_level: 'R3',
    source: 'agent',
    action: 'budget_change',
    change_type: 'budget',
    object_level: 'adset',
    external_object_id: 'as-1',
    external_account_id: 'act_1',
    old_value: 100,
    new_value: 130,
    currency: 'VND',
    execute_after: in15,
    expires_at: in24h,
    undo_until: null,
    executed_at: null,
    verification_status: null,
    parent_cr_id: null,
    autonomy_level: 'L1',
    submitted_by: 'agent',
    created_at: ago,
    updated_at: ago,
    diff: null,
    account_timezone: 'Asia/Ho_Chi_Minh',
    execution_error: null,
    policy_version: 'v1',
    meta_response: null,
    items: [],
    signatures: [],
    missing_steps: [['approver', 'admin_tenant']],
    approvers: null,
    undo_open: false,
    rollback_waits_for_person: false,
    ...over,
  };
}

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('GĐ3 D13: quyền theo vai trò (chỉ ẩn/hiện, máy chủ quyết định)', () => {
  it('account_manager chỉ xem và huỷ; media_buyer duyệt; nâng mức cần approver/admin; fact chỉ admin', () => {
    expect(gd3Can(['account_manager'], 'view')).toBe(true);
    expect(gd3Can(['account_manager'], 'approve')).toBe(false);
    expect(gd3Can(['media_buyer'], 'approve')).toBe(true);
    expect(gd3Can(['media_buyer'], 'promotion_request')).toBe(false);
    expect(gd3Can(['approver'], 'promotion_confirm')).toBe(true);
    expect(gd3Can(['approver'], 'fact')).toBe(false);
    expect(gd3Can(['admin_tenant'], 'fact')).toBe(true);
    expect(gd3Can([], 'view')).toBe(false);
    expect(gd3Can(undefined, 'view')).toBe(false);
  });

  it('kill switch: bật K1 cần approver/admin, tắt K1 chỉ admin; K2–K5 media_buyer bật được nhưng không tắt được', () => {
    expect(killCan(['media_buyer'], 'K1', 'activate')).toBe(false);
    expect(killCan(['approver'], 'K1', 'activate')).toBe(true);
    expect(killCan(['approver'], 'K1', 'deactivate')).toBe(false);
    expect(killCan(['admin_tenant'], 'K1', 'deactivate')).toBe(true);
    expect(killCan(['media_buyer'], 'K3', 'activate')).toBe(true);
    expect(killCan(['media_buyer'], 'K3', 'deactivate')).toBe(false);
  });

  it('nút CR theo trạng thái: chờ duyệt có Duyệt/Sửa/Từ chối/Huỷ; MONITORING có Hoàn tác; undo chỉ trong cửa sổ 24 giờ', () => {
    expect(crButtons(cr(), ['approver'], NOW)).toEqual({
      approve: true,
      editApprove: true,
      reject: true,
      cancel: true,
      rollback: false,
      undo: false,
    });
    expect(crButtons(cr(), ['account_manager'], NOW)).toMatchObject({ approve: false, cancel: true });
    expect(crButtons(cr({ status: 'MONITORING', undo_until: in24h, undo_open: true }), ['media_buyer'], NOW)).toMatchObject({
      rollback: true,
      undo: true,
      approve: false,
    });
    expect(crButtons(cr({ status: 'MONITORING', undo_until: ago, undo_open: true }), ['media_buyer'], NOW).undo).toBe(false);
  });

  it('kill switch hai bước: phải gõ đúng mã cấp và có lý do', () => {
    expect(killConfirmReady('K2', 'k2', 'sự cố')).toBe(true);
    expect(killConfirmReady('K2', 'K3', 'sự cố')).toBe(false);
    expect(killConfirmReady('K2', 'K2', '  ')).toBe(false);
  });

  it('từ chối thiếu lý do và fact thiếu bằng chứng không gửi được', () => {
    expect(reasonReady('   ')).toBe(false);
    expect(reasonReady('sai ngân sách')).toBe(true);
    expect(evidenceReady('')).toBe(false);
    expect(evidenceReady('CR kiểm thử 1234')).toBe(true);
  });
});

describe('GĐ3 D13: hiển thị', () => {
  it('đếm ngược trễ 15 phút và 24 giờ; mốc đã qua; không có mốc là "Chưa chốt"', () => {
    expect(countdown(in15, NOW)).toBe('còn 15 phút 00 giây');
    expect(countdown(in24h, NOW)).toBe('còn 24 giờ 00 phút');
    expect(countdown(ago, NOW)).toBe('đã qua');
    expect(countdown(null, NOW)).toBe('Chưa chốt');
  });

  it('nhãn trạng thái tiếng Việt, token_scopes trống chặn ghi và nói rõ lý do', () => {
    expect(crStatusView('PENDING_APPROVAL').label).toBe('Chờ duyệt');
    expect(crStatusView('ROLLED_BACK').label).toBe('Đã hoàn tác');
    const view = scopeClassView('unknown', []);
    expect(view.label).toContain('chặn ghi');
    expect(view.note).toContain('token_scopes trống');
    expect(scopeClassView('write_capable', ['ads_management']).note).toBeUndefined();
  });

  it('mã lỗi cờ GĐ3 được coi là "Tính năng đang tắt"; lỗi khác có câu tiếng Việt', () => {
    expect(GD3_FLAG_OFF_CODES).toContain('gd3_kill_switch_disabled');
    expect(gd3ErrorText(new ConsoleApiError('flag_off', 'gd3_cr_disabled', 404))).toBe('Tính năng đang tắt.');
    expect(gd3ErrorText(new ConsoleApiError('validation', 'evidence_required', 400))).toContain('Chưa ghi gì');
    expect(gd3ErrorText(new ConsoleApiError('forbidden', 'k0_not_via_api', 403))).toContain('K0');
    expect(gd3ErrorText(new ConsoleApiError('conflict', 'undo_window_closed', 409))).toContain('24 giờ');
    expect(gd3ErrorText(new ConsoleApiError('forbidden', 'xyz_forbidden', 403))).toContain('không được');
  });
});

describe('GĐ3 D13: màn hình (render tĩnh)', () => {
  const noop = () => undefined;

  it('chi tiết CR: người duyệt thấy nút; account_manager chỉ thấy Huỷ; có đếm ngược', () => {
    const forApprover = html(createElement(CrDetailView, { cr: cr(), roles: ['approver'], now: NOW, onAction: noop }));
    expect(forApprover).toContain('Duyệt');
    expect(forApprover).toContain('Sửa rồi duyệt');
    expect(forApprover).toContain('Từ chối');
    expect(forApprover).toContain('còn 15 phút');
    expect(forApprover).toContain('Còn thiếu chữ ký');
    const forAm = html(createElement(CrDetailView, { cr: cr(), roles: ['account_manager'], now: NOW, onAction: noop }));
    expect(forAm).not.toContain('Sửa rồi duyệt');
    expect(forAm).toContain('Huỷ CR');
  });

  it('chi tiết CR hoàn tác bị chốt chặn C6 giữ lại thì nói rõ đang chờ người', () => {
    const out = html(
      createElement(CrDetailView, {
        cr: cr({ source: 'rollback', rollback_waits_for_person: true, parent_cr_id: '99999999-0000-0000-0000-000000000000' }),
        roles: ['approver'],
        now: NOW,
        onAction: noop,
      }),
    );
    expect(out).toContain('gd3-c6-hold');
    expect(out).toContain('C6');
    expect(out).toContain('CR gốc');
  });

  it('kill switch: K0 chỉ hiện trạng thái, không có nút; nút K1 theo vai trò', () => {
    const data = { ok: true as const, k0: { engaged: false }, switches: [{ level: 'K1', scope_id: null, reason: 'test', actor: 'a', activated_at: ago }], levels: [] };
    const approver = html(createElement(KillSwitchView, { data, roles: ['approver'], onAction: noop }));
    expect(approver).toContain('K0 — đang tắt');
    expect(approver).not.toContain('Bật K0');
    expect(approver).toContain('Bật K1');
    expect(approver).not.toContain('Tắt K1');
    const admin = html(createElement(KillSwitchView, { data, roles: ['admin_tenant'], onAction: noop }));
    expect(admin).toContain('Tắt K1');
    const am = html(createElement(KillSwitchView, { data, roles: ['account_manager'], onAction: noop }));
    expect(am).not.toContain('Bật K');
  });

  it('cầu dao: chỉ hiện nút đặt lại khi được phép và cầu dao đang mở', () => {
    const data = {
      ok: true as const,
      breakers: [
        { code: 'CB-01', scope: 'tenant', scope_id: null, state: 'open', opened_at: ago, reason: 'spend', updated_at: ago },
        { code: 'CB-02', scope: 'tenant', scope_id: null, state: 'closed', opened_at: null, reason: null, updated_at: ago },
      ],
      catalog: [{ code: 'CB-01', name: 'Chi tiêu bất thường', scopes: ['tenant'], admin_only: false, close_rule: 'manual' }],
    };
    expect(html(createElement(BreakerView, { data, canReset: true, onReset: noop })).match(/Đặt lại/g)).toHaveLength(1);
    expect(html(createElement(BreakerView, { data, canReset: false, onReset: noop }))).not.toContain('Đặt lại');
  });

  it('bảng token không có token hay credential_ref, nói rõ khi token_scopes trống', () => {
    const out = html(
      createElement(TokenView, {
        rows: [
          {
            client_id: 'c',
            external_account_id: 'act_1',
            display_name: 'TK 1',
            status: 'active',
            token_scopes: [],
            token_status: 'valid',
            token_expires_at: null,
            last_token_refresh_at: null,
            has_encrypted_token: true,
            scope_class: 'unknown',
          },
        ],
      }),
    );
    expect(out).toContain('token_scopes trống');
    expect(out).not.toMatch(/credential_ref|access_token/);
  });
});

describe('GĐ3 D13: gọi API qua NestJS', () => {
  it('danh sách CR và thao tác đi qua /api/v1/meta-agent, thân yêu cầu không có actor/tenant', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true, rows: [], next_cursor: null, access: { roles: ['approver'] } }), { status: 200 });
      }),
    );
    await listChangeRequests('tok', { status: 'PENDING_APPROVAL' });
    await crAction('tok', 'abc', 'reject', { reason: 'sai' });
    expect(calls[0].url).toContain('/api/v1/meta-agent/change-requests?status=PENDING_APPROVAL');
    expect(calls[1].url).toContain('/api/v1/meta-agent/change-requests/abc/reject');
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ reason: 'sai' });
  });

  it('cờ máy chủ tắt (404 gd3_*_disabled) thành lỗi flag_off', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'gd3_cr_disabled' }), { status: 404 })));
    await expect(listChangeRequests('tok')).rejects.toMatchObject({ kind: 'flag_off', code: 'gd3_cr_disabled' });
  });
});

describe('GĐ3 D13: menu', () => {
  const user = { id: 1, email: 'a@b.c', caps: [{ section: 'crm_facebook_ads', action: 'view' }] } as never;

  it('cờ trang GĐ3 tắt thì không có mục Policy & tự chủ / An toàn GĐ3; bật thì có', () => {
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_ENABLED', '1');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED', '0');
    const off = (buildMetaAgentNav(user)?.children ?? []).map((c) => c.id);
    expect(off).toContain('maa-hub');
    expect(off).not.toContain('maa-gd3-safety');
    expect(off).not.toContain('maa-gd3-autonomy');
    vi.stubEnv('NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED', '1');
    const on = (buildMetaAgentNav(user)?.children ?? []).map((c) => c.id);
    expect(on).toContain('maa-gd3-safety');
    expect(on).toContain('maa-gd3-autonomy');
  });
});

describe('GĐ3 D14: hết cửa sổ hoàn tác nhanh 24 giờ', () => {
  const noop = () => undefined;
  const expired = (over: Partial<CrDetail> = {}) => cr({ status: 'MONITORING', undo_until: ago, undo_open: true, ...over });

  it('nút Hoàn tác đang hiện: chỉ dẫn sang rollback thường và làm nổi bật nút', () => {
    const hint = undoExpiredHint(expired(), ['media_buyer'], NOW);
    expect(hint).toEqual({ text: expect.stringContaining('Dùng nút Hoàn tác (rollback thường'), pointToRollback: true });
    const out = renderToStaticMarkup(createElement(CrDetailView, { cr: expired(), roles: ['media_buyer'], now: NOW, onAction: noop }));
    expect(out).toContain('gd3-undo-expired');
    expect(out).toContain('maa-highlight');
    expect(out).not.toContain('Hoàn tác nhanh</button>');
    expect(undoExpiredHint(cr({ status: 'MONITORING', undo_until: in24h, undo_open: true }), ['media_buyer'], NOW)).toBeNull();
    expect(undoExpiredHint(cr({ status: 'MONITORING', undo_until: in24h, undo_open: true }), ['media_buyer'], NOW, true)?.pointToRollback).toBe(true);
  });

  it('nút Hoàn tác không hiện (vai trò hoặc trạng thái): chỉ giải thích, không nổi bật nút nào', () => {
    const am = undoExpiredHint(expired(), ['account_manager'], NOW);
    expect(am).toEqual({ text: expect.stringContaining('báo người có quyền duyệt'), pointToRollback: false });
    const done = undoExpiredHint(expired({ status: 'VERIFIED' }), ['approver'], NOW);
    expect(done).toEqual({ text: expect.stringContaining('không còn ở trạng thái theo dõi'), pointToRollback: false });
    const out = renderToStaticMarkup(createElement(CrDetailView, { cr: expired(), roles: ['account_manager'], now: NOW, onAction: noop }));
    expect(out).toContain('gd3-undo-expired');
    expect(out).not.toContain('maa-highlight');
    expect(out).not.toContain('gd3-rollback');
    expect(gd3ErrorText(new ConsoleApiError('conflict', 'undo_window_closed', 409))).toContain(UNDO_CLOSED_TEXT);
  });
});
