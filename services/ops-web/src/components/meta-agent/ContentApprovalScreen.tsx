'use client';

import { useState } from 'react';
import { Button, Card, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentContentEnabled } from '@/lib/meta-agent/flags';
import { listClients, type ClientRow } from '@/lib/meta-agent/content-planning';
import {
  approvalDetail,
  decideApproval,
  exportApproval,
  listApprovals,
  loadCalendar,
  rejectReasonReady,
  submitApproval,
  type ApprovalCycle,
} from '@/lib/meta-agent/content-approval';
import { ConsoleApiError } from '@/lib/meta-agent/console';
import { FormField, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';

const FLAG = 'NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED';

function ApprovalBody() {
  const clients = useLoader(listClients, true, 'content-approval-clients');
  const [clientId, setClientId] = useState('');
  const [level, setLevel] = useState('');
  const [itemId, setItemId] = useState('');
  const [variantId, setVariantId] = useState('');
  const [rows, setRows] = useState<ApprovalCycle[]>([]);
  const [detail, setDetail] = useState<ApprovalCycle | null>(null);
  const [reason, setReason] = useState('');
  const [calendarNote, setCalendarNote] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [caption, setCaption] = useState('');

  async function refresh() {
    const token = getAccessToken();
    if (!token) return;
    setError('');
    try {
      const reply = await listApprovals(token, { client_id: clientId || undefined, level: level || undefined });
      setRows(reply.rows ?? []);
      const calendar = await loadCalendar(token).catch(() => null);
      if (calendar && calendar.calendar && calendar.calendar.configured === false) {
        setCalendarNote(calendar.calendar.message || 'Chưa cấu hình giờ làm việc');
      } else {
        setCalendarNote('');
      }
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'load_failed');
    }
  }

  async function open(row: ApprovalCycle) {
    const token = getAccessToken();
    if (!token) return;
    const reply = await approvalDetail(token, row.id, row.client_id);
    setDetail(reply.cycle);
  }

  async function submit() {
    const token = getAccessToken();
    if (!token || !clientId || !itemId) return;
    setError('');
    try {
      await submitApproval(token, {
        client_id: clientId,
        content_item_id: itemId,
        variant_id: variantId || undefined,
      });
      setDone('Đã gửi duyệt');
      await refresh();
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'submit_failed');
    }
  }

  async function decide(decision: 'approved' | 'rejected') {
    const token = getAccessToken();
    if (!token || !detail) return;
    if (decision === 'rejected' && !rejectReasonReady(reason)) {
      setError('reason_required');
      return;
    }
    try {
      await decideApproval(token, detail.id, {
        client_id: detail.client_id,
        decision,
        cycle_id: detail.id,
        fingerprint: detail.fingerprint,
        variant_id: detail.variant_id,
        reason: decision === 'rejected' ? reason : undefined,
      });
      setDone(decision === 'approved' ? 'Đã duyệt' : 'Đã từ chối');
      await refresh();
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'decide_failed');
    }
  }

  async function exportPost() {
    const token = getAccessToken();
    if (!token || !detail) return;
    try {
      const reply = await exportApproval(token, detail.id, detail.client_id);
      setCaption(reply.package?.caption ?? '');
      setDone('Đã xuất gói kê khai');
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'export_failed');
    }
  }

  const clientRows: ClientRow[] = clients.data?.rows ?? [];

  return (
    <div className="maa-stack" data-testid="content-approval-screen">
      {calendarNote ? <p role="status">{calendarNote}. Admin tenant cần cấu hình.</p> : null}
      <Card>
        <FormField id="approval-client" label="Khách">
          <Select value={clientId} onChange={(event) => setClientId(event.target.value)}>
            <option value="">Tất cả khách trong phạm vi</option>
            {clientRows.map((row) => (
              <option key={row.id} value={row.id}>{row.name}</option>
            ))}
          </Select>
        </FormField>
        <FormField id="approval-level" label="Mức">
          <Select value={level} onChange={(event) => setLevel(event.target.value)}>
            <option value="">Mọi mức</option>
            <option value="CA1">CA1</option>
            <option value="CA2">CA2</option>
            <option value="CA3">CA3</option>
          </Select>
        </FormField>
        <Button type="button" onClick={() => void refresh()}>Tải hàng đợi</Button>
      </Card>
      <Card>
        <FormField id="approval-item" label="Mã bài">
          <Input value={itemId} onChange={(event) => setItemId(event.target.value)} />
        </FormField>
        <FormField id="approval-variant" label="Mã biến thể">
          <Input value={variantId} onChange={(event) => setVariantId(event.target.value)} />
        </FormField>
        <Button type="button" onClick={() => void submit()}>Gửi duyệt</Button>
      </Card>
      <ul>
        {rows.map((row) => (
          <li key={row.id}>
            <button type="button" onClick={() => void open(row)}>
              {row.level} · {row.state}
              {row.total_due_at ? ` · hạn ${row.total_due_at}` : ''}
              {row.sla_used_pct != null ? ` · ${row.sla_used_pct}% SLA` : ''}
              {row.expedited ? ' · Duyệt khẩn' : ''}
            </button>
          </li>
        ))}
      </ul>
      {detail ? (
        <Card>
          <p>{detail.level} · {detail.state}</p>
          <p>{(detail.level_reasons ?? []).join(', ')}</p>
          {detail.shadow ? (
            <p>{detail.shadow.would_auto ? 'sẽ tự duyệt' : 'không tự duyệt'}</p>
          ) : null}
          <FormField id="approval-reason" label="Lý do từ chối">
            <Input value={reason} onChange={(event) => setReason(event.target.value)} />
          </FormField>
          <Button type="button" onClick={() => void decide('approved')}>Duyệt</Button>
          <Button type="button" onClick={() => void decide('rejected')}>Từ chối</Button>
          <Button type="button" onClick={() => void exportPost()}>Xuất bài</Button>
          {caption ? (
            <div>
              <p>{caption}</p>
              <Button type="button" onClick={() => void navigator.clipboard?.writeText(caption)}>Sao chép caption</Button>
              <a download="bai-dang.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(caption)}`}>Tải .txt</a>
            </div>
          ) : null}
        </Card>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      {done ? <p role="status">{done}</p> : null}
    </div>
  );
}

export function ContentApprovalScreen() {
  return (
    <MetaAgentPageShell title="Duyệt nội dung" featureEnabled={metaAgentContentEnabled()} featureFlagName={FLAG}>
      <ApprovalBody />
    </MetaAgentPageShell>
  );
}
