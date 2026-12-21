'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { fetchMarketingPlanGateForLead, type MarketingPlanGate } from '@/lib/api';

export function MarketingPlanLeadGateBanner({
  token,
  leadId,
  onGate,
}: {
  token: string;
  leadId: number;
  onGate?: (gate: MarketingPlanGate | null) => void;
}) {
  const [gate, setGate] = useState<MarketingPlanGate | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const out = await fetchMarketingPlanGateForLead(token, leadId);
        if (!cancelled) {
          setGate(out.gate);
          onGate?.(out.gate);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Không tải được trạng thái Marketing Plan');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, leadId]);

  if (error) return <p className="error">{error}</p>;
  if (!gate || (!gate.required && !gate.plan_id)) return null;

  const href = gate.plan_id ? `/crm/marketing-plan/${gate.plan_id}` : '/crm/marketing-plan?kind=official';

  return (
    <div
      className="page-card"
      style={{
        marginBottom: '0.75rem',
        borderColor: gate.blocking ? 'color-mix(in srgb, #b45309 45%, var(--border))' : 'var(--border)',
        background: gate.blocking
          ? 'color-mix(in srgb, #b45309 10%, transparent)'
          : 'color-mix(in srgb, var(--accent) 8%, transparent)',
      }}
    >
      <p style={{ margin: 0 }}>
        <strong>Marketing Plan:</strong> {gate.workflow_label}
        {gate.plan_id ? (
          <>
            {' '}
            <span className="muted">
              ({gate.sections_done}/{gate.sections_total} mục)
            </span>
          </>
        ) : null}{' '}
        <Link href={href} className="nav-link">
          Mở Marketing Plan →
        </Link>
      </p>
      {gate.blocking ? (
        <p className="muted" style={{ margin: '0.35rem 0 0' }}>
          {gate.message}
        </p>
      ) : null}
    </div>
  );
}
