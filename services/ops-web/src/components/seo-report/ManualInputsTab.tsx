'use client';

import { useCallback, useEffect, useState } from 'react';
import { isAutomationApprover } from '@/lib/automation-approver';
import type { StoredStaffUser } from '@/lib/auth';
import { canWriteSeo } from '@/lib/seo/caps';
import {
  createManualInput,
  decideManualInput,
  fetchManualInputs,
  fetchSourceStatus,
  saveSourceStatus,
  updateManualInput,
  type ManualInputRow,
  type SourceStatusRow,
} from '@/lib/seo-agent-api';
import { EmptyState, ErrorCard, SkeletonRows } from '@/components/seo-agent/bits';

const SOURCE_STATUSES = ['ok', 'chưa đồng bộ', 'chưa nhập', 'lỗi nguồn', 'vượt hạn mức', 'tắt cờ'];
const GD2_CSV_TYPES = new Set(['trends_csv', 'competitor_backlinks_csv', 'ahrefs_backlinks_csv']);
const GD3_HIDDEN_TYPES = new Set(['ai_overview_screenshot']);

function when(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('vi-VN');
}

export function ManualInputsTab({
  token,
  user,
  customerId,
  period,
}: {
  token: string;
  user: StoredStaffUser | null;
  customerId: string;
  period: string;
}) {
  const [rows, setRows] = useState<ManualInputRow[] | null>(null);
  const [sources, setSources] = useState<SourceStatusRow[] | null>(null);
  const [inputType, setInputType] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [draftType, setDraftType] = useState('gsc_page_indexing');
  const [draftValue, setDraftValue] = useState('{}');
  const [draftFile, setDraftFile] = useState('');
  const [draftNote, setDraftNote] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [sourceName, setSourceName] = useState('gsc');
  const [sourceStatus, setSourceStatus] = useState('chưa đồng bộ');
  const [sourceReason, setSourceReason] = useState('');
  const canWrite = canWriteSeo(user);
  const canApprove = isAutomationApprover(user);

  const load = useCallback(() => {
    if (!customerId || !/^\d{4}-\d{2}$/.test(period)) {
      setRows([]);
      setSources([]);
      return;
    }
    setProblem('');
    void Promise.all([
      fetchManualInputs(token, { customerId, period, inputType: inputType || undefined }),
      fetchSourceStatus(token, customerId, period),
    ])
      .then(([inputs, status]) => {
        setRows(inputs.data.filter((row) => !GD2_CSV_TYPES.has(row.input_type) && !GD3_HIDDEN_TYPES.has(row.input_type)));
        setSources(status.data);
      })
      .catch((err: unknown) => {
        setRows(null);
        setSources(null);
        setProblem(err instanceof Error ? err.message : 'Không tải được dữ liệu nhập tay.');
      });
  }, [token, customerId, period, inputType]);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    setBusy(true);
    setProblem('');
    try {
      if (GD2_CSV_TYPES.has(draftType)) throw new Error('CSV GĐ2 nhập và duyệt trên màn GĐ2.');
      if (GD3_HIDDEN_TYPES.has(draftType)) throw new Error('Ảnh chụp AI Overview nhập và duyệt trên MH14.');
      const value = JSON.parse(draftValue) as unknown;
      if (editing) {
        await updateManualInput(token, editing, { value_json: value, file_name: draftFile || null, note: draftNote });
      } else {
        await createManualInput(token, {
          customer_id: customerId,
          period,
          input_type: draftType,
          value_json: value,
          file_name: draftFile || null,
          note: draftNote,
        });
      }
      setEditing(null);
      setDraftNote('');
      load();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Không lưu được dữ liệu nhập tay.');
    } finally {
      setBusy(false);
    }
  };

  const decide = async (id: string, decision: 'approve' | 'reject') => {
    setBusy(true);
    setProblem('');
    try {
      await decideManualInput(token, id, decision);
      load();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Không duyệt được.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card2" data-sa="screen-manual-inputs">
      <div className="ch">
        <h3>Dữ liệu nhập tay</h3>
        <label className="hint">Loại
          <input className="input" value={inputType} onChange={(event) => setInputType(event.target.value)} placeholder="lọc loại" />
        </label>
      </div>
      <div className="cb">
        {problem ? <ErrorCard message={problem} onRetry={load} /> : null}
        {!rows && !problem ? <SkeletonRows count={3} /> : null}
        {rows && rows.length === 0 ? <EmptyState>Chưa có dữ liệu. Lý do: chưa nhập.</EmptyState> : null}
        {rows && rows.length > 0 ? (
          <table className="table">
            <thead>
              <tr>
                <th>Nhãn</th>
                <th>Loại</th>
                <th>Người nhập</th>
                <th>Thời điểm nhập</th>
                <th>Người sửa gần nhất</th>
                <th>Thời điểm sửa</th>
                <th>Duyệt</th>
                <th>Người duyệt</th>
                <th>Thời điểm duyệt</th>
                <th>File</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>{row.manual_label || 'nhập tay'}</td>
                  <td>{row.input_type}</td>
                  <td>{row.entered_by}</td>
                  <td>{when(row.entered_at)}</td>
                  <td>{row.updated_by}</td>
                  <td>{when(row.updated_at)}</td>
                  <td>{row.approval_status}</td>
                  <td>{row.approved_by || '—'}</td>
                  <td>{when(row.approved_at)}</td>
                  <td>{row.file_name || '—'}</td>
                  <td>
                    {canWrite ? (
                      <button type="button" className="btn btn-secondary sm" disabled={busy} onClick={() => {
                        setEditing(row.id);
                        setDraftType(row.input_type);
                        setDraftValue(JSON.stringify(row.value_json ?? {}, null, 2));
                        setDraftFile(row.file_name ?? '');
                        setDraftNote(row.note);
                      }}>Sửa</button>
                    ) : null}
                    {canApprove ? (
                      <>
                        <button type="button" className="btn sm" disabled={busy} onClick={() => void decide(row.id, 'approve')}>Duyệt</button>
                        <button type="button" className="btn btn-secondary sm" disabled={busy} onClick={() => void decide(row.id, 'reject')}>Từ chối</button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {canWrite && customerId ? (
          <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <p className="hint">{editing ? 'Sửa dòng nhập tay' : 'Nhập dữ liệu tay'} · kỳ {period}</p>
            {!editing ? <label>Loại <input className="input" value={draftType} onChange={(event) => setDraftType(event.target.value)} /></label> : null}
            <label>Giá trị JSON <textarea className="input" value={draftValue} onChange={(event) => setDraftValue(event.target.value)} /></label>
            <label>Tên file <input className="input" value={draftFile} onChange={(event) => setDraftFile(event.target.value)} /></label>
            <label>Ghi chú <input className="input" value={draftNote} onChange={(event) => setDraftNote(event.target.value)} /></label>
            <button type="submit" className="btn sm" disabled={busy}>{busy ? 'Đang lưu…' : 'Lưu'}</button>
          </form>
        ) : null}
        <h4>Trạng thái nguồn</h4>
        {sources && sources.length === 0 ? <EmptyState>Chưa có dữ liệu. Lý do: chưa có trạng thái nguồn cho kỳ này.</EmptyState> : null}
        {sources && sources.length > 0 ? (
          <ul>
            {sources.map((row) => (
              <li key={row.source}>{row.source}: {row.status}{row.status === 'ok' ? '' : ` · ${row.reason || 'Chưa có dữ liệu'}`}</li>
            ))}
          </ul>
        ) : null}
        {canWrite && customerId ? (
          <form onSubmit={(event) => {
            event.preventDefault();
            setBusy(true);
            void saveSourceStatus(token, { customer_id: customerId, period, source: sourceName, status: sourceStatus, reason: sourceReason })
              .then(() => load())
              .catch((err: unknown) => setProblem(err instanceof Error ? err.message : 'Không lưu được trạng thái nguồn.'))
              .finally(() => setBusy(false));
          }}>
            <label>Nguồn <input className="input" value={sourceName} onChange={(event) => setSourceName(event.target.value)} /></label>
            <label>Trạng thái
              <select className="input" value={sourceStatus} onChange={(event) => setSourceStatus(event.target.value)}>
                {SOURCE_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
              </select>
            </label>
            <label>Lý do <input className="input" value={sourceReason} onChange={(event) => setSourceReason(event.target.value)} /></label>
            <button type="submit" className="btn btn-secondary sm" disabled={busy}>Lưu trạng thái nguồn</button>
          </form>
        ) : null}
      </div>
    </div>
  );
}
