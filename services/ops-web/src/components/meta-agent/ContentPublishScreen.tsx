'use client';

import { useEffect, useState } from 'react';
import { Button, Card, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentContentEnabled } from '@/lib/meta-agent/flags';
import { listClients, type ClientRow } from '@/lib/meta-agent/content-planning';
import {
  canManagePublish,
  cancelPublishJob,
  channelLabel,
  confirmPublishDisclosure,
  enqueuePublishJob,
  listPublishJobs,
  loadPublishCaps,
  loadPublishJob,
  reschedulePublishJob,
  retryPublishJob,
  type PublishJob,
} from '@/lib/meta-agent/content-publish';
import { ConsoleApiError } from '@/lib/meta-agent/console';
import {
  activateKill,
  canDeactivateKill,
  canRequestPost,
  canResetBreaker,
  canTakedown,
  canViewKill,
  createPostRequest,
  deactivateKill,
  decidePostRequest,
  listBreakers,
  listKillSwitches,
  listPostRequests,
  loadKillReport,
  loadSafetyCaps,
  resetBreaker,
  type BreakerRow,
  type KillReport,
  type KillSwitchRow,
  type PostRequest,
} from '@/lib/meta-agent/content-safety';
import { FormField, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';

const FLAG = 'NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED';

export function PublishJobDetails({
  job,
  manage,
  e9Enabled = false,
  canRequest = false,
  onCancel,
  onReschedule,
  onRetry,
  onConfirm,
  onPropose,
}: {
  job: PublishJob;
  manage: boolean;
  e9Enabled?: boolean;
  canRequest?: boolean;
  onCancel?: () => void;
  onReschedule?: () => void;
  onRetry?: () => void;
  onConfirm?: () => void;
  onPropose?: (action: 'post_delete' | 'post_caption_edit' | 'ai_disclosure_remove') => void;
}) {
  const reelsLocked = job.state === 'META_SCHEDULED' && job.format === 'reel';
  const locked = job.state === 'PUBLISHED' || (job.state === 'META_SCHEDULED' && (!e9Enabled || reelsLocked));
  return (
    <article data-testid="content-publish-job">
      <strong>{channelLabel(job.channel)}</strong>
      {' · '}
      {job.format || 'post'}
      {' · '}
      {job.mode}
      {' · '}
      {job.state}
      {job.hold_reason ? ` · ${job.hold_reason}` : ''}
      <div>Giờ hẹn: {job.planned_at || 'chưa có'}</div>
      <div>Giờ đăng thật: {job.published_at || 'chưa đăng'}</div>
      <div>Độ lệch giờ: {job.delay_seconds == null ? 'chưa có' : `${job.delay_seconds} giây`}</div>
      <div>
        Khai báo AI:{' '}
        {job.ai_disclosure_required
          ? job.ai_disclosure_verified
            ? `đã xác minh (${job.ai_disclosure_method || 'n/a'})`
            : 'chưa xác minh'
          : 'không bắt buộc'}
      </div>
      <div>Target: {job.target_id}</div>
      <div>Số lần thử: {job.attempt_count}</div>
      {job.last_attempt ? (
        <div>
          Lần thử gần nhất: {job.last_attempt.step} · {job.last_attempt.outcome}
          {job.last_attempt.error_code ? ` · ${job.last_attempt.error_code}` : ''}
        </div>
      ) : null}
      {job.last_error_code ? <div>Lỗi gần nhất: {job.last_error_code}</div> : null}
      <ul>
        {(job.attempts ?? []).map((attempt) => (
          <li key={attempt.id}>
            {attempt.step} · {attempt.outcome}
            {attempt.error_code ? ` · ${attempt.error_code}` : ''}
          </li>
        ))}
      </ul>
      {manage ? (
        <>
          <Button type="button" onClick={onCancel} disabled={locked}>
            Huỷ
          </Button>
          <Button type="button" onClick={onReschedule} disabled={locked}>
            Hẹn lại
          </Button>
          {job.state === 'META_SCHEDULED' && !e9Enabled ? <p>Bài đã đẩy lên Meta. Huỷ hoặc hẹn lại thuộc đợt E9.</p> : null}
          {reelsLocked && e9Enabled ? <p>Reels đã hẹn trên Meta chưa huỷ được qua API. Cần người xử lý tay.</p> : null}
          {job.state === 'PUBLISHED' ? <p>Bài đã đăng. Gỡ hoặc sửa là yêu cầu R3.</p> : null}
          {canRequest && job.state === 'PUBLISHED' ? (
            <>
              <Button type="button" onClick={() => onPropose?.('post_delete')}>Đề xuất gỡ bài</Button>
              <Button type="button" onClick={() => onPropose?.('post_caption_edit')}>Đề xuất sửa caption</Button>
              <Button type="button" onClick={() => onPropose?.('ai_disclosure_remove')}>Đề xuất bỏ khai báo AI</Button>
            </>
          ) : null}
          {job.state === 'FAILED' || job.state === 'ON_HOLD' ? (
            <Button type="button" onClick={onRetry}>Thử lại</Button>
          ) : null}
          {job.hold_reason === 'ai_disclosure_unverified' ? (
            <Button type="button" onClick={onConfirm}>Xác nhận đã khai báo AI</Button>
          ) : null}
        </>
      ) : null}
    </article>
  );
}

export function ContentSafetyPanels({
  caps,
  kills,
  report,
  breakers,
  requests,
  killScope,
  killReason,
  confirmKill,
  confirmKillOff,
  onKillScope,
  onKillReason,
  onAskActivate,
  onActivate,
  onAskDeactivate,
  onDeactivate,
  onResetBreaker,
  onDecide,
}: {
  caps: string[];
  kills: KillSwitchRow[];
  report: KillReport | null;
  breakers: BreakerRow[];
  requests: PostRequest[];
  killScope: string;
  killReason: string;
  confirmKill: boolean;
  confirmKillOff: boolean;
  onKillScope?: (value: string) => void;
  onKillReason?: (value: string) => void;
  onAskActivate?: () => void;
  onActivate?: () => void;
  onAskDeactivate?: () => void;
  onDeactivate?: () => void;
  onResetBreaker?: (targetId: string) => void;
  onDecide?: (id: string, action: 'approve' | 'reject') => void;
}) {
  return (
    <>
      {canViewKill(caps) ? (
        <Card>
          <div data-testid="content-k6-panel">
            <strong>K6</strong>
            <p>Dừng đăng theo tenant, khách hoặc kênh. Bật và tắt cần lý do và xác nhận bước hai.</p>
            <FormField id="k6-scope" label="Phạm vi K6">
              <Select value={killScope} onChange={(event) => onKillScope?.(event.target.value)}>
                <option value="tenant">Cả tenant</option>
                <option value="client">Một khách</option>
                <option value="target">Một kênh</option>
              </Select>
            </FormField>
            <FormField id="k6-reason" label="Lý do">
              <Input value={killReason} onChange={(event) => onKillReason?.(event.target.value)} />
            </FormField>
            {!confirmKill ? (
              <Button type="button" onClick={() => onAskActivate?.()}>Bật K6</Button>
            ) : (
              <Button type="button" onClick={() => onActivate?.()}>Xác nhận bật K6</Button>
            )}
            {canDeactivateKill(caps) ? (
              !confirmKillOff ? (
                <Button type="button" onClick={() => onAskDeactivate?.()}>Tắt K6</Button>
              ) : (
                <Button type="button" onClick={() => onDeactivate?.()}>Xác nhận tắt K6</Button>
              )
            ) : null}
            <ul>
              {kills.map((row) => (
                <li key={`${row.level}-${row.scope_id || 'tenant'}`}>{row.level} · {row.scope_id || 'tenant'}</li>
              ))}
            </ul>
          </div>
        </Card>
      ) : null}
      {report ? (
        <Card>
          <div data-testid="content-k6-report">
            <strong>Danh sách sau K6</strong>
            <p>Đã dừng nội bộ: {report.groups.stopped_internal.length}</p>
            <p>Đã huỷ trên Meta: {report.groups.cancelled_on_meta.length}</p>
            <p>Huỷ lỗi: {report.groups.cancel_failed.length}</p>
            <p>Đã lỡ đăng: {report.groups.published_during_kill.length}</p>
            <ul>
              {report.limits.map((line) => <li key={line}>{line}</li>)}
            </ul>
          </div>
        </Card>
      ) : null}
      <Card>
        <div data-testid="content-cb12-panel">
          <strong>CB-12</strong>
          <ul>
            {breakers.map((row) => (
              <li key={row.id}>
                {row.target_id} · {row.state}
                {canResetBreaker(caps) && row.state === 'open' ? (
                  <Button type="button" onClick={() => onResetBreaker?.(row.target_id)}>Đóng CB-12</Button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      </Card>
      <Card>
        <div data-testid="content-r3-panel">
          <strong>Yêu cầu R3</strong>
          <ul>
            {requests.map((row) => (
              <li key={row.id}>
                {row.action} · {row.status} · {row.reason}
                {canTakedown(caps) && row.status === 'PENDING_APPROVAL' ? (
                  <>
                    <Button type="button" onClick={() => onDecide?.(row.id, 'approve')}>Duyệt</Button>
                    <Button type="button" onClick={() => onDecide?.(row.id, 'reject')}>Từ chối</Button>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      </Card>
    </>
  );
}

export function ContentPublishScreen() {
  const enabled = metaAgentContentEnabled();
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [clientId, setClientId] = useState('');
  const [channel, setChannel] = useState('');
  const [targetIdFilter, setTargetIdFilter] = useState('');
  const [plannedFrom, setPlannedFrom] = useState('');
  const [plannedTo, setPlannedTo] = useState('');
  const [jobs, setJobs] = useState<PublishJob[]>([]);
  const [selected, setSelected] = useState<PublishJob | null>(null);
  const [caps, setCaps] = useState<string[]>([]);
  const [itemId, setItemId] = useState('');
  const [targetId, setTargetId] = useState('');
  const [plannedAt, setPlannedAt] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [safetyOn, setSafetyOn] = useState(false);
  const [safetyCaps, setSafetyCaps] = useState<string[]>([]);
  const [kills, setKills] = useState<KillSwitchRow[]>([]);
  const [report, setReport] = useState<KillReport | null>(null);
  const [breakers, setBreakers] = useState<BreakerRow[]>([]);
  const [requests, setRequests] = useState<PostRequest[]>([]);
  const [killReason, setKillReason] = useState('');
  const [killScope, setKillScope] = useState('tenant');
  const [confirmKill, setConfirmKill] = useState(false);
  const [confirmKillOff, setConfirmKillOff] = useState(false);
  const manage = canManagePublish(caps);
  const loadedClients = useLoader(listClients, enabled, 'content-publish-clients');
  useEffect(() => {
    setClients(loadedClients.data?.rows ?? []);
  }, [loadedClients.data]);

  async function refresh() {
    const access = getAccessToken();
    if (!access) return;
    setError('');
    try {
      const me = await loadPublishCaps(access);
      setCaps(me.caps ?? []);
      const listed = await listPublishJobs(access, {
        client_id: clientId,
        target_id: targetIdFilter,
        from: plannedFrom,
        to: plannedTo,
      });
      const rows = (listed.jobs ?? []).filter((job) => !channel || job.channel === channel);
      setJobs(rows);
      try {
        const safety = await loadSafetyCaps(access);
        setSafetyOn(true);
        setSafetyCaps(safety.caps ?? []);
        const switches = await listKillSwitches(access);
        setKills(switches.switches ?? []);
        const nextReport = await loadKillReport(access);
        setReport(nextReport);
        const nextBreakers = await listBreakers(access);
        setBreakers(nextBreakers.breakers ?? []);
        const nextRequests = await listPostRequests(access);
        setRequests(nextRequests.requests ?? []);
      } catch {
        setSafetyOn(false);
        setKills([]);
        setReport(null);
        setBreakers([]);
        setRequests([]);
      }
    } catch (caught) {
      setError(caught instanceof ConsoleApiError ? caught.code : 'content_publish_failed');
    }
  }

  useEffect(() => {
    if (!enabled) return;
    void refresh();
  }, [clientId, channel, targetIdFilter, plannedFrom, plannedTo, enabled]);

  async function openJob(job: PublishJob) {
    const access = getAccessToken();
    if (!access) return;
    try {
      const detail = await loadPublishJob(access, job.id, job.client_id);
      setSelected(detail.job);
    } catch (caught) {
      setError(caught instanceof ConsoleApiError ? caught.code : 'content_publish_failed');
    }
  }

  async function onEnqueue() {
    const access = getAccessToken();
    if (!access || !clientId || !itemId || !targetId) return;
    try {
      await enqueuePublishJob(access, { client_id: clientId, content_item_id: itemId, target_id: targetId });
      setDone('Đã đưa vào hàng đợi');
      await refresh();
    } catch (caught) {
      setError(caught instanceof ConsoleApiError ? caught.code : 'content_publish_failed');
    }
  }

  return (
    <MetaAgentPageShell
      title="Lịch đăng"
      featureEnabled={enabled}
      featureFlagName={FLAG}
    >
      <div data-testid="content-publish-screen" className="content-publish-screen">
        <p>Chỉ Facebook Page và Instagram.</p>
        {error ? <p>{error}</p> : null}
        {done ? <p>{done}</p> : null}
        {safetyOn ? (
          <ContentSafetyPanels
            caps={safetyCaps}
            kills={kills}
            report={report}
            breakers={breakers}
            requests={requests}
            killScope={killScope}
            killReason={killReason}
            confirmKill={confirmKill}
            confirmKillOff={confirmKillOff}
            onKillScope={setKillScope}
            onKillReason={setKillReason}
            onAskActivate={() => setConfirmKill(true)}
            onActivate={() => {
              const access = getAccessToken();
              if (!access || !killReason.trim()) return;
              void activateKill(access, {
                scope: killScope,
                client_id: clientId || undefined,
                target_id: targetIdFilter || undefined,
                reason: killReason,
              }).then(() => {
                setConfirmKill(false);
                return refresh();
              });
            }}
            onAskDeactivate={() => setConfirmKillOff(true)}
            onDeactivate={() => {
              const access = getAccessToken();
              if (!access || !killReason.trim()) return;
              void deactivateKill(access, {
                scope: killScope,
                client_id: clientId || undefined,
                target_id: targetIdFilter || undefined,
                reason: killReason,
              }).then(() => {
                setConfirmKillOff(false);
                return refresh();
              });
            }}
            onResetBreaker={(id) => {
              const access = getAccessToken();
              if (access) void resetBreaker(access, id, 'admin_reset').then(() => refresh());
            }}
            onDecide={(id, action) => {
              const access = getAccessToken();
              if (access) void decidePostRequest(access, id, action).then(() => refresh());
            }}
          />
        ) : null}
        <Card>
          <FormField id="publish-client" label="Khách">
            <Select value={clientId} onChange={(event) => setClientId(event.target.value)}>
              <option value="">Tất cả khách trong phạm vi</option>
              {clients.map((client) => (
                <option key={client.id} value={client.id}>{client.name}</option>
              ))}
            </Select>
          </FormField>
          <FormField id="publish-channel" label="Kênh">
            <Select value={channel} onChange={(event) => setChannel(event.target.value)}>
              <option value="">Mọi kênh</option>
              <option value="fb_page">Facebook Page</option>
              <option value="ig">Instagram</option>
            </Select>
          </FormField>
          <FormField id="publish-target-filter" label="Target">
            <Input value={targetIdFilter} onChange={(event) => setTargetIdFilter(event.target.value)} />
          </FormField>
          <FormField id="publish-from" label="Từ ngày">
            <Input type="datetime-local" value={plannedFrom} onChange={(event) => setPlannedFrom(event.target.value)} />
          </FormField>
          <FormField id="publish-to" label="Đến ngày">
            <Input type="datetime-local" value={plannedTo} onChange={(event) => setPlannedTo(event.target.value)} />
          </FormField>
        </Card>
        {manage ? (
          <Card>
            <FormField id="publish-item" label="Bài">
              <Input value={itemId} onChange={(event) => setItemId(event.target.value)} />
            </FormField>
            <FormField id="publish-target" label="Kênh đăng">
              <Input value={targetId} onChange={(event) => setTargetId(event.target.value)} />
            </FormField>
            <Button type="button" onClick={() => void onEnqueue()}>Đưa vào hàng đợi</Button>
          </Card>
        ) : null}
        <ul>
          {jobs.map((job) => (
            <li key={job.id}>
              <button type="button" onClick={() => void openJob(job)}>
                {job.planned_at} · {channelLabel(job.channel)} · {job.target_id} · {job.mode} · {job.state}
                {job.hold_reason ? ` · ${job.hold_reason}` : ''}
                {job.published_at ? ` · đăng ${job.published_at}` : ''}
                {job.delay_seconds != null ? ` · lệch ${job.delay_seconds}s` : ''}
                {job.ai_disclosure_required
                  ? job.ai_disclosure_verified
                    ? ' · AI đã xác minh'
                    : ' · AI chưa xác minh'
                  : ''}
                {` · thử ${job.attempt_count}`}
                {job.last_attempt ? ` · ${job.last_attempt.step}/${job.last_attempt.outcome}` : ''}
              </button>
            </li>
          ))}
        </ul>
        {selected ? (
          <PublishJobDetails
            job={selected}
            manage={manage}
            e9Enabled={safetyOn}
            canRequest={canRequestPost(safetyCaps)}
            onPropose={(action) => {
              const access = getAccessToken();
              if (!access || !selected) return;
              const reason = killReason.trim() || 'R3';
              void createPostRequest(access, { job_id: selected.id, action, reason }).then(() => refresh());
            }}
            onCancel={() => {
              const access = getAccessToken();
              if (access) void cancelPublishJob(access, selected.id).then(() => refresh());
            }}
            onReschedule={() => {
              const access = getAccessToken();
              if (access && plannedAt) void reschedulePublishJob(access, selected.id, plannedAt).then(() => refresh());
            }}
            onRetry={() => {
              const access = getAccessToken();
              if (access) void retryPublishJob(access, selected.id).then(() => refresh());
            }}
            onConfirm={() => {
              const access = getAccessToken();
              if (access) void confirmPublishDisclosure(access, selected.id).then(() => refresh());
            }}
          />
        ) : null}
        {manage && selected && selected.state !== 'PUBLISHED' && (selected.state !== 'META_SCHEDULED' || (safetyOn && selected.format !== 'reel')) ? (
          <FormField id="publish-planned" label="Giờ hẹn mới">
            <Input value={plannedAt} onChange={(event) => setPlannedAt(event.target.value)} />
          </FormField>
        ) : null}
      </div>
    </MetaAgentPageShell>
  );
}
