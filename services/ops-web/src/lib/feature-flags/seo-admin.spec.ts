/** @vitest-environment jsdom */
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api', () => ({ API_BASE: '' }));
vi.mock('@/lib/auth', () => ({ getAccessToken: () => 'tok' }));

import { SeoFlagAdmin } from '@/components/feature-flags/SeoFlagAdmin';

const check = (over = {}) => ({ id: 'c', label: 'Bảng x', status: 'pass', ok: true, blocking: true, reason: 'Đã có bảng.', ...over });
const flag = (name: string, over = {}) => ({
  name, phase: 'GĐ1', label: name, description: 'mô tả', screens: ['MH01'], workflows: [], enabled: false, source: 'default_off',
  dependents: [], prerequisites: [check()], blocked: false, updated_by: null, updated_by_email: null, updated_at: null, last_reason: null, ...over,
});
const FLAGS = [
  flag('A', { enabled: true, source: 'db', dependents: ['B'] }),
  flag('B', { enabled: true, source: 'db' }),
  flag('C', { blocked: true, prerequisites: [check({ status: 'unknown', ok: false })] }),
  flag('D'),
];

function setup(canWrite = true, writeOk = true) {
  const calls: Array<{ url: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/enable-all')) return { ok: true, json: async () => ({ enabled: ['D'], skipped: [{ name: 'A', reason: 'already_enabled' }] }) };
    if (init.method === 'PUT') return { ok: writeOk, json: async () => (writeOk ? {} : { error: 'prerequisites_failed', checks: [check({ reason: 'Thiếu bảng.' })] }) };
    if (url.includes('/audit')) return { ok: true, json: async () => ({ items: [] }) };
    return { ok: true, json: async () => ({ can_write: canWrite, warning: null, flags: FLAGS, legacy_flags: [] }) };
  }));
  render(createElement(SeoFlagAdmin));
  return calls;
}
const card = async (name: string) => within(await screen.findByRole('article', { name }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('SeoFlagAdmin', () => {
  it('disables blocked flags and requires a reason', async () => {
    const calls = setup();
    const c = await card('C');
    expect((c.getByRole('button', { name: 'Bật' }) as HTMLButtonElement).disabled).toBe(true);
    expect(c.getByText('Không kiểm được')).toBeTruthy();
    expect(screen.getByText('Áp dụng cho toàn hệ thống')).toBeTruthy();
    fireEvent.click((await card('D')).getByRole('button', { name: 'Bật' }));
    const confirm = screen.getByRole('button', { name: 'Xác nhận' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'thử nghiệm' } });
    fireEvent.click(confirm);
    await screen.findByText('Đã bật D.');
    expect(calls).toContainEqual({ url: '/api/v1/feature-flags/seo/D', body: { enabled: true, reason: 'thử nghiệm' } });
  });

  it('warns about dependents and shows server errors', async () => {
    setup(true, false);
    fireEvent.click((await card('A')).getByRole('button', { name: 'Tắt' }));
    expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toContain('B');
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'thử nghiệm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await screen.findByText(/Thiếu bảng\./);
  });

  it('shows bulk results and filters history', async () => {
    const calls = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Bật tất cả đủ điều kiện (1)' }));
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'thử nghiệm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await screen.findByText('A: Đang bật sẵn.');
    fireEvent.change(screen.getByLabelText('Lọc lịch sử theo cờ SEO'), { target: { value: 'D' } });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/audit?flag=D'))).toBe(true));
  });

  it('is read-only without write access', async () => {
    setup(false);
    await card('A');
    expect(screen.queryByRole('button', { name: /Bật|Tắt/ })).toBeNull();
  });
});
