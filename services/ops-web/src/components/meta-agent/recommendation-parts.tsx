'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getAccessToken, getStoredUser, type StoredStaffUser } from '@/lib/auth';
import { canDecideRecommendations, canViewRecommendations, recommendationCapsHeader } from '@/lib/meta-agent/caps';
import {
  failureMessage,
  fetchRecommendationKpi,
  fetchRecommendations,
  restrictToClients,
  type KpiRow,
  type Labelled,
  type LoadFailure,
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

export function PendingNotice() {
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
  allowedDecide: boolean;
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

  useEffect(() => {
    setUser(getStoredUser());
    setReady(true);
  }, []);

  const allowedView = canViewRecommendations(user);
  const allowedDecide = canDecideRecommendations(user);
  const caps = useMemo(() => recommendationCapsHeader(user), [user]);
  const clientIds = user?.client_ids;

  const reload = useCallback(async () => {
    const token = getAccessToken();
    if (!allowedView) return;
    if (!token) {
      setFailure({ kind: 'error', text: 'Chưa đăng nhập. Đăng nhập lại để xem đề xuất.' });
      return;
    }
    setLoading(true);
    try {
      const single = clientIds && clientIds.length === 1 ? clientIds[0] : undefined;
      const [list, feedback] = await Promise.all([
        fetchRecommendations(token, caps, single),
        fetchRecommendationKpi(token, caps),
      ]);
      setRows(restrictToClients(list, clientIds));
      setKpi(feedback);
      setFailure(null);
    } catch (error) {
      setRows([]);
      setKpi([]);
      setFailure(failureMessage(error));
    } finally {
      setLoading(false);
    }
  }, [allowedView, caps, clientIds]);

  useEffect(() => {
    if (ready) void reload();
  }, [ready, reload]);

  return { user, ready, allowedView, allowedDecide, loading, failure, rows, kpi, reload };
}
