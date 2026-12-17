'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  focusMarketingPlanField,
  groupMarketingPlanMissingBySection,
  marketingPlanContentSubForField,
  showMarketingPlanSubmitActions,
  type MarketingPlanMissingItem,
  type MarketingPlanMissingSectionGroup,
} from '@/lib/crm/marketing-plan-missing.util';
import { joinMarketingPlanGoals, joinMarketingPlanScope } from '@/lib/crm/marketing-plan-brief-fields.util';
import {
  marketingPlanSectionsDiffer,
  mergeMarketingPlanSectionDrafts,
  validateMarketingPlanSectionsForSubmit,
} from '@/lib/crm/marketing-plan-submit-validate.util';
import {
  ceoApproveMarketingPlan,
  ceoReturnMarketingPlan,
  deleteMarketingPlanSectionFile,
  downloadMarketingPlanSectionFile,
  fetchMarketingPlanLibraryItems,
  patchMarketingPlanSection,
  submitMarketingPlanToCeo,
  uploadMarketingPlanSectionFile,
  type MarketingPlanLibraryGroup,
  type MarketingPlanSectionFile,
  type MarketingPlanSectionState,
  type MarketingPlanWorkspace,
  type MarketingPlanWorkspaceDetail,
} from '@/lib/api';
import { uploadProgressLabel } from '@/lib/http-upload';
import { fetchStaffWorkload, workloadTone, type StaffWorkloadRow } from '@/lib/crm/execution-api';
import './execution/execution-workspace.css';
import { isCeoPosition } from '@/lib/auth/post-login-path.util';
import { isSuperAdmin } from '@/lib/crm/lead-ae-visibility';
import type { StoredStaffUser } from '@/lib/auth';
import {
  MARKETING_PLAN_SECTION_META,
  MARKETING_PLAN_STEPS,
  MARKETING_PLAN_STORAGE_KEYS,
  marketingPlanStepContentComplete,
  marketingPlanStepForSection,
  type MarketingPlanStepKey,
  type MarketingPlanStorageKey,
} from '@/lib/crm/marketing-plan-steps.util';
import './marketing-plan-workspace.css';

type SectionKey = MarketingPlanStorageKey;

const STEPS = MARKETING_PLAN_STEPS;
const SECTION_TABS = MARKETING_PLAN_STORAGE_KEYS.map((key) => ({ key, ...MARKETING_PLAN_SECTION_META[key] }));
type Mode = 'editor' | 'preview';
type ContentSub = 'topic' | 'production' | 'publishing';

function fmtIct(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function txt(v: unknown, empty = 'Chưa xác nhận'): string {
  const s = v == null ? '' : String(v).trim();
  return s || empty;
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function arr<T = Record<string, unknown>>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function moneyVnd(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 'Chưa xác nhận';
  return `${n.toLocaleString('vi-VN')} ₫`;
}

function million(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return 'Chưa tính';
  const m = n >= 1000 ? n / 1_000_000 : n;
  return `${m.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} triệu`;
}

function statusLabel(workflow: string, isReview = false): { text: string; kind: 'ok' | 'warn' | 'pending' | 'done' } {
  if (workflow === 'approved') return { text: 'Đã phê duyệt', kind: 'done' };
  if (workflow === 'pending_ceo') return { text: 'Chờ CEO phê duyệt', kind: 'pending' };
  if (workflow === 'returned') return { text: 'Trả sửa', kind: 'warn' };
  if (isReview) return { text: 'Bản nháp — Chưa gửi phê duyệt', kind: 'ok' };
  return { text: 'Bản nháp', kind: 'ok' };
}

function sectionHasAnyContent(sec?: MarketingPlanSectionState): boolean {
  if (!sec) return false;
  const c = rec(sec.content);
  return Object.values(c).some((v) => {
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'string') return v.trim().length > 0;
    if (typeof v === 'number') return v !== 0;
    return false;
  });
}

function Card({
  letter,
  title,
  actions,
  children,
  className,
}: {
  letter?: string;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`mpw-card ${className ?? ''}`}>
      <div className="mpw-card__head">
        <h3 className="mpw-card__title">
          {letter ? <span className="ltr">{letter}.</span> : null} {title}
        </h3>
        {actions ? <div className="mpw-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

function Row({
  label,
  value,
  locked,
  children,
}: {
  label: string;
  value?: unknown;
  locked?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="mpw-row">
      <span>{label}</span>
      {children ?? (
        <div className="mpw-val">
          <span className={!value && value !== 0 ? 'mpw-empty-val' : undefined}>{txt(value)}</span>
          {locked ? <span className="mpw-lock" title="Kế thừa">🔒</span> : null}
        </div>
      )}
    </div>
  );
}

function InputRow({
  label,
  value,
  onChange,
  locked,
  type = 'text',
  required,
}: {
  label: string;
  value: unknown;
  onChange?: (v: string) => void;
  locked?: boolean;
  type?: string;
  required?: boolean;
}) {
  const shown = type === 'text' ? withoutInternalCodes(value) : String(value ?? '');
  return (
    <div className="mpw-row">
      <span>
        {label}
        {required ? ' *' : ''}
      </span>
      <div className="mpw-val">
        {locked || !onChange ? (
          <>
            <span className={!shown.trim() ? 'mpw-empty-val' : undefined}>{txt(shown)}</span>
            {locked ? <span className="mpw-lock">🔒</span> : null}
          </>
        ) : (
          <input type={type} value={shown} onChange={(e) => onChange(e.target.value)} placeholder="Chưa xác nhận" />
        )}
      </div>
    </div>
  );
}

function Badge({ kind, children }: { kind: 'wait' | 'ok' | 'muted' | 'low'; children: ReactNode }) {
  return <span className={`mpw-badge mpw-badge--${kind}`}>{children}</span>;
}

function BadgeOf(status: unknown) {
  const s = String(status ?? '').toLowerCase();
  if (s.includes('xác minh') && s.includes('đã')) return <Badge kind="ok">{String(status)}</Badge>;
  if (s.includes('hoàn thành') || s.includes('đã nhận') || s.includes('duyệt')) return <Badge kind="ok">{String(status)}</Badge>;
  if (s.includes('thấp')) return <Badge kind="low">{String(status)}</Badge>;
  if (!s || s.includes('chưa') || s.includes('chờ') || s.includes('đang')) return <Badge kind="wait">{txt(status, 'Chưa xác nhận')}</Badge>;
  return <Badge kind="muted">{String(status)}</Badge>;
}

function Donut({
  parts,
  total,
  center,
}: {
  parts: Array<{ value: number; color: string; label: string }>;
  total: number;
  center: string;
}) {
  const r = 34;
  const c = 2 * Math.PI * r;
  let off = 0;
  const safe = total > 0 ? total : parts.reduce((s, p) => s + p.value, 0);
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
      <svg viewBox="0 0 100 100" width="118" height="118" aria-hidden>
        <circle cx="50" cy="50" r={r} fill="none" stroke="#e8f6ee" strokeWidth="14" />
        {parts.map((p, i) => {
          const len = safe ? (p.value / safe) * c : 0;
          const el = (
            <circle
              key={i}
              cx="50"
              cy="50"
              r={r}
              fill="none"
              stroke={p.color}
              strokeWidth="14"
              strokeDasharray={`${len} ${c - len}`}
              strokeDashoffset={-off}
              transform="rotate(-90 50 50)"
              strokeLinecap="butt"
            />
          );
          off += len;
          return el;
        })}
        <text x="50" y="46" textAnchor="middle" fontSize="11" fontWeight="800" fill="#016c33">
          {center}
        </text>
        <text x="50" y="60" textAnchor="middle" fontSize="7" fill="#6a7385">
          Triệu đồng
        </text>
      </svg>
      <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 }}>
        {parts.map((p) => (
          <li key={p.label} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5 }}>
            <i style={{ width: 10, height: 10, borderRadius: 3, background: p.color, display: 'inline-block' }} />
            <span>
              {p.label}{' '}
              <b>
                {p.value.toLocaleString('vi-VN', { maximumFractionDigits: 1 })}
                {safe ? ` (${Math.round((p.value / safe) * 1000) / 10}%)` : ''}
              </b>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Bars({ items, max }: { items: Array<{ label: string; value: number }>; max?: number }) {
  const m = max || Math.max(1, ...items.map((i) => i.value));
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, height: 140, padding: '8px 4px 0' }}>
      {items.map((it) => (
        <div key={it.label} style={{ flex: 1, textAlign: 'center' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#016c33', marginBottom: 4 }}>{it.value || '—'}</div>
          <div
            style={{
              height: `${Math.max(6, (it.value / m) * 100)}%`,
              background: it.value ? '#01873e' : '#e8f6ee',
              borderRadius: '6px 6px 2px 2px',
              margin: '0 auto',
              width: '70%',
            }}
          />
          <div style={{ fontSize: 11, color: '#6a7385', marginTop: 6 }}>{it.label}</div>
        </div>
      ))}
    </div>
  );
}

function Funnel({ steps }: { steps: Array<{ label: string; value: string; pct?: string }> }) {
  const greens = ['#024a26', '#016c33', '#01873e', '#2d9b57', '#6fbf88'];
  return (
    <div className="mpw-funnel">
      {steps.map((s, i) => (
        <div
          key={s.label}
          className="mpw-funnel__step"
          style={{
            background: greens[i % greens.length],
            width: `${Math.max(56, 100 - i * 10)}%`,
            margin: '0 auto',
            display: 'flex',
            justifyContent: 'space-between',
          }}
        >
          <span>{s.label}</span>
          <span>
            {s.value}
            {s.pct ? ` · ${s.pct}` : ''}
          </span>
        </div>
      ))}
    </div>
  );
}

type Row = Record<string, unknown>;
type Staff = { id: number; name: string };

function rowsOf(value: unknown): Row[] {
  return Array.isArray(value) ? (value as Row[]) : [];
}

function str(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/** Hide catalog slugs such as item:1354 / phase:EM:K. Keep any human text around them. */
function withoutInternalCodes(raw: unknown): string {
  const text = str(raw);
  if (!text.trim()) return '';
  return text
    .replace(/(?:item:\d+|phase:[^\s,;|]+|scope:\d+)/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]*[-–—:·|,/]+[ \t]*/g, '')
    .replace(/[ \t]*[-–—:·|,/]+[ \t]*$/g, '')
    .trim();
}

function humanChip(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    const text = withoutInternalCodes(candidate);
    if (text) return text;
  }
  return '';
}

function Area({
  value,
  onChange,
  locked,
  rows = 2,
  placeholder = 'Chưa xác nhận',
}: {
  value: unknown;
  onChange?: (v: string) => void;
  locked?: boolean;
  rows?: number;
  placeholder?: string;
}) {
  const shown = withoutInternalCodes(value);
  if (locked || !onChange) {
    return <div className={`mpw-val ${shown ? '' : 'mpw-empty-val'}`} style={{ alignItems: 'flex-start', minHeight: 72, whiteSpace: 'pre-wrap' }}>{shown || placeholder}</div>;
  }
  return <textarea className="mpw-area" rows={rows} value={shown} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />;
}

function MpField({
  field,
  children,
  className,
  style,
}: {
  field: string;
  children: ReactNode;
  className?: string;
  style?: React.CSSProperties;
}) {
  return (
    <div className={className} style={style} data-mp-field={field}>
      {children}
    </div>
  );
}

type Col = {
  key: string;
  label: string;
  kind?: 'text' | 'number' | 'date' | 'select' | 'badge' | 'staff';
  options?: string[];
  width?: string;
  placeholder?: string;
};

function EditableTable({
  columns,
  rows,
  onChange,
  disabled,
  addLabel,
  emptyRow,
  footer,
  hideAdd,
}: {
  columns: Col[];
  rows: Row[];
  onChange?: (next: Row[]) => void;
  disabled?: boolean;
  addLabel?: string;
  emptyRow?: Row;
  footer?: ReactNode;
  hideAdd?: boolean;
}) {
  const canEdit = Boolean(onChange) && !disabled;
  return (
    <div className="mpw-table-wrap">
      <table className="mpw-table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} style={c.width ? { width: c.width } : undefined}>
                {c.label}
              </th>
            ))}
            {canEdit ? <th style={{ width: 52 }} /> : null}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columns.length + (canEdit ? 1 : 0)} className="mpw-empty">
                Chưa có dữ liệu
              </td>
            </tr>
          ) : (
            rows.map((row, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c.key} className={c.kind === 'number' ? 'num' : undefined}>
                    {!canEdit ? (
                      c.kind === 'badge' ? (
                        BadgeOf(row[c.key])
                      ) : (
                        <span className={!str(row[c.key]) ? 'mpw-empty-val' : undefined}>{txt(row[c.key], '—')}</span>
                      )
                    ) : c.kind === 'select' ? (
                      <select
                        value={str(row[c.key])}
                        onChange={(e) => {
                          const next = rows.map((r, idx) => (idx === i ? { ...r, [c.key]: e.target.value } : r));
                          onChange!(next);
                        }}
                      >
                        <option value="">—</option>
                        {(c.options ?? []).map((o) => (
                          <option key={o} value={o}>
                            {o}
                          </option>
                        ))}
                      </select>
                    ) : c.kind === 'staff' ? (
                      <span>{txt(row[c.key], '—')}</span>
                    ) : (
                      <input
                        type={c.kind === 'number' ? 'number' : c.kind === 'date' ? 'date' : 'text'}
                        value={c.kind === 'date' ? str(row[c.key]).slice(0, 10) : str(row[c.key])}
                        placeholder={c.placeholder}
                        onChange={(e) => {
                          const val = c.kind === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value;
                          const next = rows.map((r, idx) => (idx === i ? { ...r, [c.key]: val } : r));
                          onChange!(next);
                        }}
                      />
                    )}
                  </td>
                ))}
                {canEdit ? (
                  <td>
                    <button type="button" className="mpw-btn mpw-btn-sm" onClick={() => onChange!(rows.filter((_, idx) => idx !== i))}>
                      Xóa
                    </button>
                  </td>
                ) : null}
              </tr>
            ))
          )}
        </tbody>
        {footer ? <tfoot>{footer}</tfoot> : null}
      </table>
      {canEdit && !hideAdd ? (
        <div className="mpw-actions" style={{ marginTop: 8 }}>
          <button
            type="button"
            className="mpw-btn mpw-btn-sm mpw-btn--soft"
            onClick={() => onChange!([...rows, { ...(emptyRow ?? {}) }])}
          >
            {addLabel ?? 'Thêm dòng'}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return parts.slice(-2).map((p) => p[0]!.toUpperCase()).join('');
}


function monthKeys() {
  return ['t1', 't2', 't3', 't4', 't5', 't6'] as const;
}

function sumBudgetRows(rows: Row[]): { byMonth: number[]; total: number; byChannel: Array<{ label: string; value: number }> } {
  const byMonth = [0, 0, 0, 0, 0, 0];
  const byChannel: Array<{ label: string; value: number }> = [];
  for (const r of rows) {
    let t = 0;
    monthKeys().forEach((k, i) => {
      const v = num(r[k] ?? r[k.toUpperCase()]);
      byMonth[i] += v;
      t += v;
    });
    const listed = num(r.total);
    const value = listed || t;
    if (str(r.channel) || value) byChannel.push({ label: str(r.channel) || 'Kênh', value });
  }
  const total = byMonth.reduce((a, b) => a + b, 0) || byChannel.reduce((a, b) => a + b.value, 0);
  return { byMonth, total, byChannel };
}

const CHANNEL_COLORS = ['#016c33', '#01873e', '#2d9b57', '#6fbf88', '#b7e0c5', '#024a26', '#3da966'];

function StepBlock({
  sectionKey,
  title,
  children,
  meta,
}: {
  sectionKey: SectionKey;
  title: string;
  children: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <section className="mpw-step-block" data-mp-subsection={sectionKey}>
      <div className="mpw-step-block__head">
        <h3 className="mpw-step-block__title">{title}</h3>
        {meta}
      </div>
      <div className="mpw-step-block__body">{children}</div>
    </section>
  );
}

function SectionMetaEdit({
  draft,
  staff,
  locked,
  onChange,
}: {
  draft: MarketingPlanSectionState;
  staff: MarketingPlanWorkspace['staff'];
  locked: boolean;
  onChange: (patch: Partial<MarketingPlanSectionState>) => void;
}) {
  return (
    <div className="mpw-meta-edit mpw-step-block__meta">
      <label>
        Người phụ trách
        <select
          value={draft.owner_staff_id ?? ''}
          disabled={locked}
          onChange={(e) => {
            const id = e.target.value ? Number(e.target.value) : null;
            const s = staff.find((x) => x.id === id);
            onChange({ owner_staff_id: id, owner_name: s?.name ?? '' });
          }}
        >
          <option value="">—</option>
          {staff.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Hạn
        <input
          type="date"
          value={draft.deadline ? draft.deadline.slice(0, 10) : ''}
          disabled={locked}
          onChange={(e) => onChange({ deadline: e.target.value })}
        />
      </label>
    </div>
  );
}

function BriefEditor({
  content,
  inherited,
  disabled,
  onChange,
}: {
  content: Record<string, unknown>;
  inherited: MarketingPlanWorkspace['inherited'];
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
}) {
  const conds = rowsOf(content.conditions);
  return (
    <div className="mpw-grid mpw-grid-3">
      <Card letter="A" title="Thông tin khách hàng">
        <div className="mpw-rows">
          <InputRow label="Khách hàng" value={humanChip(inherited.lead_name)} locked />
          <InputRow label="Lead ID" value={inherited.lead_id ? `#${inherited.lead_id}` : ''} locked />
          <InputRow label="Account Manager" value={inherited.am_name} locked />
          <InputRow label="Hợp đồng" value={humanChip(inherited.contract_title)} locked />
        </div>
        <p className="mpw-src">🔒 Kế thừa từ Lead / Hợp đồng — không chỉnh tại đây</p>
      </Card>
      <Card letter="B" title="Thông tin dự án">
        <div className="mpw-rows">
          <InputRow label="Tên dự án" value={humanChip(content.project_name) || humanChip(inherited.contract_title)} onChange={disabled ? undefined : (v) => onChange('project_name', v)} locked={disabled} />
          <InputRow label="Gói dịch vụ" value={humanChip(content.package)} onChange={disabled ? undefined : (v) => onChange('package', v)} locked={disabled} />
          <InputRow label="Thời gian" value={content.period} onChange={disabled ? undefined : (v) => onChange('period', v)} locked={disabled} />
          <InputRow label="Khu vực" value={content.area} onChange={disabled ? undefined : (v) => onChange('area', v)} locked={disabled} />
        </div>
      </Card>
      <Card letter="C" title="Solutions & Hợp đồng">
        <div className="mpw-rows">
          <InputRow label="Solutions" value={humanChip(content.solutions)} onChange={disabled ? undefined : (v) => onChange('solutions', v)} locked={disabled} />
          <InputRow label="Hợp đồng" value={humanChip(inherited.contract_title)} locked />
          <div className="mpw-row">
            <span>Ghi chú kế thừa từ AM</span>
            <Area value={content.inherited_notes} onChange={disabled ? undefined : (v) => onChange('inherited_notes', v)} locked={disabled} rows={3} />
          </div>
          <InputRow label="Đầu mối phối hợp" value={content.contacts} onChange={disabled ? undefined : (v) => onChange('contacts', v)} locked={disabled} />
        </div>
      </Card>
      <Card letter="D" title="Mục tiêu Marketing">
        <div className="mpw-rows">
          <MpField field="goals" className="mpw-row">
            <span>Tổng thể *</span>
            <Area
              value={content.goals_overall || content.goals}
              locked={disabled}
              rows={3}
              onChange={
                disabled
                  ? undefined
                  : (v) => {
                      onChange('goals_overall', v);
                      onChange('goals', joinMarketingPlanGoals({ ...content, goals_overall: v }));
                    }
              }
            />
          </MpField>
          <InputRow
            label="Giai đoạn 1"
            value={content.goals_gd1}
            locked={disabled}
            onChange={
              disabled
                ? undefined
                : (v) => {
                    onChange('goals_gd1', v);
                    onChange('goals', joinMarketingPlanGoals({ ...content, goals_gd1: v }));
                  }
            }
          />
          <InputRow
            label="Giai đoạn 2"
            value={content.goals_gd2}
            locked={disabled}
            onChange={
              disabled
                ? undefined
                : (v) => {
                    onChange('goals_gd2', v);
                    onChange('goals', joinMarketingPlanGoals({ ...content, goals_gd2: v }));
                  }
            }
          />
          <InputRow
            label="Giai đoạn 3"
            value={content.goals_gd3}
            locked={disabled}
            onChange={
              disabled
                ? undefined
                : (v) => {
                    onChange('goals_gd3', v);
                    onChange('goals', joinMarketingPlanGoals({ ...content, goals_gd3: v }));
                  }
            }
          />
        </div>
      </Card>
      <Card letter="E" title="Phạm vi triển khai">
        <MpField field="scope" className="mpw-grid">
          <div>
            <div className="mpw-lbl" style={{ marginBottom: 6 }}>Theo hợp đồng *</div>
            <Area
              value={content.scope_contract || content.scope}
              locked={disabled}
              onChange={
                disabled
                  ? undefined
                  : (v) => {
                      onChange('scope_contract', v);
                      onChange('scope', joinMarketingPlanScope({ ...content, scope_contract: v }));
                    }
              }
            />
          </div>
          <div>
            <div className="mpw-lbl" style={{ marginBottom: 6 }}>Chi tiết Marketing Leader</div>
            <Area
              value={content.scope_detail}
              locked={disabled}
              onChange={
                disabled
                  ? undefined
                  : (v) => {
                      onChange('scope_detail', v);
                      onChange('scope', joinMarketingPlanScope({ ...content, scope_detail: v }));
                    }
              }
            />
          </div>
          <div>
            <div className="mpw-lbl" style={{ marginBottom: 6 }}>Yêu cầu khách hàng</div>
            <Area
              value={content.scope_client}
              locked={disabled}
              onChange={
                disabled
                  ? undefined
                  : (v) => {
                      onChange('scope_client', v);
                      onChange('scope', joinMarketingPlanScope({ ...content, scope_client: v }));
                    }
              }
            />
          </div>
        </MpField>
      </Card>
      <Card letter="F" title="Điều kiện triển khai">
        <EditableTable
          columns={[
            { key: 'stt', label: 'STT', width: '56px' },
            { key: 'condition', label: 'Điều kiện' },
            { key: 'status', label: 'Trạng thái', kind: 'badge' },
            { key: 'owner', label: 'Phụ trách' },
          ]}
          rows={conds}
          disabled={disabled}
          addLabel="Thêm điều kiện"
          emptyRow={{ stt: String(conds.length + 1), condition: '', status: 'Chưa xác nhận', owner: '' }}
          onChange={disabled ? undefined : (next) => onChange('conditions', next.map((r, i) => ({ ...r, stt: String(i + 1) })))}
        />
        <div style={{ marginTop: 8 }}>
          <div className="mpw-lbl">Ưu tiên / ràng buộc</div>
          <Area value={content.priorities || content.constraints} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => { onChange('priorities', v); onChange('constraints', v); }} />
        </div>
      </Card>
    </div>
  );
}

function BriefPreview({ content, inherited }: { content: Record<string, unknown>; inherited: MarketingPlanWorkspace['inherited'] }) {
  const name = humanChip(inherited.lead_name) || humanChip(content.project_name);
  const serviceLabel = humanChip(content.package, content.solutions, inherited.service_slug);
  return (
    <div className="mpw-grid mpw-grid-2">
      <div className="mpw-preview-hero mpw-span-2">
        <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
          <div className="mpw-photo">{initials(name)}</div>
          <div>
            <h3>{txt(name, 'Chưa xác nhận khách hàng')}</h3>
            <p>
              {txt(humanChip(inherited.contract_title), 'Chưa có hợp đồng')}
              {serviceLabel ? ` · ${serviceLabel}` : ''}
            </p>
          </div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div style={{ opacity: 0.85, fontSize: 12 }}>Thời gian · Khu vực</div>
          <strong>
            {txt(content.period, 'Chưa xác nhận')} · {txt(content.area, 'Chưa xác nhận')}
          </strong>
        </div>
      </div>
      <Card title="Mục tiêu Marketing">
        <div className="mpw-goal"><span className="tag">Tổng thể</span><div>{txt(content.goals_overall || content.goals)}</div></div>
        <div className="mpw-goal"><span className="tag">Giai đoạn 1</span><div>{txt(content.goals_gd1)}</div></div>
        <div className="mpw-goal"><span className="tag">Giai đoạn 2</span><div>{txt(content.goals_gd2)}</div></div>
        <div className="mpw-goal"><span className="tag">Giai đoạn 3</span><div>{txt(content.goals_gd3)}</div></div>
      </Card>
      <Card title="Phạm vi triển khai">
        <Row label="Theo hợp đồng" value={content.scope_contract || content.scope} />
        <Row label="Chi tiết ML" value={content.scope_detail} />
        <Row label="Yêu cầu KH" value={content.scope_client} />
      </Card>
      <Card title="Điều kiện triển khai" className="mpw-span-2">
        <EditableTable
          columns={[
            { key: 'stt', label: 'STT', width: '56px' },
            { key: 'condition', label: 'Điều kiện' },
            { key: 'status', label: 'Trạng thái', kind: 'badge' },
            { key: 'owner', label: 'Phụ trách' },
          ]}
          rows={rowsOf(content.conditions)}
          disabled
        />
      </Card>
    </div>
  );
}

function ResearchEditor({
  content,
  disabled,
  onChange,
}: {
  content: Record<string, unknown>;
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
}) {
  const audits = rowsOf(content.channel_audits);
  const comps = rowsOf(content.competitor_rows).length
    ? rowsOf(content.competitor_rows)
    : rowsOf(content.competitors);
  const sources = rowsOf(content.source_rows).length ? rowsOf(content.source_rows) : rowsOf(content.sources);
  const setArea = (field: string, v: string) => {
    const next = {
      area_name: str(content.area_name),
      area_features: str(content.area_features) || (field === 'area_features' ? '' : str(content.market)),
      market_size: str(content.market_size),
      industry_trend: str(content.industry_trend),
      growth_rate: str(content.growth_rate),
      [field]: v,
    };
    onChange(field, v);
    const joined = [next.area_name, next.area_features, next.market_size, next.industry_trend, next.growth_rate]
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n');
    onChange('market', joined || v);
  };
  const featuresVal = str(content.area_features) || (!str(content.area_name) && !str(content.market_size) ? str(content.market) : '');

  return (
    <div className="mpw-grid mpw-grid-3">
      <Card letter="A" title="Nghiên cứu thị trường & khu vực">
        <MpField field="market" className="mpw-rows">
          <InputRow label="Khu vực nghiên cứu" value={content.area_name} locked={disabled} onChange={disabled ? undefined : (v) => setArea('area_name', v)} />
          <div className="mpw-row">
            <span>Đặc điểm khu vực *</span>
            <Area value={featuresVal} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => setArea('area_features', v)} />
          </div>
          <InputRow label="Quy mô thị trường" value={content.market_size} locked={disabled} onChange={disabled ? undefined : (v) => setArea('market_size', v)} />
          <InputRow label="Xu hướng ngành *" value={content.industry_trend} locked={disabled} onChange={disabled ? undefined : (v) => setArea('industry_trend', v)} />
          <InputRow label="Tốc độ tăng trưởng ước tính" value={content.growth_rate} locked={disabled} onChange={disabled ? undefined : (v) => setArea('growth_rate', v)} />
        </MpField>
      </Card>
      <Card letter="B" title="Audit hiện trạng các kênh Marketing">
        <EditableTable
          columns={[
            { key: 'channel', label: 'Kênh' },
            { key: 'current', label: 'Hiện trạng' },
            { key: 'rating', label: 'Đánh giá', kind: 'select', options: ['Tốt', 'Trung bình', 'Yếu', 'Chưa có', 'Thấp', 'Chưa xác minh'] },
            { key: 'notes', label: 'Ghi chú' },
          ]}
          rows={audits}
          disabled={disabled}
          addLabel="Thêm kênh"
          emptyRow={{ channel: '', current: '', rating: 'Chưa xác minh', notes: '' }}
          onChange={disabled ? undefined : (next) => onChange('channel_audits', next)}
        />
      </Card>
      <Card letter="C" title="Phân tích khách hàng mục tiêu">
        <div className="mpw-rows">
          <InputRow label="Độ tuổi" value={content.age_range} locked={disabled} onChange={disabled ? undefined : (v) => onChange('age_range', v)} />
          <InputRow label="Giới tính" value={content.gender} locked={disabled} onChange={disabled ? undefined : (v) => onChange('gender', v)} />
          <InputRow label="Tỷ trọng giới tính" value={content.gender_ratio} locked={disabled} onChange={disabled ? undefined : (v) => onChange('gender_ratio', v)} />
          <InputRow label="Thu nhập" value={content.income} locked={disabled} onChange={disabled ? undefined : (v) => onChange('income', v)} />
          <InputRow label="Quy mô dân số khu vực" value={content.population} locked={disabled} onChange={disabled ? undefined : (v) => onChange('population', v)} />
          <InputRow
            label="Phân khúc / chân dung"
            value={content.segments || content.personas}
            locked={disabled}
            onChange={
              disabled
                ? undefined
                : (v) => {
                    onChange('segments', v);
                    if (!str(content.personas)) onChange('personas', v);
                  }
            }
          />
          <div className="mpw-row">
            <span>Nhu cầu chính</span>
            <Area value={content.core_needs} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => onChange('core_needs', v)} />
          </div>
        </div>
      </Card>
      <Card letter="D" title="Phân tích đối thủ cạnh tranh">
        {typeof content.competitors === 'string' && !comps.length ? (
          <Area value={content.competitors} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('competitors', v)} />
        ) : (
          <EditableTable
            columns={[
              { key: 'stt', label: 'STT', width: '44px' },
              { key: 'name', label: 'Đối thủ' },
              { key: 'strength', label: 'Thế mạnh' },
              { key: 'gap', label: 'Điểm lưu ý' },
              { key: 'status', label: 'Trạng thái', kind: 'badge' },
            ]}
            rows={comps}
            disabled={disabled}
            addLabel="Thêm đối thủ"
            emptyRow={{ stt: String(comps.length + 1), name: '', strength: '', gap: '', status: 'Đang nghiên cứu' }}
            onChange={
              disabled
                ? undefined
                : (next) => {
                    const rows = next.map((r, i) => ({ ...r, stt: String(i + 1) }));
                    onChange('competitor_rows', rows);
                    onChange('competitors', rows.map((r) => str((r as Row).name)).filter(Boolean).join(', '));
                  }
            }
          />
        )}
      </Card>
      <Card letter="E" title="Insight, Cơ hội & Thách thức">
        <div className="mpw-rows">
          <MpField field="insights" className="mpw-row">
            <span>Insight chính *</span>
            <Area value={content.insights} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => onChange('insights', v)} />
          </MpField>
          <div className="mpw-row">
            <span>Cơ hội *</span>
            <Area value={content.opportunities} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => onChange('opportunities', v)} />
          </div>
          <div className="mpw-row">
            <span>Thách thức *</span>
            <Area value={content.threats} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => onChange('threats', v)} />
          </div>
        </div>
      </Card>
      <Card letter="F" title="Nguồn dữ liệu & Trạng thái xác minh">
        {typeof content.sources === 'string' && !sources.length ? (
          <Area
            value={content.sources || content.conclusion}
            locked={disabled}
            rows={3}
            onChange={
              disabled
                ? undefined
                : (v) => {
                    onChange('sources', v);
                    if (!str(content.conclusion)) onChange('conclusion', v);
                  }
            }
          />
        ) : (
          <EditableTable
            columns={[
              { key: 'stt', label: 'STT', width: '44px' },
              { key: 'name', label: 'Nguồn dữ liệu' },
              { key: 'usage', label: 'Nội dung sử dụng' },
              { key: 'status', label: 'Trạng thái', kind: 'badge' },
              { key: 'owner', label: 'Phụ trách' },
            ]}
            rows={sources}
            disabled={disabled}
            addLabel="Thêm nguồn"
            emptyRow={{ stt: String(sources.length + 1), name: '', usage: '', status: 'Chưa xác minh', owner: '' }}
            onChange={
              disabled
                ? undefined
                : (next) => {
                    const rows = next.map((r, i) => ({ ...r, stt: String(i + 1) }));
                    onChange('source_rows', rows);
                    onChange('sources', rows);
                    if (!str(content.conclusion)) onChange('conclusion', rows.map((r) => str((r as Row).name)).filter(Boolean).join(', '));
                  }
            }
          />
        )}
      </Card>
    </div>
  );
}

function ResearchPreview({ content }: { content: Record<string, unknown> }) {
  const audits = rowsOf(content.channel_audits);
  const comps = rowsOf(content.competitor_rows);
  const sources = rowsOf(content.source_rows).length ? rowsOf(content.source_rows) : rowsOf(content.sources);
  const areaName = str(content.area_name);
  const features = str(content.area_features) || (!areaName && !str(content.market_size) ? str(content.market) : '');
  return (
    <div className="mpw-grid mpw-grid-3">
      <Card letter="A" title="Nghiên cứu thị trường & khu vực">
        <div className="mpw-rows">
          <Row label="Khu vực nghiên cứu" value={areaName} />
          <Row label="Đặc điểm khu vực" value={features} />
          <Row label="Quy mô thị trường" value={content.market_size} />
          <Row label="Xu hướng ngành" value={content.industry_trend} />
          <Row label="Tốc độ tăng trưởng" value={content.growth_rate} />
        </div>
      </Card>
      <Card letter="B" title="Audit hiện trạng các kênh Marketing">
        {audits.length ? (
          <>
            <div className="mpw-note" style={{ marginBottom: 6 }}>
              {audits.length} kênh đánh giá
            </div>
            <EditableTable
              columns={[
                { key: 'channel', label: 'Kênh' },
                { key: 'current', label: 'Hiện trạng' },
                { key: 'rating', label: 'Đánh giá', kind: 'badge' },
              ]}
              rows={audits}
              disabled
            />
          </>
        ) : (
          <p className="mpw-empty">Chưa có kênh đánh giá</p>
        )}
      </Card>
      <Card letter="C" title="Phân tích khách hàng mục tiêu">
        <div className="mpw-rows">
          <Row label="Độ tuổi" value={content.age_range} />
          <Row label="Giới tính" value={content.gender} />
          <Row label="Tỷ trọng giới tính" value={content.gender_ratio} />
          <Row label="Thu nhập" value={content.income} />
          <Row label="Phân khúc" value={content.segments} />
          <Row label="Nhu cầu chính" value={content.core_needs || content.personas} />
        </div>
      </Card>
      <Card letter="D" title="Phân tích đối thủ cạnh tranh">
        {comps.length ? (
          <EditableTable
            columns={[
              { key: 'name', label: 'Đối thủ' },
              { key: 'strength', label: 'Thế mạnh' },
              { key: 'gap', label: 'Điểm lưu ý' },
            ]}
            rows={comps}
            disabled
          />
        ) : (
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{txt(content.competitors)}</p>
        )}
      </Card>
      <Card letter="E" title="Insight, Cơ hội & Thách thức">
        <div className="mpw-insight mpw-insight--in" style={{ minHeight: 0, marginBottom: 8 }}>
          <strong>Insight chính</strong>
          <p style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap' }}>{txt(content.insights)}</p>
        </div>
        <div className="mpw-insight mpw-insight--op" style={{ minHeight: 0, marginBottom: 8 }}>
          <strong>Cơ hội</strong>
          <p style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap' }}>{txt(content.opportunities)}</p>
        </div>
        <div className="mpw-insight mpw-insight--th" style={{ minHeight: 0 }}>
          <strong>Thách thức</strong>
          <p style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap' }}>{txt(content.threats)}</p>
        </div>
      </Card>
      <Card letter="F" title="Nguồn dữ liệu & Trạng thái xác minh">
        {sources.length ? (
          <EditableTable
            columns={[
              { key: 'name', label: 'Nguồn' },
              { key: 'usage', label: 'Nội dung dùng' },
              { key: 'status', label: 'Trạng thái', kind: 'badge' },
              { key: 'owner', label: 'Phụ trách' },
            ]}
            rows={sources}
            disabled
          />
        ) : (
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{txt(content.sources || content.conclusion)}</p>
        )}
      </Card>
    </div>
  );
}

function defaultPhases(raw: unknown): Row[] {
  const cur = rowsOf(raw);
  const base = [
    { key: 'T1', name: 'Xây nền', months: 'Tháng 1', objective: '', expected: '', conditions: '', budget_estimate: '' },
    { key: 'T2–T3', name: 'Tăng trưởng', months: 'Tháng 2–3', objective: '', expected: '', conditions: '', budget_estimate: '' },
    { key: 'T4–T6', name: 'Tối ưu', months: 'Tháng 4–6', objective: '', expected: '', conditions: '', budget_estimate: '' },
  ];
  return base.map((b, i) => {
    const c = cur[i] ?? {};
    return {
      ...b,
      ...c,
      name: str(c.name) || b.name,
      months: str(c.months) || b.months,
    };
  });
}

function StrategyEditor({
  content,
  disabled,
  onChange,
}: {
  content: Record<string, unknown>;
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
}) {
  const phases = defaultPhases(content.phases);
  const channels = rowsOf(content.channel_strategy);
  return (
    <div className="mpw-grid mpw-grid-3">
      <Card letter="1" title="Định hướng chiến lược tổng thể">
        <div className="mpw-rows">
          <InputRow
            label="Phương án triển khai"
            value={content.plan_option}
            locked={disabled}
            onChange={disabled ? undefined : (v) => onChange('plan_option', v)}
          />
          <MpField field="direction" className="mpw-row">
            <span>Mục tiêu chiến lược *</span>
            <Area value={content.direction} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('direction', v)} />
          </MpField>
        </div>
      </Card>
      <Card letter="2" title="Định vị & Thông điệp thương hiệu">
        <div className="mpw-rows">
          <div className="mpw-row">
            <span>Định vị (Positioning) *</span>
            <Area value={content.positioning} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => onChange('positioning', v)} />
          </div>
          <div className="mpw-row">
            <span>Thông điệp cốt lõi *</span>
            <Area value={content.message} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => onChange('message', v)} />
          </div>
        </div>
      </Card>
      <Card letter="3" title="Chiến lược kênh truyền thông">
        <EditableTable
          columns={[
            { key: 'channel', label: 'Kênh' },
            { key: 'role', label: 'Vai trò', kind: 'select', options: ['Chủ lực', 'Tăng trưởng', 'Hỗ trợ', 'Chăm sóc'] },
            { key: 'objective', label: 'Mục tiêu chính' },
          ]}
          rows={channels}
          disabled={disabled}
          addLabel="Thêm kênh"
          emptyRow={{ channel: '', role: '', objective: '', notes: '' }}
          onChange={
            disabled
              ? undefined
              : (next) => {
                  onChange('channel_strategy', next);
                  onChange('channel_roles', next.map((r) => [r.channel, r.role].filter(Boolean).join(': ')).join('\n'));
                }
          }
        />
        {!channels.length && str(content.channel_roles) ? (
          <Area value={content.channel_roles} locked={disabled} rows={2} onChange={disabled ? undefined : (v) => onChange('channel_roles', v)} />
        ) : null}
      </Card>
      <MpField field="phases" style={{ display: 'contents' }}>
      {phases.map((p, i) => (
        <Card key={str(p.key) || i} letter={`GD${i + 1}`} title={txt(p.name || p.key, `Giai đoạn ${i + 1}`)}>
          <p className="mpw-note" style={{ marginTop: 0 }}>{txt(p.months || p.key, '')}</p>
          <div className="mpw-rows">
            <div className="mpw-row">
              <span>Mục tiêu</span>
              <Area
                value={p.objective || p.milestones}
                locked={disabled}
                rows={3}
                onChange={
                  disabled
                    ? undefined
                    : (v) => {
                        const next = phases.map((x, idx) => (idx === i ? { ...x, objective: v, milestones: v } : x));
                        onChange('phases', next);
                      }
                }
              />
            </div>
            <div className="mpw-row">
              <span>Kết quả kỳ vọng</span>
              <Area
                value={p.expected || p.budget_estimate}
                locked={disabled}
                rows={2}
                onChange={
                  disabled
                    ? undefined
                    : (v) => {
                        const next = phases.map((x, idx) => (idx === i ? { ...x, expected: v } : x));
                        onChange('phases', next);
                      }
                }
              />
            </div>
            <div className="mpw-row">
              <span>Điều kiện chuyển giai đoạn</span>
              <Area
                value={p.conditions}
                locked={disabled}
                rows={2}
                onChange={
                  disabled
                    ? undefined
                    : (v) => {
                        const next = phases.map((x, idx) => (idx === i ? { ...x, conditions: v } : x));
                        onChange('phases', next);
                      }
                }
              />
            </div>
          </div>
        </Card>
      ))}
      </MpField>
    </div>
  );
}

function StrategyPreview({ content }: { content: Record<string, unknown> }) {
  const phases = defaultPhases(content.phases);
  const budgets = phases.map((p) => num(p.budget_estimate || p.expected_budget));
  const hasBudget = budgets.some((n) => n > 0);
  const totalBudget = budgets.reduce((a, b) => a + b, 0);
  const channels = rowsOf(content.channel_strategy);
  return (
    <div className="mpw-grid">
      <div className="mpw-kpis">
        <div className="mpw-kpi is-hero">
          <div className="k">Ngân sách Ads đề xuất</div>
          <div className="v">{hasBudget ? `${totalBudget.toLocaleString('vi-VN')} triệu` : 'Chưa tính'}</div>
        </div>
        <div className="mpw-kpi">
          <div className="k">Thời gian triển khai</div>
          <div className="v">6 tháng</div>
        </div>
        <div className="mpw-kpi">
          <div className="k">Số giai đoạn</div>
          <div className="v">03</div>
        </div>
      </div>
      <div className="mpw-grid mpw-grid-3">
        <Card title="Định hướng chiến lược">
          <p className="mpw-note" style={{ marginTop: 0 }}>{txt(content.plan_option, '')}</p>
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{txt(content.direction)}</p>
        </Card>
        <Card title="Định vị & thông điệp">
          <Row label="Định vị" value={content.positioning} />
          <Row label="Thông điệp" value={content.message} />
        </Card>
        <Card title="Chiến lược kênh">
          {channels.length ? (
            <EditableTable
              columns={[
                { key: 'channel', label: 'Kênh' },
                { key: 'role', label: 'Vai trò' },
                { key: 'objective', label: 'Mục tiêu' },
              ]}
              rows={channels}
              disabled
            />
          ) : (
            <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{txt(content.channel_roles)}</p>
          )}
        </Card>
        {phases.map((p, i) => (
          <Card key={str(p.key) || i} title={`${['GD1', 'GD2', 'GD3'][i] ?? `GD${i + 1}`} — ${txt(p.name || p.key)}`}>
            <p className="mpw-note" style={{ marginTop: 0 }}>{txt(p.months || p.key, '')}</p>
            {hasBudget ? <Row label="Ngân sách" value={`${budgets[i].toLocaleString('vi-VN')} triệu`} /> : <Row label="Ngân sách" value="Chưa tính" />}
            <Row label="Mục tiêu" value={p.objective || p.milestones} />
            <Row label="Kết quả kỳ vọng" value={p.expected} />
            <Row label="Điều kiện chuyển" value={p.conditions} />
          </Card>
        ))}
      </div>
    </div>
  );
}

function contentStats(topics: Row[], production: Row[], publishing: Row[]) {
  const shoot = production.filter((r) => str(r.shoot) || str(r.quay)).length;
  const hooks = topics.reduce((n, t) => n + (str(t.hook) ? 1 : 0), 0);
  return { topics: topics.length, months: 6, shoot, hooks };
}

function parseCalendar(raw: unknown, kind: 'production' | 'publishing'): Row[] {
  if (Array.isArray(raw)) return raw as Row[];
  return [];
}

function ContentPane({
  content,
  mode,
  sub,
  setSub,
  disabled,
  onChange,
}: {
  content: Record<string, unknown>;
  mode: Mode;
  sub: ContentSub;
  setSub: (s: ContentSub) => void;
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
}) {
  const topics = rowsOf(content.topics);
  const production = parseCalendar(content.production_rows ?? content.production_calendar, 'production');
  const publishing = parseCalendar(content.publishing_rows ?? content.publishing_calendar, 'publishing');
  const stats = contentStats(topics, production, publishing);
  const hasStats = stats.topics > 0;
  const edit = mode === 'editor' && !disabled;

  function importTopicsTo(kind: 'production' | 'publishing') {
    const from = topics.map((t, i) =>
      kind === 'production'
        ? {
            id: t.id || `P${String(i + 1).padStart(2, '0')}`,
            name: t.name,
            write: '',
            script: '',
            shoot: '',
            edit: '',
            approve: '',
            handover: '',
          }
        : {
            id: t.id || `P${String(i + 1).padStart(2, '0')}`,
            name: t.name,
            date: '',
            time: '',
            platform: t.channel || '',
            account: '',
            distribution: '',
          },
    );
    if (kind === 'production') {
      onChange('production_rows', from);
      onChange('production_calendar', from);
    } else {
      onChange('publishing_rows', from);
      onChange('publishing_calendar', from);
    }
  }

  return (
    <div className="mpw-grid">
      <div className="mpw-subtabs">
        {(
          [
            ['topic', 'Strategy & Topic Plan'],
            ['production', 'Production Calendar'],
            ['publishing', 'Publishing Calendar'],
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" className={`mpw-subtab${sub === k ? ' is-on' : ''}`} onClick={() => setSub(k)}>
            {label}
          </button>
        ))}
      </div>
      {hasStats ? (
        <div className="mpw-stats">
          {stats.topics} sản phẩm <span>•</span> {stats.months} tháng
          {stats.shoot ? <> <span>•</span> {stats.shoot} buổi quay</> : null}
          {stats.hooks ? <> <span>•</span> {stats.hooks} hook dự phòng</> : null}
        </div>
      ) : (
        <p className="mpw-note">Chưa có sản lượng — số liệu tổng chỉ hiện khi đã nhập topic / lịch thật.</p>
      )}

      {sub === 'topic' ? (
        <Card title={mode === 'editor' ? 'Danh mục Topic' : 'Strategy & Topic Plan'}>
          {mode === 'editor' ? (
            <div className="mpw-rows" style={{ marginBottom: 10 }}>
              <MpField field="pillars" className="mpw-row">
                <span>Content pillar *</span>
                <Area value={content.pillars} locked={disabled} rows={2} onChange={edit ? (v) => onChange('pillars', v) : undefined} />
              </MpField>
            </div>
          ) : (
            <p className="mpw-note">{txt(content.pillars)}</p>
          )}
          <MpField field="topics">
            <EditableTable
              columns={[
                { key: 'id', label: 'ID', width: '70px' },
                { key: 'name', label: 'Tên Topic' },
                { key: 'pillar', label: 'Pillar' },
                { key: 'format', label: 'Định dạng' },
                { key: 'channel', label: 'Kênh' },
              ]}
              rows={topics}
              disabled={!edit}
              addLabel="Thêm topic"
              emptyRow={{ id: `T${String(topics.length + 1).padStart(2, '0')}`, name: '', pillar: '', format: '', channel: '', hook: '' }}
              onChange={edit ? (next) => onChange('topics', next) : undefined}
            />
          </MpField>
          {mode === 'editor' ? (
            <div style={{ marginTop: 8 }}>
              <div className="mpw-lbl">Sản lượng / ghi chú</div>
              <Area value={content.volume_notes} locked={disabled} rows={2} onChange={edit ? (v) => onChange('volume_notes', v) : undefined} />
            </div>
          ) : null}
        </Card>
      ) : null}

      {sub === 'production' ? (
        <Card title="Production Calendar">
          {mode === 'editor' && typeof content.production_calendar === 'string' && str(content.production_calendar) && !production.length ? (
            <Area value={content.production_calendar} locked={disabled} rows={3} onChange={edit ? (v) => onChange('production_calendar', v) : undefined} />
          ) : null}
          <EditableTable
            columns={[
              { key: 'id', label: 'ID', width: '70px' },
              { key: 'name', label: 'Tên Topic' },
              { key: 'write', label: 'Viết' },
              { key: 'script', label: 'Duyệt KB' },
              { key: 'shoot', label: 'Quay' },
              { key: 'edit', label: 'Dựng/TK' },
              { key: 'approve', label: 'Duyệt TP' },
              { key: 'handover', label: 'Bàn giao' },
            ]}
            rows={production}
            disabled={!edit}
            addLabel="Thêm dòng sản xuất"
            emptyRow={{ id: '', name: '', write: '', script: '', shoot: '', edit: '', approve: '', handover: '' }}
            onChange={
              edit
                ? (next) => {
                    onChange('production_rows', next);
                    onChange('production_calendar', next);
                  }
                : undefined
            }
          />
          {edit ? (
            <button type="button" className="mpw-btn mpw-btn-sm" style={{ marginTop: 8 }} onClick={() => importTopicsTo('production')}>
              Nhập từ Topic Plan
            </button>
          ) : (
            <p className="mpw-note">Số thứ tự ngày là mốc tương đối trong lịch sản xuất.</p>
          )}
        </Card>
      ) : null}

      {sub === 'publishing' ? (
        <Card title="Publishing Calendar">
          {mode === 'preview' ? (
            <PublishingCalendarView rows={publishing} />
          ) : (
            <>
              {typeof content.publishing_calendar === 'string' && str(content.publishing_calendar) && !publishing.length ? (
                <Area value={content.publishing_calendar} locked={disabled} rows={3} onChange={edit ? (v) => onChange('publishing_calendar', v) : undefined} />
              ) : null}
              <EditableTable
                columns={[
                  { key: 'id', label: 'ID', width: '70px' },
                  { key: 'name', label: 'Tên Topic' },
                  { key: 'date', label: 'Ngày' },
                  { key: 'time', label: 'Giờ' },
                  { key: 'platform', label: 'Nền tảng' },
                  { key: 'account', label: 'Tài khoản' },
                  { key: 'distribution', label: 'Phân phối' },
                ]}
                rows={publishing}
                disabled={!edit}
                addLabel="Thêm lịch đăng"
                emptyRow={{ id: '', name: '', date: '', time: '', platform: '', account: '', distribution: '' }}
                onChange={
                  edit
                    ? (next) => {
                        onChange('publishing_rows', next);
                        onChange('publishing_calendar', next);
                      }
                    : undefined
                }
              />
              {edit ? (
                <button type="button" className="mpw-btn mpw-btn-sm" style={{ marginTop: 8 }} onClick={() => importTopicsTo('publishing')}>
                  Nhập từ Topic Plan
                </button>
              ) : null}
            </>
          )}
        </Card>
      ) : null}
    </div>
  );
}

function PublishingCalendarView({ rows }: { rows: Row[] }) {
  if (!rows.length) return <p className="mpw-empty">Chưa có lịch đăng</p>;
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const key = str(r.date) || 'Chưa xếp ngày';
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  return (
    <div className="mpw-cal">
      {Array.from(groups.entries()).map(([day, items]) => (
        <div key={day} className="mpw-cal__day">
          <h4>{day.startsWith('Chưa') ? day : `Ngày ${day}`}</h4>
          {items.map((it, i) => (
            <div key={i} className="mpw-cal__item">
              <b>{txt(it.time, '—')}</b>
              <div>{txt(it.name)}</div>
              <div className="mpw-src">
                {txt(it.platform, '')}
                {it.account ? ` · ${it.account}` : ''}
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function MediaEditor({
  content,
  disabled,
  onChange,
}: {
  content: Record<string, unknown>;
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
}) {
  const rows = rowsOf(content.monthly_budget_rows).length ? rowsOf(content.monthly_budget_rows) : rowsOf(content.monthly_budgets);
  const legacy = typeof content.monthly_budgets === 'string' ? str(content.monthly_budgets) : '';
  const setup = rowsOf(content.channel_setup);
  return (
    <div className="mpw-grid">
      <Card letter="A" title="Ngân sách kênh × tháng (triệu đồng)">
        <MpField field="monthly_budgets">
        {legacy && !rows.length ? (
          <Area value={legacy} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('monthly_budgets', v)} />
        ) : null}
        <EditableTable
          columns={[
            { key: 'channel', label: 'Kênh' },
            { key: 't1', label: 'T1', kind: 'number', width: '70px' },
            { key: 't2', label: 'T2', kind: 'number', width: '70px' },
            { key: 't3', label: 'T3', kind: 'number', width: '70px' },
            { key: 't4', label: 'T4', kind: 'number', width: '70px' },
            { key: 't5', label: 'T5', kind: 'number', width: '70px' },
            { key: 't6', label: 'T6', kind: 'number', width: '70px' },
            { key: 'total', label: 'Tổng', kind: 'number', width: '80px' },
          ]}
          rows={rows}
          disabled={disabled}
          addLabel="Thêm kênh"
          emptyRow={{ channel: '', t1: '', t2: '', t3: '', t4: '', t5: '', t6: '', total: '' }}
          onChange={
            disabled
              ? undefined
              : (next) => {
                  const withTotal = next.map((r) => {
                    const t = monthKeys().reduce((s, k) => s + num(r[k]), 0);
                    return { ...r, total: t || r.total || '' };
                  });
                  onChange('monthly_budget_rows', withTotal);
                  onChange('monthly_budgets', withTotal);
                }
          }
          footer={
            rows.length ? (
              <tr>
                <td>Tổng</td>
                {monthKeys().map((k) => (
                  <td key={k} className="num">
                    {rows.reduce((s, r) => s + num(r[k]), 0) || '—'}
                  </td>
                ))}
                <td className="num">{sumBudgetRows(rows).total || '—'}</td>
              </tr>
            ) : undefined
          }
        />
        </MpField>
      </Card>
      <Card letter="B" title="Thiết lập triển khai theo kênh">
        <EditableTable
          columns={[
            { key: 'channel', label: 'Kênh' },
            { key: 'objective', label: 'Mục tiêu' },
            { key: 'audience', label: 'Đối tượng' },
            { key: 'format', label: 'Định dạng' },
            { key: 'notes', label: 'Ghi chú' },
          ]}
          rows={setup}
          disabled={disabled}
          addLabel="Thêm thiết lập"
          emptyRow={{ channel: '', objective: '', audience: '', format: '', notes: '' }}
          onChange={
            disabled
              ? undefined
              : (next) => {
                  onChange('channel_setup', next);
                  onChange('channels', next.map((r) => [r.channel, r.objective].filter(Boolean).join(': ')).join('\n'));
                }
          }
        />
        {!setup.length && str(content.channels) ? (
          <Area value={content.channels} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('channels', v)} />
        ) : null}
      </Card>
      <div className="mpw-grid mpw-grid-2">
        <Card letter="C" title="Kế hoạch theo giai đoạn">
          <Area value={content.phase_allocation} locked={disabled} onChange={disabled ? undefined : (v) => onChange('phase_allocation', v)} />
        </Card>
        <Card letter="D" title="Giả định & lưu ý">
          <Area value={content.open_conditions || content.notes} locked={disabled} onChange={disabled ? undefined : (v) => { onChange('open_conditions', v); onChange('notes', v); }} />
        </Card>
      </div>
    </div>
  );
}

function MediaPreview({ content }: { content: Record<string, unknown> }) {
  const rows = rowsOf(content.monthly_budget_rows).length ? rowsOf(content.monthly_budget_rows) : rowsOf(content.monthly_budgets);
  const sum = sumBudgetRows(rows);
  const has = sum.total > 0;
  return (
    <div className="mpw-grid">
      <div className="mpw-kpis">
        <div className="mpw-kpi is-hero">
          <div className="k">Tổng Ads</div>
          <div className="v">{has ? `${sum.total.toLocaleString('vi-VN')} triệu` : 'Chưa tính'}</div>
        </div>
        <div className="mpw-kpi">
          <div className="k">Số kênh</div>
          <div className="v">{rows.length || '—'}</div>
        </div>
      </div>
      <div className="mpw-grid mpw-grid-2">
        <Card title="Phân bổ theo kênh">
          {has ? (
            <Donut
              parts={sum.byChannel.map((c, i) => ({ value: c.value, color: CHANNEL_COLORS[i % CHANNEL_COLORS.length], label: c.label }))}
              total={sum.total}
              center={String(sum.total)}
            />
          ) : (
            <p className="mpw-empty">Chưa tính</p>
          )}
        </Card>
        <Card title="Ngân sách theo tháng">
          <Bars items={sum.byMonth.map((v, i) => ({ label: `T${i + 1}`, value: v }))} />
        </Card>
      </div>
      <Card title="Bảng ngân sách & tỷ trọng">
        <EditableTable
          columns={[
            { key: 'channel', label: 'Kênh' },
            { key: 't1', label: 'T1', kind: 'number' },
            { key: 't2', label: 'T2', kind: 'number' },
            { key: 't3', label: 'T3', kind: 'number' },
            { key: 't4', label: 'T4', kind: 'number' },
            { key: 't5', label: 'T5', kind: 'number' },
            { key: 't6', label: 'T6', kind: 'number' },
            { key: 'total', label: 'Tổng', kind: 'number' },
          ]}
          rows={rows.map((r) => ({
            ...r,
            share: has ? `${Math.round((num(r.total || monthKeys().reduce((s, k) => s + num(r[k]), 0)) / sum.total) * 100)}%` : '—',
          }))}
          disabled
        />
      </Card>
      <Card title="Timeline Media Ads">
        <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{txt(content.phase_allocation)}</p>
      </Card>
    </div>
  );
}

function funnelOf(content: Record<string, unknown>): Record<string, unknown> {
  const f = rec(content.funnel);
  if (Object.keys(f).length) return f;
  return {
    notes: str(content.funnel),
    cpl: content.cpl,
    valid_leads: content.valid_leads,
    bookings: content.bookings,
    visits: content.visits,
    used: content.used,
    conversion: content.conversion,
    sla: content.sla,
  };
}

function leadRulesOf(content: Record<string, unknown>): Record<string, unknown> {
  const r = rec(content.lead_rule_fields);
  if (Object.keys(r).length) return r;
  return {
    response_time: content.response_time,
    classify: content.classify,
    assign: content.assign,
    min_contacts: content.min_contacts,
    lead_statuses: content.lead_statuses,
    nurture: content.nurture,
    notes: typeof content.lead_rules === 'string' ? content.lead_rules : '',
  };
}

function CrmEditor({
  content,
  disabled,
  onChange,
}: {
  content: Record<string, unknown>;
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
}) {
  const f = funnelOf(content);
  const setF = (key: string, v: string) => {
    const next = { ...f, [key]: v };
    onChange('funnel', next);
    onChange(key, v);
    if (key === 'sla') onChange('sla', v);
  };
  const rules = leadRulesOf(content);
  const setRule = (key: string, v: string) => {
    const next = { ...rules, [key]: v };
    onChange('lead_rule_fields', next);
    onChange(
      'lead_rules',
      ['response_time', 'classify', 'assign', 'min_contacts', 'lead_statuses', 'nurture', 'notes']
        .map((k) => str(next[k]))
        .filter(Boolean)
        .join('\n'),
    );
  };
  const integ = rowsOf(content.integration_rows).length ? rowsOf(content.integration_rows) : rowsOf(content.integrations);
  const defaultGoals: Row[] = [
    { phase: 'GD1 — Nền tảng', period: 'T1', focus: '', target: '' },
    { phase: 'GD2 — Tăng trưởng', period: 'T2 – T3', focus: '', target: '' },
    { phase: 'GD3 — Tối ưu', period: 'T4 – T6', focus: '', target: '' },
  ];
  const storedGoals = rowsOf(content.phase_goals);
  const goals: Row[] = (storedGoals.length ? storedGoals : defaultGoals).slice(0, 3);
  while (goals.length < 3) goals.push({ ...defaultGoals[goals.length] });
  const patchGoals = (index: number, part: Row) => {
    const base = (storedGoals.length ? storedGoals : defaultGoals).map((r) => ({ ...r }));
    while (base.length < 3) base.push({ ...defaultGoals[base.length] });
    base[index] = { ...base[index], ...part };
    onChange('phase_goals', base);
    onChange('care_process', base.map((r) => [r.phase, r.focus, r.target].filter(Boolean).join(': ')).join('\n'));
  };
  const metricRows: Row[] = [
    { key: 'cpl', name: 'CPL cơ sở *', value: f.cpl, unit: str(f.cpl_unit) || 'đồng', notes: str(f.cpl_notes) },
    { key: 'valid_leads', name: 'Lead hợp lệ *', value: f.valid_leads, unit: str(f.valid_unit) || '%', notes: str(f.valid_notes) },
    { key: 'bookings', name: 'Đặt lịch / Lead hợp lệ *', value: f.bookings, unit: str(f.book_unit) || '%', notes: str(f.book_notes) },
    { key: 'visits', name: 'Đến khám / Đặt lịch *', value: f.visits, unit: str(f.visit_unit) || '%', notes: str(f.visit_notes) },
    { key: 'used', name: 'Sử dụng DV / Đến khám *', value: f.used, unit: str(f.used_unit) || '%', notes: str(f.used_notes) },
    { key: 'conversion', name: 'Chuyển đổi toàn phễu', value: f.conversion, unit: str(f.conv_unit) || '%', notes: str(f.conv_notes) },
    { key: 'sla', name: 'SLA 15 phút *', value: f.sla || content.sla, unit: str(f.sla_unit) || '%', notes: str(f.sla_notes) },
  ];
  const patchMetric = (key: string, part: 'value' | 'unit' | 'notes', v: string) => {
    if (part === 'value') setF(key, v);
    else {
      const map: Record<string, string> = {
        cpl: 'cpl_',
        valid_leads: 'valid_',
        bookings: 'book_',
        visits: 'visit_',
        used: 'used_',
        conversion: 'conv_',
        sla: 'sla_',
      };
      setF(`${map[key] ?? ''}${part}`, v);
    }
  };

  return (
    <div className="mpw-grid mpw-grid-3">
      <Card letter="A" title="Thiết lập phễu CRM & Chỉ tiêu chuyển đổi">
        <MpField field="funnel" className="mpw-table-wrap">
          <table className="mpw-table">
            <thead>
              <tr>
                <th>Chỉ tiêu</th>
                <th>Giá trị</th>
                <th>Đơn vị</th>
                <th>Ghi chú</th>
              </tr>
            </thead>
            <tbody>
              {metricRows.map((row) => (
                <tr key={str(row.key)} data-mp-field={str(row.key) === 'sla' ? 'sla' : undefined}>
                  <td><b>{str(row.name)}</b></td>
                  <td>
                    {disabled ? txt(row.value) : <input value={str(row.value)} onChange={(e) => patchMetric(str(row.key), 'value', e.target.value)} />}
                  </td>
                  <td>
                    {disabled ? txt(row.unit) : <input value={str(row.unit)} onChange={(e) => patchMetric(str(row.key), 'unit', e.target.value)} />}
                  </td>
                  <td>
                    {disabled ? txt(row.notes, '—') : <input value={str(row.notes)} onChange={(e) => patchMetric(str(row.key), 'notes', e.target.value)} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </MpField>
      </Card>
      <Card letter="B" title="Quy tắc xử lý Lead">
        <div className="mpw-rows">
          <InputRow label="Thời gian phản hồi Lead" value={rules.response_time} locked={disabled} onChange={disabled ? undefined : (v) => setRule('response_time', v)} />
          <InputRow label="Phân loại Lead" value={rules.classify} locked={disabled} onChange={disabled ? undefined : (v) => setRule('classify', v)} />
          <InputRow label="Phân công xử lý" value={rules.assign} locked={disabled} onChange={disabled ? undefined : (v) => setRule('assign', v)} />
          <InputRow label="Số lần liên hệ tối thiểu" value={rules.min_contacts} locked={disabled} onChange={disabled ? undefined : (v) => setRule('min_contacts', v)} />
          <InputRow label="Trạng thái Lead" value={rules.lead_statuses} locked={disabled} onChange={disabled ? undefined : (v) => setRule('lead_statuses', v)} />
          <InputRow label="Quy tắc chăm sóc lại" value={rules.nurture} locked={disabled} onChange={disabled ? undefined : (v) => setRule('nurture', v)} />
          <InputRow label="Ghi chú bổ sung" value={rules.notes} locked={disabled} onChange={disabled ? undefined : (v) => setRule('notes', v)} />
        </div>
      </Card>
      <Card letter="C" title="Tích hợp & Đồng bộ CRM">
        {typeof content.integrations === 'string' && !integ.length ? (
          <Area value={content.integrations} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('integrations', v)} />
        ) : (
          <EditableTable
            columns={[
              { key: 'name', label: 'Hạng mục tích hợp' },
              { key: 'status', label: 'Trạng thái', kind: 'badge' },
              { key: 'notes', label: 'Ghi chú' },
            ]}
            rows={integ}
            disabled={disabled}
            addLabel="Thêm hạng mục"
            emptyRow={{ name: '', status: 'Chưa xác minh', notes: '' }}
            onChange={
              disabled
                ? undefined
                : (next) => {
                    onChange('integration_rows', next);
                    onChange('integrations', next);
                  }
            }
          />
        )}
      </Card>
      {goals.map((g, i) => (
        <Card key={i} letter="D" title={txt(g.phase, `GD${i + 1}`)}>
          <div className="mpw-rows">
            <InputRow
              label="Thời gian"
              value={g.period}
              locked={disabled}
              onChange={disabled ? undefined : (v) => patchGoals(i, { period: v })}
            />
            <InputRow
              label="Trọng tâm"
              value={g.focus}
              locked={disabled}
              onChange={disabled ? undefined : (v) => patchGoals(i, { focus: v })}
            />
            <InputRow
              label="Mục tiêu chính"
              value={g.target}
              locked={disabled}
              onChange={disabled ? undefined : (v) => patchGoals(i, { target: v })}
            />
          </div>
        </Card>
      ))}
    </div>
  );
}

function CrmPreview({ content }: { content: Record<string, unknown> }) {
  const f = funnelOf(content);
  const integ = rowsOf(content.integration_rows).length ? rowsOf(content.integration_rows) : rowsOf(content.integrations);
  const goals = rowsOf(content.phase_goals);
  const chips = [
    { k: 'CPL cơ sở', v: txt(f.cpl, 'Chưa tính'), s: str(f.cpl_unit) },
    { k: 'Lead hợp lệ', v: txt(f.valid_leads, 'Chưa xác nhận'), s: str(f.valid_unit) || '%' },
    { k: 'Đặt lịch / Lead hợp lệ', v: txt(f.bookings, 'Chưa xác nhận'), s: str(f.book_unit) || '%' },
    { k: 'Đến khám / Đặt lịch', v: txt(f.visits, 'Chưa xác nhận'), s: str(f.visit_unit) || '%' },
    { k: 'Sử dụng dịch vụ', v: txt(f.used, 'Chưa xác nhận'), s: str(f.used_unit) || '%' },
    { k: 'Chuyển đổi toàn phễu', v: txt(f.conversion, 'Chưa xác nhận'), s: str(f.conv_unit) || '%' },
  ];
  const steps = [
    { label: 'Lead hợp lệ', value: txt(f.valid_leads, 'Chưa xác nhận') },
    { label: 'Đặt lịch hẹn', value: txt(f.bookings, 'Chưa xác nhận') },
    { label: 'Đến khám', value: txt(f.visits, 'Chưa xác nhận') },
    { label: 'Sử dụng dịch vụ', value: txt(f.used, 'Chưa xác nhận') },
    { label: 'Chuyển đổi toàn phễu', value: txt(f.conversion, 'Chưa xác nhận') },
  ];
  const phaseCards = (goals.length ? goals : [
    { phase: 'GD1 — Nền tảng', period: 'T1', focus: '', target: '' },
    { phase: 'GD2 — Tăng trưởng', period: 'T2 – T3', focus: '', target: '' },
    { phase: 'GD3 — Tối ưu', period: 'T4 – T6', focus: '', target: '' },
  ]).slice(0, 3);
  return (
    <div className="mpw-grid">
      <div className="mpw-kpis mpw-kpis-6">
        {chips.map((c) => (
          <div key={c.k} className="mpw-kpi">
            <div className="k">{c.k}</div>
            <div className="v">{c.v}</div>
            {c.s ? <div className="s">{c.s}</div> : null}
          </div>
        ))}
      </div>
      <div className="mpw-grid mpw-grid-3">
        <Card title="Phễu chuyển đổi khách hàng">
          <Funnel steps={steps} />
          <div className="mpw-okbar" style={{ marginTop: 10 }}>
            SLA 15 phút: <b>{txt(f.sla || content.sla, 'Chưa xác nhận')}</b>
          </div>
        </Card>
        <Card title="Quy tắc xử lý Lead">
          <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{txt(content.lead_rules)}</p>
        </Card>
        <Card title="Tích hợp & vận hành CRM">
          {integ.length ? (
            <EditableTable
              columns={[
                { key: 'name', label: 'Hạng mục' },
                { key: 'status', label: 'Trạng thái', kind: 'badge' },
                { key: 'notes', label: 'Ghi chú' },
              ]}
              rows={integ}
              disabled
            />
          ) : (
            <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{txt(content.integrations)}</p>
          )}
        </Card>
        {phaseCards.map((g, i) => (
          <Card key={i} title={txt(g.phase, `GD${i + 1}`)}>
            <Row label="Thời gian" value={g.period} />
            <Row label="Trọng tâm" value={g.focus} />
            <Row label="Mục tiêu chính" value={g.target} />
          </Card>
        ))}
      </div>
    </div>
  );
}

function WorkPlanEditor({
  content,
  disabled,
  library,
  staff,
  workload,
  onLoadLibrary,
  onChange,
  onImportTopics,
}: {
  content: Record<string, unknown>;
  disabled: boolean;
  library: MarketingPlanLibraryGroup[] | null;
  staff: Staff[];
  workload?: Map<number, StaffWorkloadRow> | null;
  onLoadLibrary: () => void;
  onChange: (field: string, value: unknown) => void;
  onImportTopics: () => void;
}) {
  const items = rowsOf(content.items);
  const setItems = (next: Row[]) => onChange('items', next);
  const groups = Array.from(new Set(items.map((it) => str(it.group_name) || 'Khác')));
  const totalHours = items.reduce((s, it) => s + num(it.planned_hours) * (num(it.qty) || 1), 0);
  const totalQty = items.reduce((s, it) => s + (num(it.qty) || 1), 0);

  function patch(i: number, part: Row) {
    setItems(items.map((it, idx) => (idx === i ? { ...it, ...part } : it)));
  }

  /** Tải việc hiện tại (dự án khác + plan khác) cộng phần đang giao trong plan này. */
  function workloadPill(staffId: unknown) {
    const id = Number(staffId);
    if (!workload || !(id > 0)) return null;
    const w = workload.get(id);
    if (!w) return null;
    const here = items.filter((it) => Number(it.assignee_staff_id) === id);
    const hereHours = here.reduce((s, it) => s + num(it.planned_hours || it.hours_norm) * (num(it.qty) || 1), 0);
    const count = w.open_tasks + w.reserved_items + here.length;
    const hours = Math.round((w.open_hours + w.reserved_hours + hereHours) * 10) / 10;
    return (
      <span
        className={`mxw-wl mxw-wl--${workloadTone(w.status)}`}
        title={`Đang mở ${w.open_tasks} việc (${w.open_hours}h) ở ${w.project_count} dự án · giữ chỗ ${w.reserved_items} việc ở plan khác · ${here.length} việc trong plan này`}
      >
        {count} việc · {hours}h · {w.status_label}
      </span>
    );
  }

  return (
    <div className="mpw-grid">
      <div className="mpw-alert">Task thực tế chỉ sinh khi Marketing Leader bấm Triển Khai sau khi CEO phê duyệt Marketing Plan. Các dòng dưới đây là đầu việc kế hoạch; nhãn tải việc cho biết mỗi nhân sự đang có bao nhiêu việc.</div>
      <Card
        title="Kế hoạch công việc"
        actions={
          disabled ? null : (
            <div className="mpw-actions">
              <button type="button" className="mpw-btn mpw-btn-sm mpw-btn--soft" onClick={() => setItems([...items, { uid: `wp-${Date.now()}-${items.length + 1}`, title: '', item_code: '', group_name: '', qty: 1, planned_hours: 0, hours_norm: 0, assignee_staff_id: null, assignee_name: '', deadline: '', acceptance: '', notes: '', source: 'custom' }])}>
                Thêm công việc
              </button>
              <button type="button" className="mpw-btn mpw-btn-sm" onClick={onLoadLibrary}>
                Thư viện dịch vụ
              </button>
              <button type="button" className="mpw-btn mpw-btn-sm" onClick={onImportTopics}>
                Nhập từ Tab trước
              </button>
            </div>
          )
        }
      >
        <MpField field="items" className="mpw-table-wrap">
          <table className="mpw-table">
            <thead>
              <tr>
                <th>STT</th>
                <th>Task ID</th>
                <th>Nhóm</th>
                <th>Đầu công việc</th>
                <th>Số lượng</th>
                <th>Định mức giờ công</th>
                <th>Tổng giờ công</th>
                <th>Người thực hiện</th>
                <th>Deadline</th>
                <th>Tiêu chí nghiệm thu</th>
                <th>Ghi chú</th>
                {!disabled ? <th /> : null}
              </tr>
            </thead>
            <tbody>
              {items.length === 0 ? (
                <tr>
                  <td colSpan={12} className="mpw-empty">
                    Chưa có đầu việc
                  </td>
                </tr>
              ) : (
                items.map((item, i) => {
                  const hours = (num(item.planned_hours) || num(item.hours_norm)) * (num(item.qty) || 1);
                  return (
                    <tr key={str(item.uid) || i}>
                      <td>{i + 1}</td>
                      <td className="mpw-src">Chưa sinh Task</td>
                      <td>
                        {disabled ? (
                          txt(item.group_name, '—')
                        ) : (
                          <input value={str(item.group_name)} onChange={(e) => patch(i, { group_name: e.target.value })} />
                        )}
                      </td>
                      <td>
                        {disabled ? (
                          txt(item.title || item.item_code)
                        ) : (
                          <>
                            <input value={str(item.title)} onChange={(e) => patch(i, { title: e.target.value })} />
                            <div className="mpw-src">{str(item.item_code)}</div>
                          </>
                        )}
                      </td>
                      <td>
                        {disabled ? (
                          txt(item.qty, '1')
                        ) : (
                          <input type="number" value={str(item.qty ?? 1)} onChange={(e) => patch(i, { qty: Number(e.target.value) })} />
                        )}
                      </td>
                      <td>
                        {disabled ? (
                          txt(item.planned_hours || item.hours_norm, '0')
                        ) : (
                          <input type="number" value={str(item.planned_hours ?? item.hours_norm ?? 0)} onChange={(e) => patch(i, { planned_hours: Number(e.target.value), hours_norm: Number(e.target.value) })} />
                        )}
                      </td>
                      <td className="num">{hours || '—'}</td>
                      <td>
                        {disabled ? (
                          <>
                            {txt(item.assignee_name)}
                            {workloadPill(item.assignee_staff_id) ? <div>{workloadPill(item.assignee_staff_id)}</div> : null}
                          </>
                        ) : (
                          <>
                          <select
                            value={item.assignee_staff_id ? String(item.assignee_staff_id) : ''}
                            onChange={(e) => {
                              const id = e.target.value ? Number(e.target.value) : null;
                              const picked = staff.find((s) => s.id === id);
                              patch(i, { assignee_staff_id: id, assignee_name: picked?.name ?? '' });
                            }}
                          >
                            <option value="">— Chọn nhân sự —</option>
                            {staff.map((s) => {
                              const w = workload?.get(s.id);
                              return (
                                <option key={s.id} value={s.id}>
                                  {w ? `${s.name} · ${w.open_tasks + w.reserved_items} việc · ${w.status_label}` : s.name}
                                </option>
                              );
                            })}
                          </select>
                          {workloadPill(item.assignee_staff_id) ? <div>{workloadPill(item.assignee_staff_id)}</div> : null}
                          </>
                        )}
                      </td>
                      <td>
                        {disabled ? (
                          txt(item.deadline, '—')
                        ) : (
                          <input type="date" value={str(item.deadline).slice(0, 10)} onChange={(e) => patch(i, { deadline: e.target.value })} />
                        )}
                      </td>
                      <td>
                        {disabled ? txt(item.acceptance, '—') : <input value={str(item.acceptance)} onChange={(e) => patch(i, { acceptance: e.target.value })} />}
                      </td>
                      <td>
                        {disabled ? txt(item.notes, '—') : <input value={str(item.notes)} onChange={(e) => patch(i, { notes: e.target.value })} />}
                      </td>
                      {!disabled ? (
                        <td>
                          <button type="button" className="mpw-btn mpw-btn-sm" onClick={() => setItems(items.filter((_, idx) => idx !== i))}>
                            Xóa
                          </button>
                        </td>
                      ) : null}
                    </tr>
                  );
                })
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4}>Tổng {groups.length} nhóm</td>
                <td className="num">{totalQty || '—'}</td>
                <td />
                <td className="num">{totalHours ? `${totalHours}h` : '—'}</td>
                <td colSpan={disabled ? 4 : 5} />
              </tr>
            </tfoot>
          </table>
        </MpField>
        {library ? (
          <div style={{ marginTop: 12 }}>
            {library.map((group) => (
              <div key={group.group_code} style={{ marginBottom: 8 }}>
                <div className="mpw-group-h">{group.group_name}</div>
                <div className="mpw-actions">
                  {group.items.map((libItem) => (
                    <button
                      key={libItem.code}
                      type="button"
                      className="mpw-btn mpw-btn-sm"
                      disabled={disabled}
                      onClick={() =>
                        setItems([
                          ...items,
                          {
                            uid: `wp-${Date.now()}-${items.length + 1}`,
                            item_code: libItem.code,
                            title: libItem.task || libItem.code,
                            group_code: group.group_code,
                            group_name: group.group_name,
                            qty: 1,
                            planned_hours: libItem.est_hours,
                            hours_norm: libItem.est_hours,
                            role_id: libItem.role_id,
                            assignee_staff_id: null,
                            assignee_name: '',
                            deadline: '',
                            acceptance: '',
                            notes: '',
                            source: 'library',
                          },
                        ])
                      }
                    >
                      {libItem.code} · {libItem.task} ({libItem.est_hours}h)
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function WorkPlanPreview({ content }: { content: Record<string, unknown> }) {
  const items = rowsOf(content.items);
  const groups = new Map<string, Row[]>();
  for (const it of items) {
    const g = str(it.group_name) || 'Khác';
    const list = groups.get(g) ?? [];
    list.push(it);
    groups.set(g, list);
  }
  const hours = items.reduce((s, it) => s + num(it.planned_hours) * (num(it.qty) || 1), 0);
  return (
    <div className="mpw-grid">
      <div className="mpw-kpis">
        <div className="mpw-kpi is-hero"><div className="k">Đầu việc</div><div className="v">{items.length || '—'}</div></div>
        <div className="mpw-kpi"><div className="k">Tổng giờ công</div><div className="v">{hours ? `${hours}h` : 'Chưa tính'}</div></div>
        <div className="mpw-kpi"><div className="k">Nhóm</div><div className="v">{groups.size || '—'}</div></div>
      </div>
      <div className="mpw-alert">Task thực tế chỉ sinh sau khi CEO phê duyệt.</div>
      <Card title="Gantt T1–T6">
        {items.length === 0 ? (
          <p className="mpw-empty">Chưa có đầu việc</p>
        ) : (
          <div className="mpw-table-wrap">
            <table className="mpw-table">
              <thead>
                <tr>
                  <th>Nhóm / việc</th>
                  <th>Người làm</th>
                  <th>Giờ</th>
                  <th>Tiến độ T1–T6</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, i) => (
                  <tr key={i}>
                    <td>
                      <b>{txt(it.group_name, 'Khác')}</b>
                      <div>{txt(it.title || it.item_code)}</div>
                    </td>
                    <td>{txt(it.assignee_name)}</td>
                    <td className="num">{num(it.planned_hours) * (num(it.qty) || 1) || '—'}</td>
                    <td>
                      <div className="mpw-gantt">
                        <i style={{ left: '4%', width: '60%' }} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title="Tổng hợp theo nhóm">
        {Array.from(groups.entries()).map(([g, list]) => (
          <div key={g} className="mpw-check">
            <span>{g}</span>
            <b>
              {list.length} việc · {list.reduce((s, it) => s + num(it.planned_hours) * (num(it.qty) || 1), 0) || 0}h
            </b>
          </div>
        ))}
      </Card>
    </div>
  );
}

function BudgetEditor({
  content,
  media,
  workItems,
  disabled,
  onChange,
}: {
  content: Record<string, unknown>;
  media: Record<string, unknown>;
  workItems: Row[];
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
}) {
  const budgetRows = rowsOf(media.monthly_budget_rows).length ? rowsOf(media.monthly_budget_rows) : rowsOf(media.monthly_budgets);
  const ads = sumBudgetRows(budgetRows);
  const hours = workItems.reduce((s, it) => s + num(it.planned_hours) * (num(it.qty) || 1), 0);
  const resources = rowsOf(content.resources).length
    ? rowsOf(content.resources)
    : [
        { role: 'AM', name: '', hours: '', notes: '' },
        { role: 'ML', name: '', hours: '', notes: '' },
        { role: 'CE', name: '', hours: '', notes: '' },
        { role: 'GD', name: '', hours: '', notes: '' },
        { role: 'ME', name: '', hours: '', notes: '' },
      ];
  return (
    <div className="mpw-grid">
      <div className="mpw-grid mpw-grid-2">
        <Card letter="A" title="Ngân sách Ads" className="mpw-locked-card">
          <Row label="Tổng Ads" value={ads.total ? `${ads.total.toLocaleString('vi-VN')} triệu` : 'Chưa tính'} locked />
          <p className="mpw-src">Kế thừa từ kế hoạch quảng cáo</p>
        </Card>
        <Card letter="B" title="Đầu việc" className="mpw-locked-card">
          <Row label="Số đầu việc" value={workItems.length || '—'} locked />
          <Row label="Tổng giờ công" value={hours ? `${hours}h` : 'Chưa tính'} locked />
        </Card>
      </div>
      <Card letter="D" title="Phân bổ nguồn lực">
        <EditableTable
          columns={[
            { key: 'role', label: 'Vai trò' },
            { key: 'name', label: 'Người phụ trách' },
            { key: 'hours', label: 'Giờ công', kind: 'number' },
            { key: 'notes', label: 'Ghi chú' },
          ]}
          rows={resources}
          disabled={disabled}
          addLabel="Thêm vai trò"
          emptyRow={{ role: '', name: '', hours: '', notes: '' }}
          onChange={disabled ? undefined : (next) => onChange('resources', next)}
        />
      </Card>
      <div className="mpw-grid mpw-grid-2">
        <Card letter="E" title="Thuê ngoài / phát sinh">
          <Area value={content.outsource} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('outsource', v)} />
          <div className="mpw-lbl" style={{ marginTop: 8 }}>Phát sinh</div>
          <Area value={content.extras} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('extras', v)} />
        </Card>
        <Card letter="F" title="Tổng hợp phí & biên lợi nhuận">
          <InputRow label="Giờ công điều chỉnh" value={content.adjusted_hours} locked={disabled} onChange={disabled ? undefined : (v) => onChange('adjusted_hours', v)} />
          <InputRow label="Lý do điều chỉnh" value={content.adjustment_reason} locked={disabled} onChange={disabled ? undefined : (v) => onChange('adjustment_reason', v)} />
          <MpField field="explanation" className="mpw-row">
            <span>Giải trình / biên lợi nhuận *</span>
            <Area value={content.explanation} locked={disabled} rows={4} onChange={disabled ? undefined : (v) => onChange('explanation', v)} />
          </MpField>
          <Row label="Biên lợi nhuận" value={content.margin || 'Chưa tính'} />
        </Card>
      </div>
      <Card title="Năng lực nhân sự">
        <Area value={content.capacity_notes} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('capacity_notes', v)} />
      </Card>
    </div>
  );
}

function BudgetPreview({
  content,
  media,
  workItems,
}: {
  content: Record<string, unknown>;
  media: Record<string, unknown>;
  workItems: Row[];
}) {
  const budgetRows = rowsOf(media.monthly_budget_rows).length ? rowsOf(media.monthly_budget_rows) : rowsOf(media.monthly_budgets);
  const ads = sumBudgetRows(budgetRows);
  const hours = workItems.reduce((s, it) => s + num(it.planned_hours) * (num(it.qty) || 1), 0);
  const resources = rowsOf(content.resources);
  return (
    <div className="mpw-grid">
      <div className="mpw-kpis">
        <div className="mpw-kpi is-hero"><div className="k">Tổng Ads</div><div className="v">{ads.total ? `${ads.total.toLocaleString('vi-VN')} triệu` : 'Chưa tính'}</div></div>
        <div className="mpw-kpi"><div className="k">Giờ công kế hoạch</div><div className="v">{hours ? `${hours}h` : 'Chưa tính'}</div></div>
        <div className="mpw-kpi"><div className="k">Biên lợi nhuận</div><div className="v">{txt(content.margin, 'Chưa tính')}</div></div>
      </div>
      <div className="mpw-grid mpw-grid-2">
        <Card title="Phân bổ Ads">
          {ads.total ? (
            <Donut
              parts={ads.byChannel.map((c, i) => ({ value: c.value, color: CHANNEL_COLORS[i % CHANNEL_COLORS.length], label: c.label }))}
              total={ads.total}
              center={String(ads.total)}
            />
          ) : (
            <p className="mpw-empty">Chưa tính</p>
          )}
        </Card>
        <Card title="Ngân sách theo tháng">
          <Bars items={ads.byMonth.map((v, i) => ({ label: `T${i + 1}`, value: v }))} />
        </Card>
      </div>
      <Card title="Nguồn lực">
        <EditableTable
          columns={[
            { key: 'role', label: 'Vai trò' },
            { key: 'name', label: 'Người phụ trách' },
            { key: 'hours', label: 'Giờ công' },
            { key: 'notes', label: 'Ghi chú' },
          ]}
          rows={resources}
          disabled
        />
      </Card>
      <Card title="Tổng hợp chi phí">
        <Row label="Thuê ngoài" value={content.outsource} />
        <Row label="Phát sinh" value={content.extras} />
        <Row label="Giải trình" value={content.explanation} />
      </Card>
    </div>
  );
}

function KpiEditor({
  content,
  inheritedKpis,
  disabled,
  onChange,
}: {
  content: Record<string, unknown>;
  inheritedKpis: Array<{ group: string; name: string; target: string }>;
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
}) {
  const kpis = rowsOf(content.kpis);
  const extra = rowsOf(content.kpis_extra);
  return (
    <div className="mpw-grid">
      <div className="mpw-kpis">
        {inheritedKpis.length ? (
          inheritedKpis.map((k) => (
            <div key={k.name} className="mpw-kpi">
              <div className="k">{k.group}</div>
              <div className="v">{txt(k.target, 'Chưa xác nhận')}</div>
              <div className="s">{k.name} 🔒</div>
            </div>
          ))
        ) : (
          <div className="mpw-kpi"><div className="k">KPI kế thừa</div><div className="v">Chưa xác nhận</div></div>
        )}
      </div>
      <Card letter="A" title="KPI chính">
        <MpField field="kpis">
        <EditableTable
          columns={[
            { key: 'group', label: 'Nhóm' },
            { key: 'name', label: 'Chỉ tiêu' },
            { key: 'unit', label: 'Đơn vị' },
            { key: 'target', label: 'Mục tiêu' },
            { key: 'threshold', label: 'Ngưỡng' },
            { key: 'formula', label: 'Công thức' },
            { key: 'source', label: 'Nguồn' },
            { key: 'frequency', label: 'Tần suất' },
            { key: 'owner', label: 'Phụ trách' },
            { key: 'status', label: 'Trạng thái' },
          ]}
          rows={kpis}
          disabled={disabled}
          addLabel="Thêm KPI"
          emptyRow={{ group: '', name: '', unit: '', target: '', threshold: '', formula: '', source: '', frequency: '', owner: '', status: 'Kế thừa', alert: '' }}
          onChange={disabled ? undefined : (next) => onChange('kpis', next)}
        />
        </MpField>
      </Card>
      <Card letter="B" title="KPI bổ sung">
        <EditableTable
          columns={[
            { key: 'name', label: 'Chỉ tiêu' },
            { key: 'target', label: 'Mục tiêu' },
            { key: 'unit', label: 'Đơn vị' },
            { key: 'source', label: 'Nguồn' },
            { key: 'alert', label: 'Cảnh báo' },
          ]}
          rows={extra}
          disabled={disabled}
          addLabel="Thêm KPI bổ sung"
          emptyRow={{ name: '', target: '', unit: '', source: '', alert: '' }}
          onChange={disabled ? undefined : (next) => onChange('kpis_extra', next)}
        />
      </Card>
      <Card letter="C" title="Ghi chú đo lường">
        <Area value={content.notes} locked={disabled} onChange={disabled ? undefined : (v) => onChange('notes', v)} />
      </Card>
    </div>
  );
}

function KpiPreview({ content }: { content: Record<string, unknown> }) {
  const kpis = rowsOf(content.kpis);
  return (
    <div className="mpw-grid">
      <div className="mpw-alert">Chưa có kết quả thực tế — màn hình này thể hiện mục tiêu kế hoạch.</div>
      <div className="mpw-kpis">
        {kpis.slice(0, 4).map((k, i) => (
          <div key={i} className="mpw-kpi">
            <div className="k">{txt(k.group || k.name)}</div>
            <div className="v">{txt(k.target, 'Chưa xác nhận')}</div>
            <div className="s">{txt(k.unit, '')}</div>
          </div>
        ))}
        {!kpis.length ? (
          <div className="mpw-kpi">
            <div className="k">KPI</div>
            <div className="v">Chưa xác nhận</div>
          </div>
        ) : null}
      </div>
      <Card title="Chi tiết KPI">
        <EditableTable
          columns={[
            { key: 'group', label: 'Nhóm' },
            { key: 'name', label: 'Chỉ tiêu' },
            { key: 'unit', label: 'Đơn vị' },
            { key: 'target', label: 'Mục tiêu' },
            { key: 'threshold', label: 'Ngưỡng' },
            { key: 'source', label: 'Nguồn' },
            { key: 'frequency', label: 'Tần suất' },
            { key: 'owner', label: 'Phụ trách' },
          ]}
          rows={kpis}
          disabled
        />
      </Card>
    </div>
  );
}

function ReviewEditor({
  content,
  sections,
  disabled,
  onChange,
  onOpen,
  files,
  onUpload,
  onDownload,
  onDelete,
  uploadLabel,
  busy,
}: {
  content: Record<string, unknown>;
  sections: Record<string, MarketingPlanSectionState>;
  disabled: boolean;
  onChange: (field: string, value: unknown) => void;
  onOpen: (stepKey: MarketingPlanStepKey) => void | Promise<void>;
  files: MarketingPlanSectionFile[];
  onUpload: (file: File) => void;
  onDownload: (file: MarketingPlanSectionFile) => void;
  onDelete: (file: MarketingPlanSectionFile) => void;
  uploadLabel: string;
  busy: boolean;
}) {
  const kpiRows = [...rowsOf(sections.kpi?.content?.kpis), ...rowsOf(sections.kpi?.content?.kpis_extra)].filter(
    (row) => str(row.name) || str(row.target),
  );
  const focus = kpiRows.find((row) => str(row.target)) ?? kpiRows[0];
  const focusLine = focus ? [str(focus.name), str(focus.target)].filter(Boolean).join(' · ') : '';
  const workCount = rowsOf(sections.work_plan?.content?.items).length;
  const media = rec(sections.media?.content);
  const budgetRows = rowsOf(media.monthly_budget_rows).length ? rowsOf(media.monthly_budget_rows) : rowsOf(media.monthly_budgets);
  const adsTotal = sumBudgetRows(budgetRows).total;
  const cpl = str(funnelOf(rec(sections.crm_conversion?.content)).cpl);
  return (
    <div className="mpw-grid mpw-grid-2">
      <Card letter="A" title="Checklist 5 bước trước khi gửi CEO">
        {STEPS.filter((s) => s.key !== 'review').map((step) => {
          const complete = marketingPlanStepContentComplete(sections, step.key);
          return (
            <div key={step.key} className="mpw-check">
              <span>
                {step.no}. {step.vi}
              </span>
              <span>
                {complete ? <Badge kind="ok">Đã đủ thông tin</Badge> : <Badge kind="wait">Còn thiếu</Badge>}{' '}
                <button type="button" className="mpw-btn mpw-btn-sm" onClick={() => void onOpen(step.key)}>
                  {complete ? 'Xem' : 'Sửa'}
                </button>
              </span>
            </div>
          );
        })}
      </Card>
      <div className="mpw-grid">
        <Card letter="B" title="Tổng quan KPI">
          {kpiRows.length ? <p className="mpw-note">{kpiRows.length} chỉ tiêu</p> : cpl ? <p className="mpw-note">CPL {cpl}</p> : null}
        </Card>
        <Card letter="C" title="Cơ cấu đầu việc">
          {workCount ? <p className="mpw-note">{workCount} đầu việc</p> : null}
        </Card>
      </div>
      <Card letter="D" title="KPI trọng tâm">
        {focusLine ? <p className="mpw-note">{focusLine}</p> : cpl ? <p className="mpw-note">CPL {cpl}</p> : null}
      </Card>
      <Card letter="E" title="Ngân sách">
        {adsTotal ? <p className="mpw-note">{adsTotal.toLocaleString('vi-VN')} triệu</p> : null}
      </Card>
      <Card letter="F" title="Nội dung trình duyệt" className="mpw-span-2">
        <div className="mpw-rows">
          <MpField field="submission_notes" className="mpw-row">
            <span>Nội dung trình duyệt *</span>
            <Area value={content.submission_notes} locked={disabled} rows={4} onChange={disabled ? undefined : (v) => onChange('submission_notes', v)} />
          </MpField>
          <div className="mpw-row">
            <span>Giải trình</span>
            <Area value={content.explanation} locked={disabled} rows={3} onChange={disabled ? undefined : (v) => onChange('explanation', v)} />
          </div>
        </div>
      </Card>
      <Card letter="G" title="Đính kèm (PDF / XLSX / PPTX / DOCX, tối đa 50MB)" className="mpw-span-2">
        <FileList files={files} onDownload={onDownload} onDelete={disabled || busy ? undefined : onDelete} />
        {!disabled ? (
          <label className="mpw-drop" style={{ display: 'block', marginTop: 10, cursor: busy ? 'not-allowed' : 'pointer' }}>
            <strong>{uploadLabel}</strong>
            <div>Kéo thả hoặc chọn tệp PDF, XLSX, PPTX, DOCX</div>
            <input
              type="file"
              accept=".pdf,.xlsx,.xls,.pptx,.ppt,.docx,.doc"
              style={{ display: 'none' }}
              disabled={busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) onUpload(file);
              }}
            />
          </label>
        ) : null}
      </Card>
    </div>
  );
}

function ReviewPreview({
  content,
  ws,
}: {
  content: Record<string, unknown>;
  ws: MarketingPlanWorkspace;
}) {
  const sla = ws.workflow_status === 'pending_ceo' && ws.sla_due_at ? `Hạn ${fmtIct(ws.sla_due_at)}` : 'SLA phê duyệt: 2 giờ làm việc (chưa bắt đầu)';
  return (
    <div className="mpw-grid">
      <div className="mpw-preview-hero">
        <div>
          <h3>Hồ sơ trình CEO</h3>
          <p>{txt(content.submission_notes)}</p>
        </div>
        <div>{statusLabel(ws.workflow_status, true).text}</div>
      </div>
      <div className={ws.workflow_status === 'pending_ceo' ? 'mpw-alert' : 'mpw-okbar'}>{sla}</div>
      <Card title="Giải trình / ghi chú">
        <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{txt(content.explanation, 'Chưa có giải trình')}</p>
      </Card>
      <Card title="Lịch sử phê duyệt">
        {ws.reviews?.length ? (
          <ul className="mpw-history" style={{ margin: 0, padding: 0 }}>
            {ws.reviews.map((r) => (
              <li key={r.id}>
                <b>{r.action}</b> · {r.actor} · {fmtIct(r.created_at)}
                {r.notes ? <div>{r.notes}</div> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mpw-empty">Chưa có lịch sử phê duyệt</p>
        )}
      </Card>
    </div>
  );
}

function FileList({
  files,
  links,
  onDownload,
  onDelete,
  onRemoveLink,
}: {
  files: MarketingPlanSectionFile[];
  links?: Array<{ name: string; url: string }>;
  onDownload: (file: MarketingPlanSectionFile) => void;
  onDelete?: (file: MarketingPlanSectionFile) => void;
  onRemoveLink?: (i: number) => void;
}) {
  if (!files.length && !(links ?? []).length) return <p className="mpw-empty">Chưa có tệp đính kèm</p>;
  return (
    <ul style={{ margin: 0, paddingLeft: 18 }}>
      {files.map((file) => (
        <li key={file.id} style={{ marginBottom: 6 }}>
          <button type="button" className="mpw-btn mpw-btn-sm mpw-btn--ghost" onClick={() => onDownload(file)}>
            {file.file_name}
          </button>
          <span className="mpw-src"> · {formatBytes(file.byte_size)}</span>
          {onDelete ? (
            <button type="button" className="mpw-btn mpw-btn-sm" style={{ marginLeft: 6 }} onClick={() => onDelete(file)}>
              Xóa
            </button>
          ) : null}
        </li>
      ))}
      {(links ?? []).map((att, i) => (
        <li key={`${att.url}-${i}`} style={{ marginBottom: 6 }}>
          <a href={att.url} target="_blank" rel="noreferrer">
            {att.name}
          </a>
          <span className="mpw-src"> · liên kết</span>
          {onRemoveLink ? (
            <button type="button" className="mpw-btn mpw-btn-sm" style={{ marginLeft: 6 }} onClick={() => onRemoveLink(i)}>
              Xóa
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}


export function MarketingPlanLeadWorkspace({
  token,
  detail,
  user,
  canEdit,
  onUpdated,
  onMessage,
  onError,
}: {
  token: string;
  detail: MarketingPlanWorkspaceDetail;
  user: StoredStaffUser | null;
  canEdit: boolean;
  onUpdated: (next: MarketingPlanWorkspaceDetail) => void;
  onMessage: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const ws = detail.workspace as MarketingPlanWorkspace;
  const [stepKey, setStepKey] = useState<MarketingPlanStepKey>('overview');
  const [mode, setMode] = useState<Mode>('editor');
  const [sub, setSub] = useState<ContentSub>('topic');
  const [localDrafts, setLocalDrafts] = useState<Partial<Record<SectionKey, MarketingPlanSectionState>>>({});
  const [busy, setBusy] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveEpochRef = useRef(0);
  const localDraftsRef = useRef(localDrafts);
  const stepKeyRef = useRef(stepKey);
  const wsSectionsRef = useRef(ws.sections);
  localDraftsRef.current = localDrafts;
  stepKeyRef.current = stepKey;
  wsSectionsRef.current = ws.sections;
  const step = STEPS.find((s) => s.key === stepKey)!;
  const [returnNotes, setReturnNotes] = useState(ws.return_notes || '');
  const [library, setLibrary] = useState<MarketingPlanLibraryGroup[] | null>(null);
  const [attachName, setAttachName] = useState('');
  const [attachUrl, setAttachUrl] = useState('');
  const [uploadPhase, setUploadPhase] = useState<'idle' | 'uploading'>('idle');
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [workload, setWorkload] = useState<Map<number, StaffWorkloadRow> | null>(null);
  const mpwRef = useRef<HTMLDivElement>(null);
  const headerSubmitWrapRef = useRef<HTMLSpanElement>(null);
  const footerSubmitWrapRef = useRef<HTMLSpanElement>(null);
  const [pendingFocusField, setPendingFocusField] = useState<string | null>(null);
  const [pendingFocusTick, setPendingFocusTick] = useState(0);
  const [missingPopoverOpen, setMissingPopoverOpen] = useState(false);
  const [missingPopoverAnchor, setMissingPopoverAnchor] = useState<'header' | 'footer' | null>(null);

  useEffect(() => {
    if (!(step.sections as readonly SectionKey[]).includes('work_plan')) return;
    let cancelled = false;
    void fetchStaffWorkload(token, detail.id)
      .then((rows) => {
        if (!cancelled) setWorkload(new Map(rows.map((r) => [r.staff_id, r])));
      })
      .catch(() => {
        if (!cancelled) setWorkload(null);
      });
    return () => {
      cancelled = true;
    };
  }, [token, detail.id, stepKey, step.sections]);

  const locked = ws.locked || !canEdit;
  const viewerCeo = Boolean(user && (isCeoPosition(user) || isSuperAdmin(user)));
  const st = statusLabel(ws.workflow_status, stepKey === 'review');
  const inherited = ws.inherited;
  const briefContent = rec(ws.sections.brief?.content);
  const projectName = humanChip(briefContent.project_name, inherited.contract_title, inherited.lead_name);
  const pkg = humanChip(briefContent.package, briefContent.solutions, inherited.service_slug);
  const period = str(ws.sections.brief?.content?.period);
  const area = str(ws.sections.brief?.content?.area);

  function sectionDraftFor(key: SectionKey, sections = ws.sections): MarketingPlanSectionState {
    return localDrafts[key] ?? sections[key]!;
  }

  function patchSectionDraft(key: SectionKey, patch: Partial<MarketingPlanSectionState>) {
    setLocalDrafts((prev) => {
      const base = prev[key] ?? ws.sections[key]!;
      return { ...prev, [key]: { ...base, ...patch } };
    });
  }

  function setSectionContent(key: SectionKey, field: string, value: unknown) {
    setLocalDrafts((prev) => {
      const base = prev[key] ?? ws.sections[key]!;
      return { ...prev, [key]: { ...base, content: { ...base.content, [field]: value } } };
    });
  }

  function draftTabStatus(d: MarketingPlanSectionState): MarketingPlanSectionState['status'] {
    const hasContent = sectionHasAnyContent({ ...d, status: 'draft' });
    if (d.status === 'empty' && hasContent) return 'draft';
    return d.status;
  }

  async function saveDirtyInStep(
    keys: readonly SectionKey[],
    baseSections = ws.sections,
  ): Promise<MarketingPlanWorkspaceDetail | null> {
    let sections = baseSections;
    let last: MarketingPlanWorkspaceDetail | null = null;
    for (const key of keys) {
      const d = sectionDraftFor(key, sections);
      if (!marketingPlanSectionsDiffer(d, sections[key])) continue;
      const out = await saveSection(draftTabStatus(d), true, { key, draft: d, blockUi: false });
      if (!out) return null;
      last = out;
      sections = out.workspace!.sections;
    }
    return last;
  }

  function finishStepSwitch(next: MarketingPlanStepKey) {
    setStepKey(next);
    if (!(STEPS.find((s) => s.key === next)?.sections as readonly SectionKey[] | undefined)?.includes('content'))
      setSub('topic');
  }

  async function openStep(nextStep: MarketingPlanStepKey) {
    if (nextStep === stepKey) return;
    let sections = ws.sections;
    if (!locked) {
      const out = await saveDirtyInStep(step.sections, sections);
      if (out === null) {
        const blocked = step.sections.some((k) => marketingPlanSectionsDiffer(sectionDraftFor(k), ws.sections[k]));
        if (blocked) return;
      } else {
        sections = out.workspace!.sections;
      }
    }
    finishStepSwitch(nextStep);
  }

  async function jumpToMissing(item: MarketingPlanMissingItem) {
    setMissingPopoverOpen(false);
    setMissingPopoverAnchor(null);
    setMode('editor');
    const storageKey = item.section as SectionKey;
    if (storageKey === 'content') {
      const subTab = marketingPlanContentSubForField(item.field);
      if (subTab) setSub(subTab);
    }
    const targetStep = marketingPlanStepForSection(storageKey);
    await openStep(targetStep);
    setPendingFocusField(item.field);
    setPendingFocusTick((t) => t + 1);
  }

  function jumpToMissingSection(row: MarketingPlanMissingSectionGroup) {
    void jumpToMissing(row.firstItem);
  }

  useEffect(() => {
    if (!missingPopoverOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setMissingPopoverOpen(false);
        setMissingPopoverAnchor(null);
      }
    }
    function onPointer(e: MouseEvent) {
      const target = e.target as Node;
      if (headerSubmitWrapRef.current?.contains(target)) return;
      if (footerSubmitWrapRef.current?.contains(target)) return;
      setMissingPopoverOpen(false);
      setMissingPopoverAnchor(null);
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [missingPopoverOpen]);

  useEffect(() => {
    if (!pendingFocusField || !mpwRef.current) return;
    const id = window.setTimeout(() => {
      focusMarketingPlanField(mpwRef.current!, pendingFocusField);
      setPendingFocusField(null);
    }, 120);
    return () => window.clearTimeout(id);
  }, [stepKey, mode, sub, pendingFocusTick, pendingFocusField]);

  const stepDirtySig = useMemo(
    () => JSON.stringify(step.sections.map((k) => sectionDraftFor(k))),
    [ws.sections, localDrafts, stepKey],
  );

  const mergedSections = useMemo(
    () => mergeMarketingPlanSectionDrafts(ws.sections, localDrafts),
    [ws.sections, localDrafts],
  );
  const liveMissing = useMemo(() => validateMarketingPlanSectionsForSubmit(mergedSections), [mergedSections]);
  const groupedMissing = useMemo(
    () => groupMarketingPlanMissingBySection(liveMissing, STEPS, SECTION_TABS),
    [liveMissing],
  );
  const showSubmitBtn = showMarketingPlanSubmitActions(canEdit, ws.locked, ws.workflow_status);

  useEffect(() => {
    if (locked) return;
    const dirty = step.sections.filter((k) => marketingPlanSectionsDiffer(sectionDraftFor(k), ws.sections[k]));
    if (!dirty.length) return;
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = setTimeout(() => {
      void saveDirtyInStep(dirty);
    }, 2500);
    return () => {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    };
  }, [stepDirtySig, locked, ws.sections, step.sections]);

  useEffect(() => {
    if (locked) return;
    function flushPendingSave() {
      const sk = stepKeyRef.current;
      const stepDef = STEPS.find((s) => s.key === sk);
      if (!stepDef) return;
      const drafts = localDraftsRef.current;
      const server = wsSectionsRef.current;
      const dirty = stepDef.sections.filter((k) => {
        const d = drafts[k] ?? server[k];
        return marketingPlanSectionsDiffer(d, server[k]);
      });
      if (dirty.length) void saveDirtyInStep(dirty, server);
    }
    function onVisibility() {
      if (document.visibilityState === 'hidden') flushPendingSave();
    }
    window.addEventListener('pagehide', flushPendingSave);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flushPendingSave);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [locked]);

  async function saveAllDirtySections(): Promise<MarketingPlanWorkspaceDetail | null> {
    const dirtyKeys: SectionKey[] = [];
    for (const key of MARKETING_PLAN_STORAGE_KEYS) {
      const d = sectionDraftFor(key);
      if (marketingPlanSectionsDiffer(d, ws.sections[key])) dirtyKeys.push(key);
    }
    if (!dirtyKeys.length) return null;
    return saveDirtyInStep(dirtyKeys);
  }

  async function onSubmitIntent(anchor: 'header' | 'footer') {
    if (busy) return;
    setBusy(true);
    try {
      let baseSections = ws.sections;
      if (!locked) {
        const saved = await saveAllDirtySections();
        if (saved === null) {
          const anyDirty = MARKETING_PLAN_STORAGE_KEYS.some((k) =>
            marketingPlanSectionsDiffer(sectionDraftFor(k), ws.sections[k]),
          );
          if (anyDirty) return;
        } else {
          baseSections = saved.workspace!.sections;
        }
      }
      const sections = mergeMarketingPlanSectionDrafts(baseSections, localDrafts);
      const missing = validateMarketingPlanSectionsForSubmit(sections);
      if (!missing.length) {
        void onSubmit();
        return;
      }
      if (missingPopoverOpen && missingPopoverAnchor === anchor) {
        setMissingPopoverOpen(false);
        setMissingPopoverAnchor(null);
        return;
      }
      setMissingPopoverAnchor(anchor);
      setMissingPopoverOpen(true);
    } finally {
      setBusy(false);
    }
  }

  function renderMissingSubmitPopover(anchor: 'header' | 'footer') {
    if (!missingPopoverOpen || missingPopoverAnchor !== anchor || !groupedMissing.length) return null;
    const popClass = anchor === 'footer' ? 'mpw-missing-pop mpw-missing-pop--up' : 'mpw-missing-pop';
    return (
      <div className={popClass} role="dialog" aria-label="Mục còn thiếu để gửi CEO">
        <div className="mpw-sd-check">
          <div className="mpw-sd-check__head">
            <h3>Chưa đủ điều kiện gửi CEO</h3>
            <span>Thiếu {groupedMissing.length} mục</span>
          </div>
          <ul className="mpw-sd-check__list">
            {groupedMissing.map((row) => (
              <li key={row.section}>
                <button type="button" className="mpw-sd-check__link" onClick={() => jumpToMissingSection(row)}>
                  {row.line}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    );
  }

  async function saveSection(
    nextStatus?: MarketingPlanSectionState['status'],
    silent = false,
    opts?: { key: SectionKey; draft?: MarketingPlanSectionState; blockUi?: boolean },
  ): Promise<MarketingPlanWorkspaceDetail | null> {
    const blockUi = opts?.blockUi ?? !silent;
    const key = opts?.key;
    if (!key) return null;
    const sectionDraft = opts?.draft ?? sectionDraftFor(key);
    const sentSnapshot = JSON.stringify(sectionDraft);
    const epoch = ++saveEpochRef.current;
    if (blockUi) setBusy(true);
    else setSaveState('saving');
    try {
      const out = await patchMarketingPlanSection(token, detail.id, key, {
        owner_staff_id: sectionDraft.owner_staff_id,
        owner_name: sectionDraft.owner_name,
        status: nextStatus ?? draftTabStatus(sectionDraft),
        deadline: sectionDraft.deadline,
        notes: sectionDraft.notes,
        attachments: sectionDraft.attachments,
        content: sectionDraft.content,
      });
      wsSectionsRef.current = out.workspace!.sections;
      onUpdated(out);
      const current = localDraftsRef.current[key] ?? out.workspace!.sections[key];
      const stillMatches = JSON.stringify(current) === sentSnapshot;
      if (stillMatches && epoch === saveEpochRef.current) {
        setLocalDrafts((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
      if (!silent) {
        if (!blockUi) setSaveState('saved');
        else onMessage('Đã lưu');
      } else if (!blockUi && epoch === saveEpochRef.current) {
        setSaveState('saved');
      }
      return out;
    } catch (err) {
      if (!silent && blockUi) onError(err instanceof Error ? err.message : 'Lưu mục thất bại');
      else if (!blockUi) setSaveState('error');
      return null;
    } finally {
      if (blockUi) setBusy(false);
    }
  }

  async function onSubmit() {
    setBusy(true);
    try {
      const review = sectionDraftFor('review');
      if (str(review.content.submission_notes)) {
        await patchMarketingPlanSection(token, detail.id, 'review', {
          owner_staff_id: review.owner_staff_id,
          owner_name: review.owner_name,
          status: 'done',
          deadline: review.deadline,
          notes: review.notes,
          attachments: review.attachments,
          content: review.content,
        });
      }
      const out = await submitMarketingPlanToCeo(token, detail.id, { notes: str(review.content.submission_notes) });
      onUpdated(out);
      setLocalDrafts((prev) => {
        const next = { ...prev };
        delete next.review;
        return next;
      });
      onMessage('Đã gửi CEO duyệt. SLA 2 giờ làm việc.');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Gửi duyệt thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function onApprove() {
    setBusy(true);
    try {
      const out = await ceoApproveMarketingPlan(token, detail.id);
      onUpdated(out);
      onMessage('CEO đã duyệt Marketing Plan. Lead có thể tiếp tục Triển khai.');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Duyệt thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function onReturn() {
    if (!returnNotes.trim()) {
      onError('Nhập lý do trả sửa');
      return;
    }
    setBusy(true);
    try {
      const out = await ceoReturnMarketingPlan(token, detail.id, { notes: returnNotes.trim() });
      onUpdated(out);
      onMessage('Đã trả sửa Marketing Plan');
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Trả sửa thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function loadLibrary() {
    if (library) return;
    try {
      const out = await fetchMarketingPlanLibraryItems(token);
      setLibrary(out.groups ?? []);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Không tải được thư viện đầu việc');
    }
  }

  function importTopicsToWork() {
    const topics = rowsOf(ws.sections.content?.content?.topics);
    if (!topics.length) {
      onError('Nội dung chưa có topic để nhập');
      return;
    }
    const existing = rowsOf(sectionDraftFor('work_plan').content.items);
    const next = [
      ...existing,
      ...topics.map((t, i) => ({
        uid: `wp-topic-${Date.now()}-${i}`,
        title: str(t.name) || 'Topic',
        item_code: str(t.id),
        group_name: str(t.pillar) || 'Content',
        qty: 1,
        planned_hours: 0,
        assignee_staff_id: null,
        assignee_name: '',
        deadline: '',
        acceptance: '',
        notes: [t.format, t.channel].filter(Boolean).join(' · '),
        source: 'content',
      })),
    ];
    setSectionContent('work_plan', 'items', next);
  }

  async function goNext() {
    const idx = STEPS.findIndex((s) => s.key === stepKey);
    if (!locked) await saveDirtyInStep(step.sections);
    if (idx < STEPS.length - 1) await openStep(STEPS[idx + 1]!.key);
  }

  async function goPrev() {
    const idx = STEPS.findIndex((s) => s.key === stepKey);
    if (!locked) await saveDirtyInStep(step.sections);
    if (idx > 0) await openStep(STEPS[idx - 1]!.key);
  }

  function exportPdf() {
    window.print();
  }

  function exportExcel() {
    const lines: string[] = [[step.no, step.vi].join(',')];
    for (const sk of step.sections) {
      const content = sectionDraftFor(sk).content;
      Object.entries(content).forEach(([k, v]) => {
        if (Array.isArray(v)) {
          lines.push(`${sk}:${k}`);
          const rows = v as Row[];
          if (rows[0]) lines.push(Object.keys(rows[0]).join(','));
          rows.forEach((r) => lines.push(Object.values(r).map((x) => `"${str(x).replace(/"/g, '""')}"`).join(',')));
        } else if (v && typeof v === 'object') {
          lines.push(`${sk}:${k},${JSON.stringify(v)}`);
        } else {
          lines.push(`${sk}:${k},"${str(v).replace(/"/g, '""')}"`);
        }
      });
    }
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `marketing-plan-${detail.id}-step-${step.no}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const title =
    mode === 'editor'
      ? 'Lập kế hoạch Marketing'
      : `Kế hoạch Marketing — Bước ${step.no}: ${step.vi} (Xem trước)`;
  const versionLabel = ws.version ? `v${Number(ws.version).toFixed(1)}` : 'v1.0';
  const uploadLabel = uploadProgressLabel(uploadPhase === 'uploading' ? 'uploading' : 'idle', uploadProgress, 'Tải file lên');
  const reviewDraft = sectionDraftFor('review');
  const mediaDraftContent = rec(sectionDraftFor('media').content);
  const workPlanItems = rowsOf(sectionDraftFor('work_plan').content?.items);
  const inheritedKpis: Array<{ group: string; name: string; target: string }> = [];
  const briefGoals = str(ws.sections.brief?.content?.goals_overall || ws.sections.brief?.content?.goals);
  if (briefGoals) inheritedKpis.push({ group: 'Mục tiêu', name: 'Marketing', target: briefGoals.slice(0, 40) });
  const funnel = funnelOf(ws.sections.crm_conversion?.content ?? {});
  if (str(funnel.cpl)) inheritedKpis.push({ group: 'CRM', name: 'CPL', target: str(funnel.cpl) });
  const adsTotal = sumBudgetRows(
    rowsOf(mediaDraftContent.monthly_budget_rows).length
      ? rowsOf(mediaDraftContent.monthly_budget_rows)
      : rowsOf(mediaDraftContent.monthly_budgets),
  ).total;
  if (adsTotal) inheritedKpis.push({ group: 'Media', name: 'Tổng Ads', target: `${adsTotal} triệu` });

  const idx = STEPS.findIndex((s) => s.key === stepKey);
  const files = ws.files?.review ?? [];
  const sectionOnChange = (key: SectionKey) => (field: string, value: unknown) => setSectionContent(key, field, value);

  return (
    <div
      ref={mpwRef}
      className="mpw"
      data-mpw-step={stepKey}
      data-mpw-mode={mode}
      data-mpw-sub={stepKey === 'content_channels' ? sub : undefined}
    >
      <div className="mpw-top">
        <div className="mpw-crumb">
          <Link href="/crm/marketing-plan">Marketing Plan</Link>
          <span className="mpw-crumb__sep">/</span>
          <span>
            {step.no}. {step.vi}
          </span>
        </div>
        <div className="mpw-title-row">
          <h1>
            {title}
            {mode === 'preview' ? <span className="mpw-ver">{versionLabel}</span> : null}
          </h1>
          <div className="mpw-actions">
            <button type="button" className={`mpw-btn mpw-btn-sm${mode === 'editor' ? ' mpw-btn--pri' : ''}`} onClick={() => setMode('editor')}>
              Editor
            </button>
            <button type="button" className={`mpw-btn mpw-btn-sm${mode === 'preview' ? ' mpw-btn--pri' : ''}`} onClick={() => setMode('preview')}>
              Preview
            </button>
            {showSubmitBtn ? (
              <span className="mpw-submit-wrap" ref={headerSubmitWrapRef}>
                <button
                  type="button"
                  className="mpw-btn mpw-btn-sm mpw-btn--pri mpw-btn--ceo"
                  disabled={busy}
                  aria-expanded={missingPopoverOpen && missingPopoverAnchor === 'header'}
                  onClick={() => onSubmitIntent('header')}
                >
                  Gửi CEO duyệt
                </button>
                {renderMissingSubmitPopover('header')}
              </span>
            ) : null}
          </div>
        </div>
        <div className="mpw-meta">
          <span className="mpw-chip">
            Dự án: <b>{projectName || 'Chưa xác nhận'}</b>
          </span>
          {pkg ? (
            <span className="mpw-chip">
              Gói dịch vụ: <b>{pkg}</b>
            </span>
          ) : null}
          <span className="mpw-chip">
            Thời gian: <b>{txt(period)}</b>
          </span>
          <span className="mpw-chip">
            Khu vực: <b>{txt(area)}</b>
          </span>
          <span className={`mpw-chip mpw-chip--${st.kind}`}>
            Trạng thái: <b>{st.text}</b>
          </span>
          {inherited.lead_id ? (
            <Link href={`/crm/leads/${inherited.lead_id}`} className="mpw-chip">
              Lead: <b>{inherited.lead_name || `#${inherited.lead_id}`}</b>
            </Link>
          ) : null}
        </div>
        <div className="mpw-tabs">
          {STEPS.map((s) => {
            const complete = marketingPlanStepContentComplete(mergedSections, s.key);
            return (
              <button
                key={s.key}
                type="button"
                className={`mpw-tab${stepKey === s.key ? ' is-on' : ''}${complete ? ' is-done' : ''}`}
                onClick={() => void openStep(s.key)}
              >
                <span className="n">
                  {s.no}
                  {complete ? <span className="tick"> ✓</span> : null}
                </span>
                <span className="l">{s.vi}</span>
              </button>
            );
          })}
        </div>
        <div className="mpw-section-head">
          <div>
            <h2>
              <span className="mpw-ico">{step.no}</span>
              {step.vi}
              {mode === 'preview' ? <span className="mpw-src"> — Xem trước</span> : null}
            </h2>
            {ws.return_notes ? <p className="error" style={{ margin: '6px 0 0' }}>Trả sửa: {ws.return_notes}</p> : null}
            {ws.workflow_status === 'approved' && ws.impl_seed?.created ? (
              <p className="mpw-note">
                Đã sinh {ws.impl_seed.created} việc triển khai từ mục Kế hoạch công việc
                {ws.impl_seed.missing_assignee ? ` (${ws.impl_seed.missing_assignee} việc chưa gán người)` : ''}.
              </p>
            ) : null}
            {ws.workflow_status === 'approved' && ws.impl_seed?.reason === 'no_project' ? (
              <p className="mpw-note">Chưa có dự án Triển khai trên Lead nên chưa sinh việc tự động.</p>
            ) : null}
          </div>
        </div>
      </div>

      {viewerCeo && ws.workflow_status === 'pending_ceo' ? (
        <div className="mpw-ceo">
          <strong>Chờ CEO phê duyệt</strong>
          {ws.sla_due_at ? <span>SLA đến {fmtIct(ws.sla_due_at)}</span> : <span>SLA 2 giờ làm việc</span>}
          <button type="button" className="mpw-btn mpw-btn--pri mpw-btn-sm" disabled={busy} onClick={() => void onApprove()}>
            CEO duyệt
          </button>
          <input
            className="mpw-input"
            value={returnNotes}
            onChange={(e) => setReturnNotes(e.target.value)}
            placeholder="Lý do trả sửa"
            style={{ minWidth: 200, height: 30, border: '1px solid #e6d2a8', borderRadius: 8, padding: '0 8px' }}
          />
          <button type="button" className="mpw-btn mpw-btn-sm" disabled={busy} onClick={() => void onReturn()}>
            Trả sửa
          </button>
        </div>
      ) : null}

      <div className="mpw-body">
        {stepKey === 'overview' ? (
          <>
            <StepBlock
              sectionKey="brief"
              title={MARKETING_PLAN_SECTION_META.brief.vi}
              meta={
                mode === 'editor' ? (
                  <SectionMetaEdit
                    draft={sectionDraftFor('brief')}
                    staff={ws.staff}
                    locked={locked}
                    onChange={(patch) => patchSectionDraft('brief', patch)}
                  />
                ) : null
              }
            >
              {mode === 'editor' ? (
                <BriefEditor
                  content={sectionDraftFor('brief').content}
                  inherited={inherited}
                  disabled={locked}
                  onChange={sectionOnChange('brief')}
                />
              ) : (
                <BriefPreview content={sectionDraftFor('brief').content} inherited={inherited} />
              )}
            </StepBlock>
            <StepBlock
              sectionKey="research"
              title={MARKETING_PLAN_SECTION_META.research.vi}
              meta={
                mode === 'editor' ? (
                  <SectionMetaEdit
                    draft={sectionDraftFor('research')}
                    staff={ws.staff}
                    locked={locked}
                    onChange={(patch) => patchSectionDraft('research', patch)}
                  />
                ) : null
              }
            >
              {mode === 'editor' ? (
                <ResearchEditor content={sectionDraftFor('research').content} disabled={locked} onChange={sectionOnChange('research')} />
              ) : (
                <ResearchPreview content={sectionDraftFor('research').content} />
              )}
            </StepBlock>
          </>
        ) : null}

        {stepKey === 'strategy' ? (
          <StepBlock
            sectionKey="strategy"
            title={MARKETING_PLAN_SECTION_META.strategy.vi}
            meta={
              mode === 'editor' ? (
                <SectionMetaEdit
                  draft={sectionDraftFor('strategy')}
                  staff={ws.staff}
                  locked={locked}
                  onChange={(patch) => patchSectionDraft('strategy', patch)}
                />
              ) : null
            }
          >
            {mode === 'editor' ? (
              <StrategyEditor content={sectionDraftFor('strategy').content} disabled={locked} onChange={sectionOnChange('strategy')} />
            ) : (
              <StrategyPreview content={sectionDraftFor('strategy').content} />
            )}
          </StepBlock>
        ) : null}

        {stepKey === 'content_channels' ? (
          <>
            <StepBlock
              sectionKey="content"
              title={MARKETING_PLAN_SECTION_META.content.vi}
              meta={
                mode === 'editor' ? (
                  <SectionMetaEdit
                    draft={sectionDraftFor('content')}
                    staff={ws.staff}
                    locked={locked}
                    onChange={(patch) => patchSectionDraft('content', patch)}
                  />
                ) : null
              }
            >
              <ContentPane
                content={sectionDraftFor('content').content}
                mode={mode}
                sub={sub}
                setSub={setSub}
                disabled={locked}
                onChange={sectionOnChange('content')}
              />
            </StepBlock>
            <StepBlock
              sectionKey="media"
              title={MARKETING_PLAN_SECTION_META.media.vi}
              meta={
                mode === 'editor' ? (
                  <SectionMetaEdit
                    draft={sectionDraftFor('media')}
                    staff={ws.staff}
                    locked={locked}
                    onChange={(patch) => patchSectionDraft('media', patch)}
                  />
                ) : null
              }
            >
              {mode === 'editor' ? (
                <MediaEditor content={sectionDraftFor('media').content} disabled={locked} onChange={sectionOnChange('media')} />
              ) : (
                <MediaPreview content={sectionDraftFor('media').content} />
              )}
            </StepBlock>
            <StepBlock
              sectionKey="crm_conversion"
              title={MARKETING_PLAN_SECTION_META.crm_conversion.vi}
              meta={
                mode === 'editor' ? (
                  <SectionMetaEdit
                    draft={sectionDraftFor('crm_conversion')}
                    staff={ws.staff}
                    locked={locked}
                    onChange={(patch) => patchSectionDraft('crm_conversion', patch)}
                  />
                ) : null
              }
            >
              {mode === 'editor' ? (
                <CrmEditor content={sectionDraftFor('crm_conversion').content} disabled={locked} onChange={sectionOnChange('crm_conversion')} />
              ) : (
                <CrmPreview content={sectionDraftFor('crm_conversion').content} />
              )}
            </StepBlock>
          </>
        ) : null}

        {stepKey === 'work_plan' ? (
          <StepBlock
            sectionKey="work_plan"
            title={MARKETING_PLAN_SECTION_META.work_plan.vi}
            meta={
              mode === 'editor' ? (
                <SectionMetaEdit
                  draft={sectionDraftFor('work_plan')}
                  staff={ws.staff}
                  locked={locked}
                  onChange={(patch) => patchSectionDraft('work_plan', patch)}
                />
              ) : null
            }
          >
            {mode === 'editor' ? (
              <WorkPlanEditor
                content={sectionDraftFor('work_plan').content}
                disabled={locked}
                library={library}
                staff={ws.staff}
                workload={workload}
                onLoadLibrary={() => void loadLibrary()}
                onChange={sectionOnChange('work_plan')}
                onImportTopics={importTopicsToWork}
              />
            ) : (
              <WorkPlanPreview content={sectionDraftFor('work_plan').content} />
            )}
          </StepBlock>
        ) : null}

        {stepKey === 'budget_kpi' ? (
          <>
            <StepBlock
              sectionKey="budget"
              title={MARKETING_PLAN_SECTION_META.budget.vi}
              meta={
                mode === 'editor' ? (
                  <SectionMetaEdit
                    draft={sectionDraftFor('budget')}
                    staff={ws.staff}
                    locked={locked}
                    onChange={(patch) => patchSectionDraft('budget', patch)}
                  />
                ) : null
              }
            >
              {mode === 'editor' ? (
                <BudgetEditor
                  content={sectionDraftFor('budget').content}
                  media={mediaDraftContent}
                  workItems={workPlanItems}
                  disabled={locked}
                  onChange={sectionOnChange('budget')}
                />
              ) : (
                <BudgetPreview
                  content={sectionDraftFor('budget').content}
                  media={mediaDraftContent}
                  workItems={workPlanItems}
                />
              )}
            </StepBlock>
            <StepBlock
              sectionKey="kpi"
              title={MARKETING_PLAN_SECTION_META.kpi.vi}
              meta={
                mode === 'editor' ? (
                  <SectionMetaEdit
                    draft={sectionDraftFor('kpi')}
                    staff={ws.staff}
                    locked={locked}
                    onChange={(patch) => patchSectionDraft('kpi', patch)}
                  />
                ) : null
              }
            >
              {mode === 'editor' ? (
                <KpiEditor
                  content={sectionDraftFor('kpi').content}
                  inheritedKpis={inheritedKpis}
                  disabled={locked}
                  onChange={sectionOnChange('kpi')}
                />
              ) : (
                <KpiPreview content={sectionDraftFor('kpi').content} />
              )}
            </StepBlock>
          </>
        ) : null}

        {stepKey === 'review' && mode === 'editor' ? (
          <StepBlock
            sectionKey="review"
            title={MARKETING_PLAN_SECTION_META.review.vi}
            meta={
              <SectionMetaEdit
                draft={reviewDraft}
                staff={ws.staff}
                locked={locked}
                onChange={(patch) => patchSectionDraft('review', patch)}
              />
            }
          >
            <ReviewEditor
              content={reviewDraft.content}
              sections={mergedSections}
              disabled={locked}
              onChange={sectionOnChange('review')}
              onOpen={openStep}
              files={files}
              uploadLabel={uploadLabel}
              busy={busy}
              onUpload={(file) => {
                setBusy(true);
                setUploadPhase('uploading');
                setUploadProgress(0);
                void uploadMarketingPlanSectionFile(token, detail.id, 'review', file, (pct) => setUploadProgress(pct))
                  .then((out) => {
                    onUpdated(out);
                    setLocalDrafts((prev) => {
                      const next = { ...prev };
                      delete next.review;
                      return next;
                    });
                    onMessage(`Đã tải lên ${file.name}`);
                  })
                  .catch((err) => onError(err instanceof Error ? err.message : 'Tải file thất bại'))
                  .finally(() => {
                    setBusy(false);
                    setUploadPhase('idle');
                    setUploadProgress(null);
                  });
              }}
              onDownload={(file) =>
                void downloadMarketingPlanSectionFile(token, detail.id, file.id, file.file_name, file.mime_type).catch((err) =>
                  onError(err instanceof Error ? err.message : 'Không tải được tệp'),
                )
              }
              onDelete={(file) => {
                setBusy(true);
                void deleteMarketingPlanSectionFile(token, detail.id, file.id)
                  .then((out) => {
                    onUpdated(out);
                    setLocalDrafts((prev) => {
                      const next = { ...prev };
                      delete next.review;
                      return next;
                    });
                    onMessage('Đã xóa tệp');
                  })
                  .catch((err) => onError(err instanceof Error ? err.message : 'Xóa tệp thất bại'))
                  .finally(() => setBusy(false));
              }}
            />
          </StepBlock>
        ) : null}
        {stepKey === 'review' && mode === 'preview' ? (
          <ReviewPreview content={reviewDraft.content} ws={ws} />
        ) : null}
      </div>

      <div className="mpw-foot">
        <button type="button" className="mpw-btn" disabled={idx === 0 || busy} onClick={() => void goPrev()}>
          Quay lại
        </button>
        <span className="mpw-save-ind" aria-live="polite">
          {mode === 'editor' && !locked && saveState === 'saving'
            ? 'Đang lưu…'
            : mode === 'editor' && !locked && saveState === 'saved'
              ? 'Đã lưu'
              : mode === 'editor' && !locked && saveState === 'error'
                ? 'Lưu thất bại'
                : ''}
        </span>
        <div className="mpw-foot__acts">
          {mode === 'preview' ? (
            <>
              <button type="button" className="mpw-btn" onClick={exportPdf}>
                Xuất PDF
              </button>
              <button type="button" className="mpw-btn" onClick={exportExcel}>
                Xuất Excel
              </button>
              <button type="button" className="mpw-btn" onClick={() => setMode('editor')}>
                Quay lại Editor
              </button>
            </>
          ) : (
            <button type="button" className="mpw-btn mpw-btn--soft" onClick={() => setMode('preview')}>
              Xem trước kế hoạch
            </button>
          )}
          {stepKey === 'review' && showSubmitBtn ? (
            <span className="mpw-submit-wrap" ref={footerSubmitWrapRef}>
              <button
                type="button"
                className="mpw-btn mpw-btn--pri"
                disabled={busy}
                aria-expanded={missingPopoverOpen && missingPopoverAnchor === 'footer'}
                onClick={() => onSubmitIntent('footer')}
              >
                Gửi CEO phê duyệt
              </button>
              {renderMissingSubmitPopover('footer')}
            </span>
          ) : (
            <button type="button" className="mpw-btn mpw-btn--pri" disabled={busy || idx === STEPS.length - 1} onClick={() => void goNext()}>
              Tiếp tục
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
