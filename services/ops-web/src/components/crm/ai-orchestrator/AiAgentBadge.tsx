'use client';

import type { AiBadge } from '@/lib/crm/ai-orchestrator-api';

const COLORS: Record<AiBadge, { bg: string; fg: string; label: string }> = {
  ai_processing: { bg: '#e8f0fe', fg: '#1a56db', label: 'AI đang xử lý' },
  waiting_human: { bg: '#fff4e5', fg: '#b54708', label: 'Chờ người xử lý' },
  waiting_approval: { bg: '#f4ebff', fg: '#6941c6', label: 'Chờ duyệt' },
  done: { bg: '#e7f3ea', fg: '#17692f', label: 'Hoàn thành' },
  rejected: { bg: '#fde8e8', fg: '#b42318', label: 'Bị từ chối' },
  skipped: { bg: '#f2f4f7', fg: '#667085', label: 'Bỏ qua' },
  pending: { bg: '#f2f4f7', fg: '#98a2b3', label: 'Chưa tới' },
};

export function AiAgentBadge({ badge, label, compact }: { badge: AiBadge; label?: string; compact?: boolean }) {
  const c = COLORS[badge] ?? COLORS.pending;
  return (
    <span
      data-testid={`ai-badge-${badge}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: compact ? '0.05rem 0.4rem' : '0.15rem 0.55rem',
        borderRadius: 999,
        background: c.bg,
        color: c.fg,
        fontWeight: 600,
        fontSize: compact ? '0.72rem' : '0.8rem',
        whiteSpace: 'nowrap',
      }}
    >
      {badge === 'ai_processing' ? '🤖' : badge === 'waiting_human' ? '🙋' : null}
      {label || c.label}
    </span>
  );
}
