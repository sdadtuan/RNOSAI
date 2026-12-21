'use client';

import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  downloadLeadImplPlanScheduleXlsx,
  fetchLeadImplPlanAssignees,
  fetchLeadImplPlanLibrary,
  type LeadImplPlanProposal,
  type LeadImplPlanRow,
} from '@/lib/api';
import {
  implDatetimeLocalToIso,
  implDatetimeLocalValue,
  implDueEarlyWarning,
  implGroupLabel,
  implGroupRank,
  implHours,
  implSlotLabel,
} from '@/lib/crm/impl-ui';
import { ImplPlanAssigneeSelect } from '@/components/crm/ImplPlanAssigneeSelect';
import { ImplPlanDepsPicker } from '@/components/crm/ImplPlanDepsPicker';

export type ImplPlanEditableRow = LeadImplPlanRow & { _key: string; predecessor_keys?: string[] };

type LibraryGroup = {
  group_code: string;
  group_name: string;
  items: Array<{ code: string; task: string; role_id: string | null; est_hours: number }>;
};

function planHoursLabel(value: number | null | undefined): string {
  return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(Number(value) || 0);
}

function parsePlanHours(raw: string): number {
  const n = Number(raw.trim().replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100) / 100;
}

function ImplPlanHoursField({
  value,
  disabled,
  onChange,
}: {
  value: number | null | undefined;
  disabled?: boolean;
  onChange: (hours: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? planHoursLabel(value);
  if (disabled) {
    return (
      <span className="impl-plan-hours" title="Giờ kế hoạch">
        {planHoursLabel(value)}h
      </span>
    );
  }
  return (
    <span className="impl-plan-hours" title="Giờ kế hoạch">
      <input
        className="impl-plan-hours__input"
        inputMode="decimal"
        aria-label="Giờ kế hoạch"
        value={shown}
        onFocus={(e) => {
          setDraft(planHoursLabel(value));
          e.currentTarget.select();
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const next = parsePlanHours(draft ?? shown);
          setDraft(null);
          if (next !== Number(value ?? 0)) onChange(next);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
      />
      <span className="impl-plan-hours__unit">h</span>
    </span>
  );
}

function roleAbbrev(roleId: string, roleLabel: string): string {
  const id = roleId.trim().toUpperCase();
  if (id === 'AE' || roleLabel.toUpperCase().includes('ACCOUNT EXECUTIVE')) return 'AE';
  if (roleLabel.toUpperCase().includes('SEO/AEO') || roleLabel.toUpperCase().includes('AEO')) return 'SEO';
  if (id.length <= 6 && /^[A-Z0-9_]+$/.test(id)) return id.replace(/_/g, '');
  const words = roleLabel.split(/[\s/]+/).filter(Boolean);
  if (words.length >= 2) return words.map((w) => w[0]).join('').toUpperCase().slice(0, 4);
  return roleLabel.slice(0, 8);
}

export function ImplWorkspacePlan({
  token,
  leadId,
  versionId,
  rows,
  canEdit,
  busy,
  proposal,
  onRows,
  onSave,
  onApplyProposal,
  onMessage,
  onError,
}: {
  token: string;
  leadId: number;
  versionId?: number;
  rows: ImplPlanEditableRow[];
  canEdit: boolean;
  busy: boolean;
  proposal?: LeadImplPlanProposal | null;
  onRows: (rows: ImplPlanEditableRow[]) => void;
  onSave: () => void;
  onApplyProposal?: () => void;
  onMessage?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [library, setLibrary] = useState<LibraryGroup[]>([]);
  const [ranhByStaff, setRanhByStaff] = useState<Record<number, string>>({});
  const [expanded, setExpanded] = useState(false);
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [titleEditKey, setTitleEditKey] = useState<string | null>(null);
  const [detailKeys, setDetailKeys] = useState<Set<string>>(() => new Set());
  const [exportBusy, setExportBusy] = useState(false);

  const grouped = useMemo(() => {
    const map = new Map<string, ImplPlanEditableRow[]>();
    for (const row of rows) {
      const label = implGroupLabel(row.group_code, row.group_name);
      const list = map.get(label) ?? [];
      list.push(row);
      map.set(label, list);
    }
    return [...map.entries()].sort((a, b) => implGroupRank(a[0]) - implGroupRank(b[0]));
  }, [rows]);

  const proposalByRow = useMemo(() => {
    const map = new Map<string, LeadImplPlanProposal['rows'][number]>();
    for (const row of proposal?.rows ?? []) {
      if (row.row_id != null) map.set(`id-${row.row_id}`, row);
      map.set(row.key, row);
    }
    return map;
  }, [proposal]);

  const roleChipLine = useMemo(() => {
    return (proposal?.summary.people_by_role ?? [])
      .map((item) => `${roleAbbrev(item.role_id, item.role_label)} ${item.count}`)
      .join(' · ');
  }, [proposal]);

  const hasUnassignedSuggestions = useMemo(() => {
    for (const row of rows) {
      if (row.assignee_staff_id) continue;
      const planRow =
        proposalByRow.get(row.id != null ? `id-${row.id}` : row._key) ?? proposalByRow.get(row._key) ?? null;
      if (planRow?.suggested_slots[0]) return true;
    }
    return false;
  }, [rows, proposalByRow]);

  const primaryIsProposal = Boolean(onApplyProposal && hasUnassignedSuggestions && canEdit);

  function patch(key: string, next: Partial<ImplPlanEditableRow>) {
    onRows(rows.map((row) => (row._key === key ? { ...row, ...next } : row)));
  }

  async function loadLibrary() {
    try {
      const out = await fetchLeadImplPlanLibrary(token, leadId);
      setLibrary(out.groups ?? []);
      setLibraryOpen(true);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Không tải thư viện');
    }
  }

  async function onAssigneePick(row: ImplPlanEditableRow, staffId: number) {
    if (!row.role_id || !versionId) {
      patch(row._key, { assignee_staff_id: staffId });
      return;
    }
    try {
      const out = await fetchLeadImplPlanAssignees(token, leadId, row.role_id, versionId);
      const cand = out.candidates?.find((item) => item.staff_id === staffId);
      if (cand?.workload_status === 'qua_tai') {
        onMessage?.(`Cảnh báo: ${cand.name} quá tải (${cand.open_task_count ?? 0} việc đang mở)`);
      }
      patch(row._key, { assignee_staff_id: staffId, assignee_name: cand?.name ?? row.assignee_name });
    } catch {
      patch(row._key, { assignee_staff_id: staffId });
    }
  }

  function addCustom() {
    onRows([
      ...rows,
      {
        _key: `custom-${Date.now()}`,
        title: '',
        qty: 1,
        planned_hours: 1,
        source: 'custom',
        sort_order: rows.length,
        group_code: 'Khác',
        group_name: 'Khác',
      },
    ]);
  }

  function removeRow(key: string) {
    onRows(
      rows
        .filter((item) => item._key !== key)
        .map((item) => ({
          ...item,
          predecessor_keys: (item.predecessor_keys ?? []).filter((k) => k !== key),
        })),
    );
    setOpenMenuKey(null);
  }

  function toggleDetail(key: string) {
    setDetailKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setOpenMenuKey(null);
  }

  function planRowFor(row: ImplPlanEditableRow) {
    return (
      proposalByRow.get(row.id != null ? `id-${row.id}` : row._key) ??
      proposalByRow.get(row._key) ??
      null
    );
  }

  function scheduleLine(row: ImplPlanEditableRow, planRow: ReturnType<typeof planRowFor>) {
    const start = planRow?.scheduled_start_at ? implSlotLabel(planRow.scheduled_start_at) : '—';
    const due =
      row.due_locked && row.deadline_at
        ? implSlotLabel(row.deadline_at)
        : planRow?.scheduled_due_at
          ? implSlotLabel(planRow.scheduled_due_at)
          : '—';
    return `${start} → ${due}`;
  }

  const renderRow = (row: ImplPlanEditableRow, layout: 'compact' | 'table') => {
    const planRow = planRowFor(row);
    const suggestion = planRow?.suggested_slots[0];
    const detailOpen = detailKeys.has(row._key);
    const dueWarn =
      row.due_locked && row.deadline_at
        ? implDueEarlyWarning(row.assignee_staff_id ? ranhByStaff[row.assignee_staff_id] : null, row.planned_hours, row.deadline_at)
        : null;

    const assignee = (
      <ImplPlanAssigneeSelect
        token={token}
        leadId={leadId}
        versionId={versionId}
        roleId={row.role_id ?? null}
        staffId={row.assignee_staff_id ?? null}
        staffName={row.assignee_name}
        suggestion={suggestion ?? null}
        suggestedStaffId={suggestion?.staff_id}
        disabled={!canEdit}
        onPick={(staffId) => void onAssigneePick(row, staffId)}
        onLoaded={(list) => {
          setRanhByStaff((prev) => {
            const next = { ...prev };
            for (const item of list) {
              if (item.ranh_tu) next[item.staff_id] = item.ranh_tu;
            }
            return next;
          });
        }}
      />
    );

    const detailFields = (
      <div className="impl-plan-detail">
        <label className="impl-plan-detail__field">
          <span>Giờ</span>
          <ImplPlanHoursField
            value={row.planned_hours}
            disabled={!canEdit}
            onChange={(planned_hours) => patch(row._key, { planned_hours })}
          />
        </label>
        <label className="impl-plan-detail__field">
          <span>Số lượng</span>
          {canEdit ? (
            <input
              className="impl-plan-input"
              type="number"
              min={0}
              value={row.qty}
              onChange={(e) => patch(row._key, { qty: Number(e.target.value) })}
            />
          ) : (
            <span>{row.qty}</span>
          )}
        </label>
        <label className="impl-plan-detail__field">
          <span>Nghiệm thu</span>
          {canEdit ? (
            <input
              className="impl-plan-input"
              value={row.acceptance_criteria ?? ''}
              onChange={(e) => patch(row._key, { acceptance_criteria: e.target.value })}
            />
          ) : (
            <span>{row.acceptance_criteria ?? '—'}</span>
          )}
        </label>
        <label className="impl-plan-detail__field">
          <span>Ghi chú</span>
          {canEdit ? (
            <input
              className="impl-plan-input"
              value={row.notes ?? ''}
              onChange={(e) => patch(row._key, { notes: e.target.value })}
            />
          ) : (
            <span>{row.notes ?? '—'}</span>
          )}
        </label>
        <label className="impl-plan-detail__field">
          <span>Hạn {row.due_locked ? '(đã khóa)' : ''}</span>
          {canEdit ? (
            <input
              className="impl-plan-input"
              type="datetime-local"
              value={
                row.due_locked && row.deadline_at
                  ? implDatetimeLocalValue(row.deadline_at)
                  : row.deadline
                    ? `${row.deadline}T18:30`
                    : ''
              }
              onChange={(e) => {
                const iso = implDatetimeLocalToIso(e.target.value);
                patch(row._key, {
                  deadline: e.target.value.slice(0, 10) || null,
                  deadline_at: iso,
                  due_locked: Boolean(iso),
                });
              }}
            />
          ) : (
            <span>{row.due_locked && row.deadline_at ? implSlotLabel(row.deadline_at) : '—'}</span>
          )}
          {dueWarn ? <span className="impl-pill impl-pill--amber">{dueWarn}</span> : null}
        </label>
      </div>
    );

    if (layout === 'table') {
      return (
        <Fragment key={row._key}>
          <tr className="impl-plan-table__row">
            <td className="impl-plan-mono" title={row.item_code ?? undefined}>
              {row.item_code ?? '—'}
            </td>
            <td>
              {canEdit && titleEditKey === row._key ? (
                <input
                  className="impl-plan-input impl-plan-input--inline"
                  autoFocus
                  value={row.title}
                  onBlur={() => setTitleEditKey(null)}
                  onChange={(e) => patch(row._key, { title: e.target.value })}
                />
              ) : (
                <button
                  type="button"
                  className="impl-plan-title-btn impl-plan-title-btn--brand"
                  disabled={!canEdit}
                  title={row.title || 'Đầu việc'}
                  onClick={() => canEdit && setTitleEditKey(row._key)}
                >
                  {row.title || 'Đầu việc'}
                </button>
              )}
            </td>
            <td className="impl-plan-assignee-cell">{assignee}</td>
            <td className="impl-num">
              <ImplPlanHoursField
                value={row.planned_hours}
                disabled={!canEdit}
                onChange={(planned_hours) => patch(row._key, { planned_hours })}
              />
            </td>
            <td className="impl-plan-when">{planRow?.scheduled_start_at ? implSlotLabel(planRow.scheduled_start_at) : '—'}</td>
            <td className="impl-plan-when">
              {row.due_locked && row.deadline_at
                ? implSlotLabel(row.deadline_at)
                : planRow?.scheduled_due_at
                  ? implSlotLabel(planRow.scheduled_due_at)
                  : '—'}
            </td>
            <td>
              <ImplPlanDepsPicker
                currentKey={row._key}
                allRows={rows}
                value={row.predecessor_keys ?? []}
                disabled={!canEdit}
                onChange={(keys) => patch(row._key, { predecessor_keys: keys })}
              />
            </td>
            <td className="impl-plan-actions-cell">
              <RowMenu
                rowKey={`table-${row._key}`}
                open={openMenuKey === `table-${row._key}`}
                canDelete={canEdit}
                onToggle={() =>
                  setOpenMenuKey(openMenuKey === `table-${row._key}` ? null : `table-${row._key}`)
                }
                onDetail={() => toggleDetail(row._key)}
                onDelete={() => removeRow(row._key)}
              />
            </td>
          </tr>
          {detailOpen ? (
            <tr className="impl-plan-table__detail">
              <td colSpan={8}>{detailFields}</td>
            </tr>
          ) : null}
        </Fragment>
      );
    }

    const titleControl =
      canEdit && titleEditKey === row._key ? (
        <input
          className="impl-plan-input impl-plan-input--title"
          autoFocus
          aria-label="Đầu việc"
          value={row.title}
          onBlur={() => setTitleEditKey(null)}
          onChange={(e) => patch(row._key, { title: e.target.value })}
        />
      ) : (
        <button
          type="button"
          className="impl-plan-title-btn impl-plan-title-btn--brand"
          disabled={!canEdit}
          title={row.title || 'Đầu việc'}
          onClick={() => canEdit && setTitleEditKey(row._key)}
        >
          {row.title || 'Đầu việc'}
        </button>
      );

    return (
      <article key={row._key} className="impl-plan-row-compact">
        <div className="impl-plan-row-compact__main">
          <div className="impl-plan-row-compact__left">
            {row.item_code ? (
              <span className="impl-plan-mono impl-plan-row-compact__code" title={row.item_code}>
                {row.item_code}
              </span>
            ) : null}
            {titleControl}
            <div className="impl-plan-row-compact__line2">
              <span className="impl-plan-sched" title="Bắt đầu → Hạn · Giờ kế hoạch">
                {scheduleLine(row, planRow)} · {planHoursLabel(row.planned_hours)}h
              </span>
            </div>
            {canEdit || (row.predecessor_keys?.length ?? 0) > 0 ? (
              <div className="impl-plan-row-compact__line3">
                <ImplPlanDepsPicker
                  currentKey={row._key}
                  allRows={rows}
                  value={row.predecessor_keys ?? []}
                  disabled={!canEdit}
                  onChange={(keys) => patch(row._key, { predecessor_keys: keys })}
                />
              </div>
            ) : null}
          </div>
          <div className="impl-plan-row-compact__right">
            {assignee}
            <RowMenu
              rowKey={`compact-${row._key}`}
              open={openMenuKey === `compact-${row._key}`}
              canDelete={canEdit}
              onToggle={() =>
                setOpenMenuKey(openMenuKey === `compact-${row._key}` ? null : `compact-${row._key}`)
              }
              onDetail={() => toggleDetail(row._key)}
              onDelete={() => removeRow(row._key)}
            />
          </div>
        </div>
        {planRow?.schedule_warning ? <p className="impl-plan-warn">{planRow.schedule_warning}</p> : null}
        {detailOpen ? detailFields : null}
      </article>
    );
  };

  return (
    <div className="impl-stack impl-plan">
      {proposal?.summary ? (
        <div className="impl-plan-summary-grid" aria-label="Tóm tắt kế hoạch">
          <div className="impl-plan-stat">
            <span className="impl-plan-stat__label">Số việc</span>
            <span className="impl-plan-stat__value">{proposal.summary.task_count}</span>
          </div>
          <div className="impl-plan-stat">
            <span className="impl-plan-stat__label">Nhân sự</span>
            <span className="impl-plan-stat__value">{proposal.summary.people_total}</span>
            {roleChipLine ? (
              <span className="impl-plan-stat__chips" title={(proposal.summary.people_by_role ?? []).map((r) => r.role_label).join(' · ')}>
                {roleChipLine}
              </span>
            ) : null}
          </div>
          <div className="impl-plan-stat">
            <span className="impl-plan-stat__label">Bắt đầu</span>
            <span className="impl-plan-stat__value">
              {proposal.summary.planned_start_at ? implSlotLabel(proposal.summary.planned_start_at) : '—'}
            </span>
          </div>
          <div className="impl-plan-stat impl-plan-stat--end">
            <span className="impl-plan-stat__label">Xong dự kiến</span>
            <span className="impl-plan-stat__value impl-plan-stat__value--green">
              {proposal.summary.planned_end_at ? implSlotLabel(proposal.summary.planned_end_at) : '—'}
            </span>
          </div>
        </div>
      ) : null}

      <div className="impl-plan-toolbar">
        {canEdit ? (
          <div className="impl-plan-toolbar__left">
            <button type="button" className="impl-plan-btn" disabled={busy} onClick={() => void loadLibrary()}>
              <span aria-hidden>＋</span>
              Thêm từ thư viện
            </button>
            <button type="button" className="impl-plan-btn" disabled={busy} onClick={addCustom}>
              <span aria-hidden>＋</span>
              Thêm việc
            </button>
            {primaryIsProposal ? (
              <button
                type="button"
                className="impl-plan-btn impl-plan-btn--primary"
                disabled={busy || !versionId}
                onClick={onApplyProposal}
              >
                Áp dụng đề xuất
              </button>
            ) : (
              <button
                type="button"
                className="impl-plan-btn impl-plan-btn--primary"
                disabled={busy || !versionId}
                onClick={onSave}
              >
                Lưu
              </button>
            )}
            {!primaryIsProposal && onApplyProposal ? (
              <button
                type="button"
                className="impl-plan-btn"
                disabled={busy || !versionId}
                onClick={onApplyProposal}
              >
                Áp dụng đề xuất
              </button>
            ) : primaryIsProposal ? (
              <button type="button" className="impl-plan-btn" disabled={busy || !versionId} onClick={onSave}>
                Lưu
              </button>
            ) : null}
            <button
              type="button"
              className="impl-plan-btn"
              disabled={busy || exportBusy || !versionId}
              onClick={() => {
                setExportBusy(true);
                void downloadLeadImplPlanScheduleXlsx(token, leadId, versionId)
                  .catch((err) => onError?.(err instanceof Error ? err.message : 'Không tải được tiến độ'))
                  .finally(() => setExportBusy(false));
              }}
            >
              Xuất tiến độ
            </button>
          </div>
        ) : (
          <div className="impl-plan-toolbar__left">
            <button
              type="button"
              className="impl-plan-btn"
              disabled={busy || exportBusy || !versionId}
              onClick={() => {
                setExportBusy(true);
                void downloadLeadImplPlanScheduleXlsx(token, leadId, versionId)
                  .catch((err) => onError?.(err instanceof Error ? err.message : 'Không tải được tiến độ'))
                  .finally(() => setExportBusy(false));
              }}
            >
              Xuất tiến độ
            </button>
          </div>
        )}
        <button
          type="button"
          className="impl-plan-btn impl-plan-btn--icon impl-plan-expand-btn"
          aria-label="Mở rộng"
          title="Mở rộng"
          onClick={() => setExpanded(true)}
        >
          <svg className="impl-plan-expand-ico" viewBox="0 0 16 16" aria-hidden>
            <path d="M6 2H3.5A1.5 1.5 0 0 0 2 3.5V6M10 2h2.5A1.5 1.5 0 0 1 14 3.5V6M6 14H3.5A1.5 1.5 0 0 1 2 12.5V10M10 14h2.5A1.5 1.5 0 0 0 14 12.5V10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      {libraryOpen ? (
        <div className="impl-lib">
          {library.map((group) => (
            <div key={group.group_code} className="impl-stack">
              <strong>{implGroupLabel(group.group_code, group.group_name)}</strong>
              {group.items.slice(0, 50).map((item) => (
                <button
                  key={item.code}
                  type="button"
                  onClick={() => {
                    onRows([
                      ...rows,
                      {
                        _key: `lib-${item.code}-${Date.now()}`,
                        title: item.task,
                        item_code: item.code,
                        group_code: group.group_code,
                        group_name: group.group_name,
                        qty: 1,
                        planned_hours: item.est_hours,
                        role_id: item.role_id,
                        source: 'library',
                        sort_order: rows.length,
                      },
                    ]);
                  }}
                >
                  <span className="impl-pill">{item.code}</span>
                  <span>{item.task}</span>
                  <span className="impl-subtle">{implHours(item.est_hours)}h</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : null}

      {grouped.length === 0 ? (
        <p className="impl-empty">
          Chưa có hạng mục
          {canEdit ? (
            <>
              {' '}
              <button type="button" className="impl-subtle-link" onClick={() => void loadLibrary()}>
                Thêm từ thư viện
              </button>
            </>
          ) : null}
        </p>
      ) : null}

      {grouped.map(([label, groupRows]) => (
        <details key={label} className="impl-group impl-plan-group" open>
          <summary>
            {label}
            <span className="impl-pill">{groupRows.length}</span>
          </summary>
          <div className="impl-group__body impl-plan-group__body">
            {groupRows.map((row) => renderRow(row, 'compact'))}
          </div>
        </details>
      ))}

      {expanded ? (
        <ImplPlanExpandedOverlay
          stats={
            proposal?.summary
              ? `Số việc ${proposal.summary.task_count} · Nhân sự ${proposal.summary.people_total} · Xong ${
                  proposal.summary.planned_end_at ? implSlotLabel(proposal.summary.planned_end_at) : '—'
                }`
              : null
          }
          onClose={() => setExpanded(false)}
        >
          <PlanExpandedTableBody grouped={grouped} renderRow={renderRow} />
        </ImplPlanExpandedOverlay>
      ) : null}
    </div>
  );
}

function RowMenu({
  rowKey,
  open,
  onToggle,
  onDetail,
  onDelete,
  canDelete = true,
}: {
  rowKey: string;
  open: boolean;
  onToggle: () => void;
  onDetail: () => void;
  onDelete: () => void;
  canDelete?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    function onPointer(e: MouseEvent) {
      const target = e.target as HTMLElement;
      if (!target.closest(`[data-menu="${rowKey}"]`)) onToggle();
    }
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open, rowKey, onToggle]);

  return (
    <div className="impl-plan-menu" data-menu={rowKey}>
      <button type="button" className="impl-plan-menu__trigger" aria-label="Thao tác" onClick={onToggle}>
        ⋯
      </button>
      {open ? (
        <div className="impl-plan-menu__panel" role="menu" onMouseDown={(e) => e.stopPropagation()}>
          <button type="button" role="menuitem" onClick={onDetail}>
            Chi tiết
          </button>
          {canDelete ? (
            <button type="button" role="menuitem" className="is-danger" onClick={onDelete}>
              Xóa
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ImplPlanExpandedOverlay({
  children,
  stats,
  onClose,
}: {
  children: ReactNode;
  stats?: string | null;
  onClose: () => void;
}) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="impl-plan-overlay" role="dialog" aria-modal="true" aria-label="Kế hoạch mở rộng">
      <button type="button" className="impl-plan-overlay__backdrop" aria-label="Đóng" onClick={onClose} />
      <div className="impl-plan-overlay__panel">
        <header className="impl-plan-overlay__head">
          <div className="impl-plan-overlay__title">
            <h4>Kế hoạch triển khai</h4>
            {stats ? <p className="impl-plan-overlay__stats">{stats}</p> : null}
          </div>
          <button type="button" className="impl-plan-btn impl-plan-btn--ghost" onClick={onClose}>
            Đóng
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

function PlanExpandedTableBody({
  grouped,
  renderRow,
}: {
  grouped: Array<[string, ImplPlanEditableRow[]]>;
  renderRow: (row: ImplPlanEditableRow, layout: 'compact' | 'table') => ReactNode;
}) {
  return (
    <div className="impl-table-wrap">
      <table className="impl-table impl-plan-table">
        <colgroup>
          <col className="impl-plan-col-code" />
          <col className="impl-plan-col-name" />
          <col className="impl-plan-col-person" />
          <col className="impl-plan-col-hours" />
          <col className="impl-plan-col-when" />
          <col className="impl-plan-col-when" />
          <col className="impl-plan-col-deps" />
          <col className="impl-plan-col-act" />
        </colgroup>
        <thead>
          <tr>
            <th>Mã</th>
            <th>Tên việc</th>
            <th>Người làm</th>
            <th className="impl-num">Giờ</th>
            <th>Bắt đầu</th>
            <th>Hạn</th>
            <th>Làm sau</th>
            <th aria-label="Thao tác" />
          </tr>
        </thead>
        <tbody>
          {grouped.map(([label, groupRows]) => (
            <Fragment key={label}>
              <tr className="impl-plan-table__group">
                <td colSpan={8}>
                  {label} · {groupRows.length}
                </td>
              </tr>
              {groupRows.map((row) => renderRow(row, 'table'))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}