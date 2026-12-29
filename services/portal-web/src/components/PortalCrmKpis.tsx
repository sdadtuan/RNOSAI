'use client';

import { useEffect, useState } from 'react';
import { API_BASE } from '@/lib/api';

type CrmKpis = {
  ok?: boolean;
  error?: string;
  cpql?: number | null;
  cpql_label?: string | null;
  cpql_provisional?: number | null;
  cpql_provisional_label?: string | null;
  roas?: number | null;
  roas_label?: string | null;
  roas_platform?: number | null;
  leads_qualified?: number | null;
  deal_revenue?: number | null;
  unmatched_ad?: number;
};

function show(value: number | null | undefined, empty: string): string {
  if (value == null) return empty;
  return String(value);
}

export function PortalCrmKpis({ token }: { token: string }) {
  const [data, setData] = useState<CrmKpis | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetch(`${API_BASE}/api/v1/portal/meta/crm-kpis`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as CrmKpis;
      })
      .then((body) => {
        if (!cancelled) setData(body);
      })
      .catch(() => {
        if (!cancelled) setData(null);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (!data || data.ok !== true) return null;

  return (
    <section className="card" data-testid="portal-crm-kpis">
      <h2 style={{ margin: '0 0 0.75rem', fontSize: '1.05rem' }}>CPQL / ROAS thật</h2>
      <dl>
        <div>
          <dt>CPQL chính thức</dt>
          <dd>{data.cpql_label || show(data.cpql, 'chưa có dữ liệu')}</dd>
        </div>
        {data.cpql_provisional != null ? (
          <div>
            <dt>CPQL tạm tính ({data.cpql_provisional_label || 'chưa chín'})</dt>
            <dd>{data.cpql_provisional}</dd>
          </div>
        ) : null}
        <div>
          <dt>{data.roas_label || 'ROAS thật (CRM)'}</dt>
          <dd>{show(data.roas, 'chưa có dữ liệu')}</dd>
        </div>
        <div>
          <dt>ROAS nền tảng (Meta báo)</dt>
          <dd>{show(data.roas_platform, 'chưa có dữ liệu')}</dd>
        </div>
        <div>
          <dt>Lead đạt</dt>
          <dd>{show(data.leads_qualified, 'chưa có dữ liệu')}</dd>
        </div>
        <div>
          <dt>Doanh thu deal</dt>
          <dd>{show(data.deal_revenue, 'chưa có dữ liệu')}</dd>
        </div>
        <div>
          <dt>Chưa ghép quảng cáo</dt>
          <dd>{data.unmatched_ad ?? 0}</dd>
        </div>
      </dl>
    </section>
  );
}
