/** @vitest-environment jsdom */
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeatureFlagAdminView } from '@/components/feature-flags/FeatureFlagAdminView';
import type { FlagCard } from './admin-view';

const planning: FlagCard = {
  name: 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED',
  label: 'Lập kế hoạch nội dung',
  enabled: false,
  source: 'default_off',
  dangerous: false,
  prerequisites: [{ id: 'migration:content-e2-planning', ok: true, blocking: true, hint: 'Áp migration' }],
  depends_on: [],
  dependents: [],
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

afterEach(() => {
  cleanup();
  document.body.style.overflow = '';
});

function renderView(overrides: Partial<Parameters<typeof FeatureFlagAdminView>[0]> = {}) {
  return render(
    createElement(FeatureFlagAdminView, {
      flags: [planning, publishReal],
      canWrite: true,
      safety: {},
      ...overrides,
    }),
  );
}

describe('feature flag admin popup', () => {
  it('opens a centered confirm dialog when Bật is clicked and focuses the reason field', () => {
    renderView();
    fireEvent.click(screen.getAllByRole('button', { name: 'Bật' })[0]);
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain(planning.name);
    expect(dialog.textContent).toContain('Lý do tối thiểu 5 ký tự');
    expect(document.activeElement).toBe(screen.getByLabelText('Lý do'));
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('closes the dialog with Hủy or Escape', () => {
    renderView();
    fireEvent.click(screen.getAllByRole('button', { name: 'Bật' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.style.overflow).not.toBe('hidden');

    fireEvent.click(screen.getAllByRole('button', { name: 'Bật' })[0]);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('enables confirm only after a long enough reason', () => {
    renderView();
    fireEvent.click(screen.getAllByRole('button', { name: 'Bật' })[0]);
    const confirm = screen.getByRole('button', { name: 'Xác nhận' });
    expect(confirm).toHaveProperty('disabled', true);
    expect(screen.getByRole('dialog').textContent).toMatch(/lý do/i);
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'abcd' } });
    expect(screen.getByRole('button', { name: 'Xác nhận' })).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'bat thu' } });
    expect(screen.getByRole('button', { name: 'Xác nhận' })).toHaveProperty('disabled', false);
  });

  it('keeps dangerous confirm disabled until the flag name is typed', () => {
    renderView({ flags: [publishReal] });
    fireEvent.click(screen.getByRole('button', { name: 'Bật' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Gõ đúng tên cờ để xác nhận');
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'bat thu' } });
    expect(screen.getByRole('button', { name: 'Xác nhận' })).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('Xác nhận tên cờ'), { target: { value: publishReal.name } });
    expect(screen.getByRole('button', { name: 'Xác nhận' })).toHaveProperty('disabled', false);
  });

  it('keeps the config reason and the popup reason independent', () => {
    renderView();
    fireEvent.change(screen.getByLabelText('Lý do lưu cấu hình'), { target: { value: 'luu pilot' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Bật' })[0]);
    expect((screen.getByLabelText('Lý do') as HTMLInputElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'bat thu' } });
    expect((screen.getByLabelText('Lý do lưu cấu hình') as HTMLInputElement).value).toBe('luu pilot');
  });

  it('shows the API error when toggle fails', async () => {
    const onToggle = vi.fn(async () => {
      throw new Error('default_tenant_required');
    });
    renderView({ onToggle });
    fireEvent.click(screen.getAllByRole('button', { name: 'Bật' })[0]);
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'bat thu' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => {
      expect(screen.getByText('default_tenant_required')).toBeTruthy();
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('asks for a reason in the popup before manual attestation', async () => {
    const onAttest = vi.fn(async () => undefined);
    renderView({ flags: [publishReal], onAttest });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận thủ công' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onAttest).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Lý do'), { target: { value: 'xac nhan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => {
      expect(onAttest).toHaveBeenCalledWith(publishReal, 'xac nhan');
    });
  });
});
