'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  approveLeadImplPlan,
  changeRequestLeadImplPlan,
  createLeadImplPlanDraft,
  fetchLeadImplPlan,
  fetchLeadImplPlanAssignees,
  fetchLeadImplPlanLibrary,
  returnLeadImplPlan,
  reviseLeadImplPlan,
  submitLeadImplPlan,
  updateLeadImplPlanRows,
  type LeadImplPlanRow,
  type LeadImplPlanSnapshot,
} from '@/lib/api';
import { isCeoPosition } from '@/lib/auth/post-login-path.util';
import { isSuperAdmin } from '@/lib/crm/lead-ae-visibility';
import type { StoredStaffUser } from '@/lib/auth';
import { fetchLeadImplProject, downloadLeadImplPlanXlsx, type LeadImplProjectSnapshot } from '@/lib/api';
import { ImplFlowStepper } from '@/components/crm/ImplFlowStepper';
import {
  implDatetimeLocalToIso,
  implDatetimeLocalValue,
  implInitials,
  implKhTt,
  implSlotLabel,
  implWorkloadLabel,
  implWorkloadTone,
} from '@/lib/crm/impl-ui';

const PLAN_STATUS_LABEL: Record<string, string> = {
  DANG_LAP_KE_HOACH: 'Đang lập kế hoạch',
  CHO_CEO_DUYET_KE_HOACH: 'Chờ CEO duyệt kế hoạch',
  DA_DUYET_KE_HOACH: 'Đã duyệt kế hoạch',
};

type EditableRow = LeadImplPlanRow & { _key: string };

function rowKey(r: LeadImplPlanRow, i: number): string {
  return String(r.id ?? `new-${i}`);
}

export function ImplPlanCard({
  token,
  leadId,
  user,
  onMessage,
  onError,
}: {
  token: string;
  leadId: number;
  user: StoredStaffUser | null;
  onMessage?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const [implProject, setImplProject] = useState<LeadImplProjectSnapshot | null>(null);
  const [snap, setSnap] = useState<LeadImplPlanSnapshot | null>(null);
  const [rows, setRows] = useState<EditableRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [submitErrors, setSubmitErrors] = useState<string[]>([]);
  const [returnComment, setReturnComment] = useState('');
  const [changeReason, setChangeReason] = useState('');
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [library, setLibrary] = useState<Array<{ group_code: string; group_name: string; items: Array<{ code: string; task: string; role_id: string | null; est_hours: number }> }>>([]);

  const project = implProject?.project ?? snap?.project;
  const caps = snap?.capabilities;
  const version = snap?.plan?.current_version;
  const versionId = version?.id;
  const showCost = Boolean(caps?.can_view_cost && snap?.plan?.cost_summary);
  const viewerCeo = Boolean(user && (isCeoPosition(user) || isSuperAdmin(user)));

  const reload = useCallback(async () => {
    try {
      const out = await fetchLeadImplPlan(token, leadId);
      setSnap(out);
      const list = out.plan?.rows ?? [];
      setRows(list.map((r, i) => ({ ...r, _key: rowKey(r, i) })));
      setLoadErr(null);
    } catch (err) {
      setLoadErr(err instanceof Error ? err.message : 'Không tải được kế hoạch');
    }
  }, [token, leadId]);

  useEffect(() => {
    void fetchLeadImplProject(token, leadId)
      .then(setImplProject)
      .catch(() => setImplProject(null));
  }, [token, leadId]);

  useEffect(() => {
    if (!project) return;
    void reload();
  }, [project, reload]);

  const grouped = useMemo(() => {
    const map = new Map<string, EditableRow[]>();
    for (const row of rows) {
      const key = row.group_code || row.group_name || 'OTHER';
      const list = map.get(key) ?? [];
      list.push(row);
      map.set(key, list);
    }
    return [...map.entries()];
  }, [rows]);

  async function loadLibrary() {
    try {
      const out = await fetchLeadImplPlanLibrary(token, leadId);
      setLibrary(out.groups ?? []);
      setLibraryOpen(true);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Không tải thư viện');
    }
  }

  async function onCreateDraft() {
    setBusy(true);
    try {
      await createLeadImplPlanDraft(token, leadId);
      await reload();
      onMessage?.('Đã tạo kế hoạch từ báo giá');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Không tạo được kế hoạch');
    } finally {
      setBusy(false);
    }
  }

  async function onSave() {
    if (!versionId) return;
    setBusy(true);
    try {
      const payload = rows.map(({ _key, assignee_name, ...r }) => ({
        ...r,
        source: r.source ?? (r.item_code ? 'library' : 'custom'),
      }));
      await updateLeadImplPlanRows(token, leadId, versionId, payload);
      await reload();
      onMessage?.('Đã lưu kế hoạch');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Lưu thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function onAssigneePick(rowKeyId: string, roleId: string | null, staffId: number) {
    if (!roleId || !versionId) return;
    try {
      const out = await fetchLeadImplPlanAssignees(token, leadId, roleId, versionId);
      const cand = out.candidates?.find((c) => c.staff_id === staffId);
      if (cand?.workload_status === 'qua_tai') {
        onMessage?.(`Cảnh báo: ${cand.name} quá tải (${cand.open_task_count ?? 0} việc đang mở)`);
      }
      setRows((prev) =>
        prev.map((r) => (r._key === rowKeyId ? { ...r, assignee_staff_id: staffId, assignee_name: cand?.name ?? r.assignee_name } : r)),
      );
    } catch {
      setRows((prev) =>
        prev.map((r) => (r._key === rowKeyId ? { ...r, assignee_staff_id: staffId } : r)),
      );
    }
  }

  async function onSubmit() {
    if (!versionId) return;
    setBusy(true);
    setSubmitErrors([]);
    try {
      const out = await submitLeadImplPlan(token, leadId, versionId);
      if (!out.ok) {
        setSubmitErrors(out.errors ?? ['Không trình được']);
        return;
      }
      await reload();
      onMessage?.('Đã trình CEO duyệt');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Trình CEO thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function onApprove() {
    if (!versionId) return;
    setBusy(true);
    try {
      await approveLeadImplPlan(token, leadId, versionId);
      await reload();
      onMessage?.('CEO đã duyệt kế hoạch');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Duyệt thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function onReturn() {
    if (!versionId || !returnComment.trim()) return;
    setBusy(true);
    try {
      await returnLeadImplPlan(token, leadId, versionId, returnComment.trim());
      await reload();
      onMessage?.('Đã trả sửa kế hoạch');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Trả sửa thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function onRevise() {
    if (!versionId) return;
    setBusy(true);
    try {
      await reviseLeadImplPlan(token, leadId, versionId);
      await reload();
      onMessage?.('Đã tạo phiên bản mới để sửa');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Không tạo phiên bản mới');
    } finally {
      setBusy(false);
    }
  }

  async function onChangeRequest() {
    if (!changeReason.trim()) return;
    setBusy(true);
    try {
      await changeRequestLeadImplPlan(token, leadId, changeReason.trim());
      await reload();
      onMessage?.('Đã tạo Change Request');
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Change Request thất bại');
    } finally {
      setBusy(false);
    }
  }

  if (!project) return null;
  const status = project.status;
  const planStatuses = ['DA_NHAN_LEADER', 'DANG_LAP_KE_HOACH', 'CHO_CEO_DUYET_KE_HOACH', 'DA_DUYET_KE_HOACH'];
  if (!planStatuses.includes(status)) return null;

  const approvedVid = snap?.plan?.effective_version_id;

  return (
    <section className="page-card impl-trienkhai-card" aria-label="Kế hoạch Marketing — Flow C">
      <ImplFlowStepper current="C" />
      <h3>Kế hoạch Marketing</h3>
      <p>
        Trạng thái: <strong>{PLAN_STATUS_LABEL[status] ?? status}</strong>
        {version ? ` · Phiên bản ${version.version_label} (${version.status})` : ''}
        {project.project_code ? ` · ${project.project_code}` : ''}
      </p>
      {!snap?.plan && (caps?.can_create ?? caps?.can_edit) ? (
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void onCreateDraft()}>
          Tạo kế hoạch
        </button>
      ) : null}
      {showCost && snap?.plan?.cost_summary ? (
        <p>
          Chi phí nội bộ <span className="muted" style={{ fontSize: '0.85em' }}>(theo giờ công)</span>:{' '}
          <strong>{Number(snap.plan.cost_summary.total_cost_vnd).toLocaleString('vi-VN')} đ</strong>
          {' · '}
          Giá báo khách: <strong>{Number(snap.plan.quote_sell_total_vnd ?? 0).toLocaleString('vi-VN')} đ</strong>
          {' · '}
          Lợi nhuận dự kiến:{' '}
          <strong>
            {Number((snap.plan.cost_summary.expected_margin_pct ?? 0) * 100).toLocaleString('vi-VN', {
              maximumFractionDigits: 1,
            })}
            %
          </strong>
          {' '}
          <span className="muted" style={{ fontSize: '0.85em' }}>
            ({Number(snap.plan.cost_summary.expected_margin_vnd ?? 0).toLocaleString('vi-VN')} đ)
          </span>
        </p>
      ) : null}
      {grouped.length > 0 ? (
        <div style={{ overflowX: 'auto', marginTop: '0.75rem' }}>
          {grouped.map(([gKey, groupRows]) => (
            <div key={gKey}>
              <p style={{ fontWeight: 600, margin: '0.5rem 0' }}>{groupRows[0]?.group_name || gKey}</p>
              <table className="table table-sm">
                <thead>
                  <tr>
                    <th>Đầu việc</th>
                    <th>SL</th>
                    <th>Người TH</th>
                    <th>Deadline</th>
                    <th>Nghiệm thu</th>
                    <th>Ghi chú</th>
                    <th>Giờ KH</th>
                  </tr>
                </thead>
                <tbody>
                  {groupRows.map((row) => (
                    <tr key={row._key}>
                      <td>
                        <input
                          className="form-control form-control-sm"
                          value={row.title}
                          disabled={!caps?.can_edit}
                          onChange={(e) =>
                            setRows((prev) =>
                              prev.map((r) => (r._key === row._key ? { ...r, title: e.target.value } : r)),
                            )
                          }
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          className="form-control form-control-sm"
                          style={{ width: '4rem' }}
                          value={row.qty}
                          disabled={!caps?.can_edit}
                          onChange={(e) =>
                            setRows((prev) =>
                              prev.map((r) => (r._key === row._key ? { ...r, qty: Number(e.target.value) } : r)),
                            )
                          }
                        />
                      </td>
                      <td>
                        <AssigneeCell
                          token={token}
                          leadId={leadId}
                          versionId={versionId}
                          roleId={row.role_id ?? null}
                          staffId={row.assignee_staff_id ?? null}
                          disabled={!caps?.can_edit}
                          onPick={(staffId) => void onAssigneePick(row._key, row.role_id ?? null, staffId)}
                        />
                      </td>
                      <td>
                        <input
                          type="datetime-local"
                          className="form-control form-control-sm"
                          aria-label="Hạn"
                          value={
                            row.due_locked && row.deadline_at
                              ? implDatetimeLocalValue(row.deadline_at)
                              : row.deadline
                                ? `${row.deadline}T18:30`
                                : ''
                          }
                          disabled={!caps?.can_edit}
                          onChange={(e) => {
                            const iso = implDatetimeLocalToIso(e.target.value);
                            setRows((prev) =>
                              prev.map((r) =>
                                r._key === row._key
                                  ? {
                                      ...r,
                                      deadline: e.target.value.slice(0, 10) || null,
                                      deadline_at: iso,
                                      due_locked: Boolean(iso),
                                    }
                                  : r,
                              ),
                            );
                          }}
                        />
                      </td>
                      <td>
                        <input
                          className="form-control form-control-sm"
                          value={row.acceptance_criteria ?? ''}
                          disabled={!caps?.can_edit}
                          onChange={(e) =>
                            setRows((prev) =>
                              prev.map((r) => (r._key === row._key ? { ...r, acceptance_criteria: e.target.value } : r)),
                            )
                          }
                        />
                      </td>
                      <td>
                        <input
                          className="form-control form-control-sm"
                          value={row.notes ?? ''}
                          disabled={!caps?.can_edit}
                          onChange={(e) =>
                            setRows((prev) =>
                              prev.map((r) => (r._key === row._key ? { ...r, notes: e.target.value } : r)),
                            )
                          }
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          className="form-control form-control-sm"
                          style={{ width: '4.5rem' }}
                          value={row.planned_hours ?? ''}
                          disabled={!caps?.can_edit}
                          onChange={(e) =>
                            setRows((prev) =>
                              prev.map((r) => (r._key === row._key ? { ...r, planned_hours: Number(e.target.value) } : r)),
                            )
                          }
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      ) : null}
      <div className="form-row" style={{ gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
        {caps?.can_edit ? (
          <>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void loadLibrary()}>
              Thêm từ thư viện
            </button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void onSave()}>
              Lưu
            </button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void onSubmit()}>
              Trình CEO
            </button>
          </>
        ) : null}
        {caps?.can_review && viewerCeo ? (
          <>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void onApprove()}>
              CEO duyệt
            </button>
            <input
              className="form-control"
              placeholder="Lý do trả sửa"
              value={returnComment}
              onChange={(e) => setReturnComment(e.target.value)}
            />
            <button type="button" className="btn btn-secondary" disabled={busy || !returnComment.trim()} onClick={() => void onReturn()}>
              Trả sửa
            </button>
          </>
        ) : null}
        {caps?.can_revise ? (
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void onRevise()}>
            Sửa (phiên bản mới)
          </button>
        ) : null}
        {caps?.can_request_change ? (
          <>
            <input
              className="form-control"
              placeholder="Lý do Change Request"
              value={changeReason}
              onChange={(e) => setChangeReason(e.target.value)}
            />
            <button type="button" className="btn btn-secondary" disabled={busy || !changeReason.trim()} onClick={() => void onChangeRequest()}>
              Tạo Change Request
            </button>
          </>
        ) : null}
        {approvedVid ? (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => {
              void downloadLeadImplPlanXlsx(token, leadId, approvedVid).catch((err) =>
                onError?.(err instanceof Error ? err.message : 'Tải file thất bại'),
              );
            }}
          >
            Tải file Kế hoạch Marketing (.xlsx)
          </button>
        ) : null}
      </div>
      {submitErrors.length ? (
        <ul className="form-error">
          {submitErrors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : null}
      {libraryOpen ? (
        <div className="page-card" style={{ marginTop: '0.75rem' }}>
          <h4>Thư viện tác vụ</h4>
          {library.map((g) => (
            <div key={g.group_code}>
              <strong>{g.group_name}</strong>
              <ul>
                {g.items.slice(0, 50).map((item) => (
                  <li key={item.code}>
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => {
                        setRows((prev) => [
                          ...prev,
                          {
                            _key: `lib-${item.code}-${Date.now()}`,
                            title: item.task,
                            item_code: item.code,
                            group_code: g.group_code,
                            group_name: g.group_name,
                            qty: 1,
                            planned_hours: item.est_hours,
                            role_id: item.role_id,
                            source: 'library',
                            sort_order: prev.length,
                          } as EditableRow,
                        ]);
                        setLibraryOpen(false);
                      }}
                    >
                      {item.code} — {item.task}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
      {loadErr ? <p className="form-error">{loadErr}</p> : null}
    </section>
  );
}

function AssigneeCell({
  token,
  leadId,
  versionId,
  roleId,
  staffId,
  disabled,
  onPick,
}: {
  token: string;
  leadId: number;
  versionId?: number;
  roleId: string | null;
  staffId: number | null;
  disabled?: boolean;
  onPick: (staffId: number) => void;
}) {
  const [candidates, setCandidates] = useState<
    Array<{
      staff_id: number;
      name: string;
      open_task_count?: number;
      planned_hours?: number;
      actual_hours?: number;
      overload: boolean;
      workload_status?: string;
      ranh_tu?: string | null;
      active_projects?: Array<{ project_code: string | null; lead_name: string }>;
    }>
  >([]);
  const selected = candidates.find((c) => c.staff_id === staffId);

  useEffect(() => {
    if (!roleId) return;
    void fetchLeadImplPlanAssignees(token, leadId, roleId, versionId).then((out) => {
      setCandidates(out.candidates ?? []);
    });
  }, [token, leadId, roleId, versionId]);

  return (
    <div className="impl-assignee-picker">
      {selected ? (
        <div className="impl-assignee-picker__chip">
          <span className="impl-name-chip__avatar">{implInitials(selected.name)}</span>
          <span>{selected.name}</span>
          <span className="muted">{selected.open_task_count ?? 0} việc</span>
          {selected.ranh_tu ? <span className="muted">Rảnh từ {implSlotLabel(selected.ranh_tu)}</span> : null}
          {selected.workload_status ? (
            <span className={`impl-pill impl-pill--${implWorkloadTone(selected.workload_status)}`}>
              {implWorkloadLabel(selected.workload_status)}
            </span>
          ) : null}
          <span className="muted">{implKhTt(selected.planned_hours ?? 0, selected.actual_hours ?? 0)}</span>
          {selected.active_projects?.length ? (
            <span className="muted"> · {selected.active_projects.length} DA</span>
          ) : null}
        </div>
      ) : null}
      <select
        className="form-control form-control-sm"
        disabled={disabled || !roleId}
        value={staffId ?? ''}
        onChange={(e) => onPick(Number(e.target.value))}
      >
        <option value="">—</option>
        {candidates.map((c) => (
          <option key={c.staff_id} value={c.staff_id}>
            {c.name} · {implWorkloadLabel(c.workload_status)} · {c.open_task_count ?? 0} việc
            {c.ranh_tu ? ` · Rảnh từ ${implSlotLabel(c.ranh_tu)}` : ''}
            {c.active_projects?.length ? ` · ${c.active_projects.length} DA` : ''}
          </option>
        ))}
      </select>
    </div>
  );
}