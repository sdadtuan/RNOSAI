'use client';

import { useCallback, useEffect, useState } from 'react';
import { getAccessToken, getStoredUser, type StoredStaffUser } from '@/lib/auth';
import { canOpenRecommendationPages } from '@/lib/meta-agent/caps';
import {
  failureMessage,
  fetchRecommendationKpi,
  fetchRecommendations,
  type KpiRow,
  type Labelled,
  type LoadFailure,
  type RecommendationAccess,
  type RecommendationRow,
  type Tone,
} from '@/lib/meta-agent/recommendations';

const TONE_CLASS: Record<Tone, string> = {
  ok: 'meta-badge--ok',
  warn: 'meta-badge--warn',
  error: 'meta-badge--error',
  muted: 'meta-badge--muted',
  info: 'maa-badge--info',
  iris: 'maa-badge--iris',
  dark: 'maa-badge--dark',
};

/** Chip trạng thái có màu (lớp `meta-badge` của CRM, theo TICH-HOP mục 7.6). Không bấm được. */
export function ToneBadge({ view, testId }: { view: Labelled; testId?: string }) {
  return (
    <span className={`meta-badge ${TONE_CLASS[view.tone]}`} data-testid={testId}>
      {view.label}
    </span>
  );
}

/** Hàng duyệt khi tab CR GĐ3 hiện: CR có thể được thực thi sau khi duyệt hoặc tự áp dụng ở mức tự chủ đã duyệt trước. */
export const APPROVALS_GD3_NOTICE_TITLE = 'Đề xuất và CR quảng cáo';
export const APPROVALS_GD3_NOTICE_TEXT =
  'Chấp nhận một đề xuất không gửi thay đổi nào lên Meta từ trang này. CR quảng cáo được thực hiện sau khi đội ngũ duyệt, hoặc tự động trong phạm vi và mức tự chủ đã được duyệt trước.';

export function PendingNotice({ context }: { context?: 'approvals-gd3' } = {}) {
  if (context === 'approvals-gd3') {
    return (
      <div className="maa-callout maa-callout--info" role="note" data-testid="maa-not-executed">
        <b>{APPROVALS_GD3_NOTICE_TITLE}</b>
        <span>{APPROVALS_GD3_NOTICE_TEXT}</span>
      </div>
    );
  }
  return (
    <div className="maa-callout maa-callout--info" role="note" data-testid="maa-not-executed">
      <b>Đề xuất, chưa thực thi</b>
      <span>
        Agent chỉ đề xuất. Không có thay đổi nào được gửi lên Meta từ trang này. Chấp nhận nghĩa là người phụ trách tự
        làm trên Ads Manager.
      </span>
    </div>
  );
}

export type DataState = {
  user: StoredStaffUser | null;
  ready: boolean;
  allowedView: boolean;
  /** Máy chủ báo người này có quyền quyết định hay không. */
  allowedDecide: boolean;
  access: RecommendationAccess | null;
  loading: boolean;
  failure: { kind: LoadFailure; text: string } | null;
  rows: RecommendationRow[];
  kpi: KpiRow[];
  reload: () => Promise<void>;
};

/** Một nơi tải đề xuất và phản hồi cho cả hai trang. Không tải gì khi thiếu quyền xem. */
export function useRecommendationData(): DataState {
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<DataState['failure']>(null);
  const [rows, setRows] = useState<RecommendationRow[]>([]);
  const [kpi, setKpi] = useState<KpiRow[]>([]);
  const [access, setAccess] = useState<RecommendationAccess | null>(null);

  useEffect(() => {
    setUser(getStoredUser());
    setReady(true);
  }, []);

  const allowedView = canOpenRecommendationPages(user);

  const reload = useCallback(async () => {
    const token = getAccessToken();
    if (!allowedView) return;
    if (!token) {
      setFailure({ kind: 'auth', text: 'Chưa đăng nhập. Đăng nhập lại để xem đề xuất.' });
      return;
    }
    setLoading(true);
    try {
      // Phạm vi khách do máy chủ lọc theo phiên đăng nhập. Trình duyệt không lọc hộ.
      const [list, feedback] = await Promise.all([fetchRecommendations(token), fetchRecommendationKpi(token)]);
      setRows(list.rows);
      setAccess(list.access);
      setKpi(feedback);
      setFailure(null);
    } catch (error) {
      setRows([]);
      setKpi([]);
      setAccess(null);
      setFailure(failureMessage(error));
    } finally {
      setLoading(false);
    }
  }, [allowedView]);

  useEffect(() => {
    if (ready) void reload();
  }, [ready, reload]);

  return { user, ready, allowedView, allowedDecide: access?.can_decide === true, access, loading, failure, rows, kpi, reload };
}
