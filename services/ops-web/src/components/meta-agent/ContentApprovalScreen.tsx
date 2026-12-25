'use client';

import { useEffect, useState } from 'react';
import { Button, Card, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentContentEnabled } from '@/lib/meta-agent/flags';
import { listClients, type ClientRow } from '@/lib/meta-agent/content-planning';
import { ContentApprovalDetail } from './ContentApprovalDetail';
import {
  approvalDetail,
  canDecideApproval,
  canExportApproval,
  decideApproval,
  exportApproval,
  listApprovals,
  listDelegations,
  listTemplates,
  downloadApprovalAsset,
  loadApprovalAsset,
  loadApprovalCaps,
  loadCalendar,
  loadCrisis,
  packageText,
  postApproval,
  rejectReasonReady,
  submitApproval,
  type ApprovalCycle,
  type ExportPackage,
} from '@/lib/meta-agent/content-approval';
import { ConsoleApiError } from '@/lib/meta-agent/console';
import { FormField, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';

const FLAG = 'NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED';
const DEFAULT_HOURS = JSON.stringify({
  mon: [['08:00', '12:00'], ['13:00', '17:00']],
  tue: [['08:00', '12:00'], ['13:00', '17:00']],
  wed: [['08:00', '12:00'], ['13:00', '17:00']],
  thu: [['08:00', '12:00'], ['13:00', '17:00']],
  fri: [['08:00', '12:00'], ['13:00', '17:00']],
});

function canRaise(caps: string[]) {
  return ['content_calendar:manage', 'content:approve_ca2_editor', 'content:approve_ca2_am', 'content:approve_ca3', 'content:crisis_mode']
    .some((cap) => caps.includes(cap));
}

function ApprovalBody() {
  const clients = useLoader(listClients, true, 'content-approval-clients');
  const [clientId, setClientId] = useState('');
  const [level, setLevel] = useState('');
  const [itemId, setItemId] = useState('');
  const [variantId, setVariantId] = useState('');
  const [rows, setRows] = useState<ApprovalCycle[]>([]);
  const [detail, setDetail] = useState<ApprovalCycle | null>(null);
  const [reason, setReason] = useState('');
  const [raiseLevel, setRaiseLevel] = useState('CA3');
  const [calendarNote, setCalendarNote] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [caption, setCaption] = useState('');
  const [caps, setCaps] = useState<string[]>([]);
  const [pack, setPack] = useState<ExportPackage | null>(null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [timezone, setTimezone] = useState('Asia/Ho_Chi_Minh');
  const [hoursJson, setHoursJson] = useState(DEFAULT_HOURS);
  const [year, setYear] = useState('2026');
  const [holidayDate, setHolidayDate] = useState('');
  const [holidayLabel, setHolidayLabel] = useState('');
  const [holidays, setHolidays] = useState<Array<{ date: string; label: string }>>([]);
  const [delegations, setDelegations] = useState<Array<{ id: string; client_id: string; status: string; valid_to: string }>>([]);
  const [templates, setTemplates] = useState<Array<{ id: string; client_id: string; caption: string | null }>>([]);
  const [crisis, setCrisis] = useState<{ active: boolean; exported: Array<{ approval_id: string; content_item_id: string; exported_at: string }> } | null>(null);
  const [delegationJson, setDelegationJson] = useState('');

  async function refresh() {
    const token = getAccessToken();
    if (!token) return;
    setError('');
    try {
      const reply = await listApprovals(token, { client_id: clientId || undefined, level: level || undefined });
      setRows(reply.rows ?? []);
      const mine = await loadApprovalCaps(token).catch(() => null);
      const nextCaps = mine?.caps ?? [];
      setCaps(nextCaps);
      const calendar = await loadCalendar(token).catch(() => null);
      if (calendar?.calendar) {
        if (calendar.calendar.timezone) setTimezone(calendar.calendar.timezone);
        if (calendar.calendar.weekly_hours) setHoursJson(JSON.stringify(calendar.calendar.weekly_hours));
        setHolidays(calendar.calendar.holidays ?? []);
        setCalendarNote(calendar.calendar.configured === false ? (calendar.calendar.message || 'Chưa cấu hình giờ làm việc') : '');
      }
      if (nextCaps.includes('content_delegation:manage')) {
        const listed = await listDelegations(token, clientId || undefined).catch(() => null);
        setDelegations(listed?.rows ?? []);
      }
      if (nextCaps.includes('content:approve_ca3')) {
        const listed = await listTemplates(token, clientId || undefined).catch(() => null);
        setTemplates(listed?.rows ?? []);
      }
      if (clientId && (nextCaps.includes('content:crisis_mode') || nextCaps.includes('content:approve_ca3'))) {
        const status = await loadCrisis(token, clientId).catch(() => null);
        setCrisis(status ? { active: status.crisis_active, exported: status.exported ?? [] } : null);
      }
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'load_failed');
    }
  }

  useEffect(() => {
    void refresh();
    // Load the queue once the screen mounts. Later reloads stay on the button and after actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function open(row: ApprovalCycle) {
    const token = getAccessToken();
    if (!token) return;
    try {
      const reply = await approvalDetail(token, row.id, row.client_id);
      setDetail(reply.cycle);
      const next: Record<string, string> = {};
      for (const asset of reply.cycle.snapshot?.assets ?? []) {
        next[asset.id] = await loadApprovalAsset(token, row.id, asset.id, row.client_id);
      }
      setPreviews(next);
      setError('');
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'detail_failed');
    }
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
      await open(detail);
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'decide_failed');
    }
  }

  async function exportPost() {
    const token = getAccessToken();
    if (!token || !detail) return;
    try {
      const reply = await exportApproval(token, detail.id, detail.client_id);
      setPack(reply.package ?? null);
      setCaption(packageText(reply.package ?? {}));
      setDone('Đã xuất gói kê khai');
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'export_failed');
    }
  }

  async function act(path: string, body: Record<string, unknown>, ok: string) {
    const token = getAccessToken();
    if (!token) return;
    try {
      await postApproval(token, path, body);
      setDone(ok);
      await refresh();
      if (detail) await open(detail);
    } catch (err) {
      setError(err instanceof ConsoleApiError ? err.code : 'action_failed');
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
          <ContentApprovalDetail detail={detail} caps={caps} pack={pack} previews={previews} />
          {detail.shadow ? (
            <p>{detail.shadow.would_auto ? 'sẽ tự duyệt' : 'không tự duyệt'}</p>
          ) : null}
          <FormField id="approval-reason" label="Lý do">
            <Input value={reason} onChange={(event) => setReason(event.target.value)} />
          </FormField>
          {canDecideApproval(caps) ? (
            <>
              <Button type="button" onClick={() => void decide('approved')}>Duyệt</Button>
              <Button type="button" onClick={() => void decide('rejected')}>Từ chối</Button>
            </>
          ) : null}
          {canExportApproval(caps) ? (
            <Button type="button" onClick={() => void exportPost()}>Xuất bài</Button>
          ) : null}
          {caps.includes('content_calendar:manage') ? (
            <Button type="button" onClick={() => void act('/expedite', { client_id: detail.client_id, content_item_id: detail.content_item_id, variant_id: detail.variant_id, reason }, 'Đã xin duyệt khẩn')}>Xin khẩn</Button>
          ) : null}
          {caps.includes('content:expedite_ca3') ? (
            <Button type="button" onClick={() => void act(`/${detail.id}/expedite-confirm`, { client_id: detail.client_id, reason }, 'Đã xác nhận khẩn')}>Xác nhận khẩn</Button>
          ) : null}
          {canRaise(caps) ? (
            <>
              <Select value={raiseLevel} onChange={(event) => setRaiseLevel(event.target.value)}>
                <option value="CA2">CA2</option>
                <option value="CA3">CA3</option>
              </Select>
              <Button type="button" onClick={() => void act('/raise-level', { client_id: detail.client_id, content_item_id: detail.content_item_id, level: raiseLevel, reason }, 'Đã nâng mức')}>Nâng mức</Button>
            </>
          ) : null}
          {caps.includes('content:crisis_mode') ? (
            <Button type="button" onClick={() => void act('/crisis/enable', { client_id: detail.client_id, reason }, 'Đã bật khủng hoảng')}>Bật khủng hoảng</Button>
          ) : null}
          {caps.includes('content:approve_ca3') ? (
            <Button type="button" onClick={() => void act('/crisis/reopen', { client_id: detail.client_id, reason }, 'Đã mở lại sau khủng hoảng')}>Mở lại sau khủng hoảng</Button>
          ) : null}
          {caption ? (
            <div>
              <p>{caption}</p>
              {(pack?.assets ?? []).map((asset) => (
                asset.download ? (
                  <Button
                    key={asset.id}
                    type="button"
                    onClick={() => {
                      const token = getAccessToken();
                      if (token && asset.download) void downloadApprovalAsset(token, asset.download);
                    }}
                  >
                    Tải asset {asset.id}
                  </Button>
                ) : null
              ))}
              <Button type="button" onClick={() => void navigator.clipboard?.writeText(caption)}>Sao chép gói</Button>
              <a download="bai-dang.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(caption)}`}>Tải .txt</a>
            </div>
          ) : null}
        </Card>
      ) : null}
      {caps.includes('content_calendar_hours:manage') ? (
        <Card>
          <FormField id="approval-tz" label="Múi giờ">
            <Input value={timezone} onChange={(event) => setTimezone(event.target.value)} />
          </FormField>
          <FormField id="approval-hours" label="Giờ làm việc">
            <Input value={hoursJson} onChange={(event) => setHoursJson(event.target.value)} />
          </FormField>
          <FormField id="approval-year" label="Năm xác nhận ngày lễ">
            <Input value={year} onChange={(event) => setYear(event.target.value)} />
          </FormField>
          <Button
            type="button"
            onClick={() => {
              try {
                void act('/calendar', {
                  timezone,
                  weekly_hours: JSON.parse(hoursJson) as Record<string, unknown>,
                  confirmed_years: [Number(year)],
                }, 'Đã lưu giờ làm việc');
              } catch {
                setError('weekly_hours_invalid');
              }
            }}
          >
            Lưu giờ làm việc
          </Button>
          <FormField id="approval-holiday" label="Ngày lễ">
            <Input value={holidayDate} onChange={(event) => setHolidayDate(event.target.value)} />
          </FormField>
          <FormField id="approval-holiday-label" label="Tên ngày lễ">
            <Input value={holidayLabel} onChange={(event) => setHolidayLabel(event.target.value)} />
          </FormField>
          <Button type="button" onClick={() => void act('/holidays', { date: holidayDate, label: holidayLabel }, 'Đã thêm ngày lễ')}>Thêm ngày lễ</Button>
          <Button type="button" onClick={() => void act('/holidays/delete', { date: holidayDate }, 'Đã xoá ngày lễ')}>Xoá ngày lễ</Button>
          <ul>
            {holidays.map((holiday) => (
              <li key={holiday.date}>{holiday.date} · {holiday.label}</li>
            ))}
          </ul>
        </Card>
      ) : null}
      {caps.includes('content_delegation:manage') ? (
        <Card>
          <FormField id="approval-delegation" label="Uỷ quyền">
            <Input value={delegationJson} onChange={(event) => setDelegationJson(event.target.value)} />
          </FormField>
          <Button
            type="button"
            onClick={() => {
              try {
                void act('/delegations', JSON.parse(delegationJson) as Record<string, unknown>, 'Đã lưu uỷ quyền');
              } catch {
                setError('delegation_invalid');
              }
            }}
          >
            Tạo uỷ quyền
          </Button>
          <ul>
            {delegations.map((row) => (
              <li key={row.id}>
                {row.status} · {row.valid_to}
                {row.status === 'active' ? (
                  <Button type="button" onClick={() => void act(`/delegations/${row.id}/revoke`, { reason }, 'Đã thu hồi uỷ quyền')}>Thu hồi</Button>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      {caps.includes('content:approve_ca3') ? (
        <Card>
          <ul>
            {templates.map((row) => (
              <li key={row.id}>
                {row.caption}
                <Button type="button" onClick={() => void act('/templates/approve', { client_id: row.client_id, template_id: row.id }, 'Đã duyệt template')}>Duyệt template</Button>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      {crisis ? (
        <Card>
          <p>{crisis.active ? 'Khủng hoảng đang bật' : 'Không có khủng hoảng'}</p>
          <ul>
            {crisis.exported.map((row) => (
              <li key={row.approval_id}>{row.content_item_id} · {row.exported_at}</li>
            ))}
          </ul>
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
