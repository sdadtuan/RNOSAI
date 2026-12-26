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
import { FormField, useLoader } from './console-parts';
import { MetaAgentPageShell } from './MetaAgentPageShell';

const FLAG = 'NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED';

export function PublishJobDetails({
  job,
  manage,
  onCancel,
  onReschedule,
  onRetry,
  onConfirm,
}: {
  job: PublishJob;
  manage: boolean;
  onCancel?: () => void;
  onReschedule?: () => void;
  onRetry?: () => void;
  onConfirm?: () => void;
}) {
  const locked = job.state === 'META_SCHEDULED' || job.state === 'PUBLISHED';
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
          {locked ? <p>Bài đã đẩy lên Meta. Huỷ hoặc hẹn lại thuộc đợt E9.</p> : null}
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
        {manage && selected && selected.state !== 'META_SCHEDULED' && selected.state !== 'PUBLISHED' ? (
          <FormField id="publish-planned" label="Giờ hẹn mới">
            <Input value={plannedAt} onChange={(event) => setPlannedAt(event.target.value)} />
          </FormField>
        ) : null}
      </div>
    </MetaAgentPageShell>
  );
}
