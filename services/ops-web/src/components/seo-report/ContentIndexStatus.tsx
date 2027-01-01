'use client';

import { useEffect, useState } from 'react';
import { fetchContentPeriodReport } from '@/lib/seo-agent-api';

export function ContentIndexStatus({
  token,
  customerId,
  contentId,
  period,
}: {
  token: string;
  customerId: string;
  contentId: number;
  period: string;
}) {
  const [text, setText] = useState('Đang tải trạng thái index…');

  useEffect(() => {
    if (!token || !customerId || !period) return;
    let cancelled = false;
    fetchContentPeriodReport(token, { customerId, period })
      .then((out) => {
        if (cancelled) return;
        const article = out.data.articles.find((row) => row.id === contentId);
        setText(article?.indexDisplay ?? 'Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.');
      })
      .catch(() => { if (!cancelled) setText('Chưa có dữ liệu. Lý do: chưa có kết quả kiểm index.'); });
    return () => { cancelled = true; };
  }, [token, customerId, contentId, period]);

  return (
    <p>
      <strong>Trạng thái index: </strong>
      {text}
    </p>
  );
}
