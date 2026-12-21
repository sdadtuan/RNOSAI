'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { fmtDate, fmtShortVnd, slaTone, type MxCards, type MxTimelineStep } from '@/lib/crm/execution-api';

export type PillTone = 'ok' | 'done' | 'warn' | 'alert' | 'late' | 'review' | 'muted' | 'outline';

export function Pill({ tone = 'muted', children, plain, title }: { tone?: PillTone; children: ReactNode; plain?: boolean; title?: string }) {
  return (
    <span className={`mxw-pill mxw-pill--${tone}${plain ? ' mxw-pill--plain' : ''}`} title={title}>
      {children}
    </span>
  );
}

export function SlaPill({ code, label, pct }: { code: string; label: string; pct?: number | null }) {
  const tip = pct != null ? `Đã dùng ${pct}% thời gian SLA` : undefined;
  return (
    <Pill tone={slaTone(code)} title={tip}>
      {label}
    </Pill>
  );
}

const REVIEW_TONE: Record<string, PillTone> = { approved: 'done', pending: 'review', returned: 'late' };
export function ReviewPill({ status, label }: { status: string | null; label: string }) {
  return <Pill tone={status ? REVIEW_TONE[status] ?? 'muted' : 'muted'}>{label}</Pill>;
}

export function PlanLink({ href }: { href?: string | null }) {
  if (!href) return null;
  return (
    <Link href={href} className="mxw-plan-link">
      Mở Marketing Plan
    </Link>
  );
}

type StaffingView = {
  assignee_staff_id?: number | null;
  assignee_name?: string;
  source_label?: string;
  fallback?: boolean;
  group_people?: Array<{ staff_id: number; name: string }>;
};

export function staffingCaption(staffing?: StaffingView | null, assigneeName?: string): string {
  const people = staffing?.group_people ?? [];
  if (people.length > 1) return staffing?.source_label || 'Từ Marketing Plan';
  if (staffing && !staffing.fallback && staffing.assignee_staff_id) return staffing.assignee_name || assigneeName || '';
  return 'Chưa giao trong Marketing Plan';
}

/** Single person, a named group, or the plan link when nobody was assigned. */
export function StaffingNote({
  staffing,
  assigneeName,
  planHref,
}: {
  staffing?: StaffingView | null;
  assigneeName?: string;
  planHref?: string | null;
}) {
  const people = staffing?.group_people ?? [];
  if (people.length > 1) {
    return <span className="mxw-lock">{staffingCaption(staffing, assigneeName)}</span>;
  }
  if (staffing && !staffing.fallback && staffing.assignee_staff_id) {
    return (
      <>
        <span>{staffing.assignee_name || assigneeName}</span>
        <span className="mxw-lock">{staffing.source_label || 'Từ Marketing Plan'}</span>
      </>
    );
  }
  return (
    <>
      <span>Chưa giao trong Marketing Plan</span>
      <PlanLink href={planHref} />
    </>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mxw-empty">
      <b>{title}</b>
      {children}
    </div>
  );
}

export function Panel({
  num,
  title,
  sub,
  actions,
  children,
}: {
  num?: string;
  title: string;
  sub?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mxw-panel">
      <div className="mxw-panel__head">
        <div>
          <h2 className="mxw-panel__title">
            {num ? <span className="mxw-panel__num">{num}</span> : null}
            {title}
          </h2>
          {sub ? <p className="mxw-panel__sub">{sub}</p> : null}
        </div>
        {actions ? <div className="mxw-head__actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Stat({
  label,
  value,
  unit,
  foot,
  bar,
  barTone,
  accent,
}: {
  label: string;
  value: ReactNode;
  unit?: string;
  foot?: ReactNode;
  bar?: number | null;
  barTone?: 'warn' | 'late';
  accent?: boolean;
}) {
  return (
    <div className={`mxw-stat${accent ? ' mxw-stat--accent' : ''}`}>
      <span className="mxw-stat__label">{label}</span>
      <span className="mxw-stat__value">
        {value}
        {unit ? <small> {unit}</small> : null}
      </span>
      {bar != null ? (
        <div className={`mxw-bar${barTone ? ` mxw-bar--${barTone}` : ''}`}>
          <span style={{ width: `${Math.max(0, Math.min(100, bar))}%` }} />
        </div>
      ) : null}
      {foot ? <span className="mxw-stat__foot">{foot}</span> : null}
    </div>
  );
}

export function Timeline({ steps }: { steps: MxTimelineStep[] }) {
  return (
    <ol className="mxw-timeline" aria-label="Tiến trình Lead → Triển khai" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {steps.map((s, i) => (
        <li key={s.key} className={`mxw-tl${s.done ? ' is-done' : ''}${s.current && !s.done ? ' is-current' : ''}`}>
          <span className="mxw-tl__dot">{s.done ? '✓' : i + 1}</span>
          <span className="mxw-tl__text">
            <span className="mxw-tl__label">{s.label}</span>
            <span className="mxw-tl__at">{s.at ? fmtDate(s.at) : s.detail ? s.detail : s.current ? 'Đang chờ' : '—'}</span>
            {s.at && s.detail ? <span className="mxw-tl__at">{s.detail}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function ExecutionCards({ cards }: { cards: NonNullable<MxCards> }) {
  const p = cards.progress;
  const b = cards.budget;
  const k = cards.kpi;
  const base = b.cap_vnd ?? b.planned_vnd;
  return (
    <div className="mxw-cards4">
      <Stat
        accent
        label="Tiến độ & SLA"
        value={`${p.pct}%`}
        bar={p.pct}
        foot={
          p.total ? (
            <>
              {p.done}/{p.total} việc xong
              {p.overdue ? <Pill tone="late">{p.overdue} quá hạn</Pill> : null}
              {p.warning ? <Pill tone="alert">{p.warning} cảnh báo</Pill> : null}
              {!p.overdue && !p.warning ? <Pill tone="ok">Đúng hạn</Pill> : null}
            </>
          ) : (
            'Chưa có việc'
          )
        }
      />
      <Stat
        label="Nhân sự tham gia"
        value={cards.staff.count}
        unit="người"
        foot={cards.staff.unassigned ? <Pill tone="warn">{cards.staff.unassigned} việc chưa giao</Pill> : 'Đã giao đủ việc'}
      />
      <Stat
        label="Ngân sách thực chi / kế hoạch"
        value={fmtShortVnd(b.spent_vnd)}
        unit={base ? `/ ${fmtShortVnd(base)}` : undefined}
        bar={b.burn_pct ?? (base ? 0 : null)}
        barTone={b.burn_pct != null && b.burn_pct > 100 ? 'late' : b.burn_pct != null && b.burn_pct >= 90 ? 'warn' : undefined}
        foot={base ? `Đã dùng ${b.burn_pct ?? 0}%` : 'Chưa có dữ liệu ngân sách'}
      />
      <Stat
        label="KPI đạt được"
        value={k.total ? `${k.achieved}/${k.total}` : '0'}
        unit="KPI"
        foot={k.measured ? `Trung bình ${k.avg_pct ?? 0}% mục tiêu` : 'Chưa có số liệu thực tế'}
      />
    </div>
  );
}

export function initials(name: string): string {
  const parts = name.replace(/\(.*?\)/g, '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const last = parts[parts.length - 1];
  const first = parts.length > 1 ? parts[parts.length - 2] : '';
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
}
