import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContentSafetyPanels, PublishJobDetails } from '@/components/meta-agent/ContentPublishScreen';
import {
  canDeactivateKill,
  canRequestPost,
  canResetBreaker,
  canTakedown,
  canViewKill,
} from './content-safety';
import type { PublishJob } from './content-publish';

const job: PublishJob = {
  id: 'j1',
  client_id: 'c1',
  content_item_id: 'i1',
  variant_id: null,
  target_id: 't1',
  channel: 'fb_page',
  format: 'post',
  planned_at: '2026-12-28T04:00:00Z',
  mode: 'meta_scheduled',
  state: 'META_SCHEDULED',
  hold_reason: null,
  permalink: null,
  published_at: null,
  delay_seconds: null,
  ai_disclosure_required: false,
  ai_disclosure_verified: false,
  ai_disclosure_method: null,
  attempt_count: 1,
  last_error_code: null,
};

describe('Content Agent E9 ops-web', () => {
  it('nút K6 theo cap và tắt chỉ khi có deactivate', () => {
    expect(canViewKill(['content_kill:view'])).toBe(true);
    expect(canDeactivateKill(['content_kill:activate'])).toBe(false);
    expect(canDeactivateKill(['content_kill:deactivate'])).toBe(true);
    expect(canResetBreaker(['content_breaker:reset'])).toBe(true);
    expect(canRequestPost(['content_post:request'])).toBe(true);
    expect(canTakedown(['content:takedown'])).toBe(true);
  });

  it('mở khoá huỷ META_SCHEDULED khi E9 bật, trừ Reels', () => {
    const open = renderToStaticMarkup(createElement(PublishJobDetails, {
      job, manage: true, e9Enabled: true,
    }));
    expect(open).not.toContain('disabled');
    expect(open).not.toContain('thuộc đợt E9');
    const reel = renderToStaticMarkup(createElement(PublishJobDetails, {
      job: { ...job, format: 'reel' }, manage: true, e9Enabled: true,
    }));
    expect(reel).toContain('disabled');
    expect(reel).toContain('Reels');
  });

  it('job PUBLISHED hiện đề xuất R3 và không có Group/Threads', () => {
    const html = renderToStaticMarkup(createElement(PublishJobDetails, {
      job: { ...job, state: 'PUBLISHED' },
      manage: true,
      e9Enabled: true,
      canRequest: true,
    }));
    expect(html).toContain('Đề xuất gỡ bài');
    expect(html).toContain('Đề xuất sửa caption');
    expect(html).toContain('Đề xuất bỏ khai báo AI');
    expect(html).not.toContain('Threads');
    expect(html).not.toContain('Group');
  });

  it('panel K6, danh sách sau K6, CB-12 và duyệt R3', () => {
    const html = renderToStaticMarkup(createElement(ContentSafetyPanels, {
      caps: ['content_kill:view', 'content_kill:activate', 'content_kill:deactivate', 'content_breaker:reset', 'content:takedown'],
      kills: [{ id: 'k1', level: 'K6', scope_id: null }],
      report: {
        groups: {
          stopped_internal: [{ id: 'a1', job_id: 'j1', target_id: 't1', category: 'stopped_internal', kill_level: 'K6', error_code: null }],
          cancelled_on_meta: [],
          cancel_failed: [],
          published_during_kill: [],
        },
        limits: [
          'Bài đã đăng không bị gỡ bởi kill switch; gỡ bài là R3 do người quyết.',
          'Bài hẹn giờ trên Meta có giờ đăng rơi vào thời gian đang huỷ có thể vẫn lên.',
          'Số bài cần huỷ lớn có thể chạm rate limit; huỷ theo giờ đăng gần nhất trước.',
          'Xoá bài hẹn giờ là mất bài trên Meta; khi tắt kill switch phải đẩy lại từ hàng đợi nội bộ.',
        ],
      },
      breakers: [{ id: 'b1', target_id: 't1', state: 'open', reason: 'auth_error', client_id: 'c1' }],
      requests: [{ id: 'r1', job_id: 'j1', action: 'post_delete', status: 'PENDING_APPROVAL', reason: 'go', requested_by: 'editor' }],
      killScope: 'tenant',
      killReason: 'su co',
      confirmKill: true,
      confirmKillOff: false,
    }));
    expect(html).toContain('Xác nhận bật K6');
    expect(html).toContain('Tắt K6');
    expect(html).toContain('Đã dừng nội bộ: 1');
    expect(html).toContain('Đã huỷ trên Meta: 0');
    expect(html).toContain('Huỷ lỗi: 0');
    expect(html).toContain('Đã lỡ đăng: 0');
    expect(html).toContain('gỡ bài là R3 do người quyết');
    expect(html).toContain('Đóng CB-12');
    expect(html).toContain('Duyệt');
    expect(html).toContain('Từ chối');
    const editor = renderToStaticMarkup(createElement(ContentSafetyPanels, {
      caps: ['content_kill:view', 'content_kill:activate'],
      kills: [],
      report: null,
      breakers: [],
      requests: [],
      killScope: 'client',
      killReason: '',
      confirmKill: false,
      confirmKillOff: false,
    }));
    expect(editor).toContain('Bật K6');
    expect(editor).not.toContain('Tắt K6');
  });
});
