'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { fetchLeadImplPlanAssignees } from '@/lib/api';
import { implInitials, implSlotLabel, implWorkloadLabel, implWorkloadTone } from '@/lib/crm/impl-ui';

export type ImplPlanAssigneeCandidate = {
  staff_id: number;
  name: string;
  open_task_count?: number;
  planned_hours?: number;
  actual_hours?: number;
  overload: boolean;
  workload_status?: string;
  ranh_tu?: string | null;
};

type Suggestion = {
  staff_id: number;
  name: string;
  open_task_count: number;
  workload_status: string;
  ranh_tu: string;
};

export function ImplPlanAssigneeSelect({
  token,
  leadId,
  versionId,
  roleId,
  staffId,
  staffName,
  suggestion,
  suggestedStaffId,
  disabled,
  onPick,
  onLoaded,
}: {
  token: string;
  leadId: number;
  versionId?: number;
  roleId: string | null;
  staffId: number | null;
  staffName?: string;
  suggestion?: Suggestion | null;
  suggestedStaffId?: number | null;
  disabled?: boolean;
  onPick: (staffId: number) => void;
  onLoaded?: (candidates: ImplPlanAssigneeCandidate[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [candidates, setCandidates] = useState<ImplPlanAssigneeCandidate[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    if (!roleId) return;
    void fetchLeadImplPlanAssignees(token, leadId, roleId, versionId).then((out) => {
      const list = out.candidates ?? [];
      setCandidates(list);
      onLoadedRef.current?.(list);
    });
  }, [token, leadId, roleId, versionId]);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    function onPointer(e: MouseEvent) {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [open]);

  const selected = candidates.find((item) => item.staff_id === staffId);
  const confirmedName = selected?.name ?? staffName;
  const hint = !staffId && !staffName ? suggestion ?? null : null;
  const displayName = hint?.name ?? confirmedName ?? '';
  const status = hint?.workload_status ?? selected?.workload_status;

  const ordered = [...candidates].sort((a, b) => {
    const as = a.staff_id === suggestedStaffId ? -1 : 0;
    const bs = b.staff_id === suggestedStaffId ? -1 : 0;
    return as - bs;
  });

  function avatar(name: string, toneStatus: string | null | undefined, muted = false) {
    const tone = implWorkloadTone(toneStatus);
    return (
      <span className={`impl-plan-assignee__avatar${muted ? ' impl-plan-assignee__avatar--muted' : ''}`}>
        {implInitials(name)}
        {toneStatus ? (
          <span className={`impl-plan-assignee__dot impl-plan-assignee__dot--${tone}`} aria-hidden />
        ) : null}
      </span>
    );
  }

  function metaLine(item: { workload_status?: string | null; ranh_tu?: string | null; open_task_count?: number }) {
    const label = implWorkloadLabel(item.workload_status);
    const from = item.ranh_tu ? `từ ${implSlotLabel(item.ranh_tu)}` : null;
    const tasks = `${item.open_task_count ?? 0} việc`;
    return [label !== '—' ? label : null, from, tasks].filter(Boolean).join(' · ');
  }

  const identity = displayName ? (
    <>
      {avatar(displayName, status, Boolean(hint))}
      <span
        className={`impl-plan-assignee__name${hint ? ' impl-plan-assignee__name--hint' : ''}`}
        title={displayName}
      >
        {displayName}
      </span>
    </>
  ) : (
    <span className="impl-plan-assignee__name is-placeholder">Chọn người làm</span>
  );

  const hintLine = hint ? (
    <span className="impl-plan-assignee__hintline">
      <span className="impl-plan-assignee__tag">Gợi ý</span>
      {disabled ? null : (
        <button
          type="button"
          className="impl-plan-assignee__confirm"
          aria-label="Dùng gợi ý"
          title="Dùng gợi ý"
          onClick={() => {
            onPick(hint.staff_id);
            setOpen(false);
          }}
        >
          ✓
        </button>
      )}
    </span>
  ) : null;

  if (disabled) {
    return (
      <div className="impl-plan-assignee is-readonly" ref={rootRef} title={displayName || undefined}>
        <div className="impl-plan-assignee__face">
          <div className="impl-plan-assignee__identity">{identity}</div>
          {hintLine}
        </div>
      </div>
    );
  }

  return (
    <div className={`impl-plan-assignee${open ? ' is-open' : ''}`} ref={rootRef}>
      <div className="impl-plan-assignee__face">
        <button
          type="button"
          className="impl-plan-assignee__trigger"
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={listId}
          disabled={!roleId}
          title={displayName || 'Chọn người làm'}
          onClick={() => setOpen((value) => !value)}
        >
          {identity}
        </button>
        {hintLine}
      </div>
      {open ? (
        <ul id={listId} className="impl-plan-assignee__menu" role="listbox">
          {ordered.map((item) => {
            const sub = metaLine(item);
            const suggested = item.staff_id === suggestedStaffId;
            return (
              <li key={item.staff_id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={item.staff_id === staffId}
                  className={`impl-plan-assignee__option${suggested ? ' is-suggested' : ''}`}
                  onClick={() => {
                    onPick(item.staff_id);
                    setOpen(false);
                  }}
                >
                  {avatar(item.name, item.workload_status)}
                  <span className="impl-plan-assignee__option-main">
                    <span className="impl-plan-assignee__option-topline">
                      <span className="impl-plan-assignee__name" title={item.name}>
                        {item.name}
                      </span>
                      {suggested ? <span className="impl-plan-assignee__tag">Gợi ý</span> : null}
                    </span>
                    <span className="impl-plan-assignee__sub" title={sub}>
                      {sub}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
          {!ordered.length ? <li className="impl-plan-assignee__empty">Không có ứng viên</li> : null}
        </ul>
      ) : null}
    </div>
  );
}