'use client';

import { useEffect, useState } from 'react';
import { Button, Card, Input } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentContentEnabled } from '@/lib/meta-agent/flags';
import { listClients, type ClientRow } from '@/lib/meta-agent/content-planning';
import {
  autoLabel,
  canManageCa1Auto,
  canQuickTakedown,
  cancelAutoJob,
  listAutoJobs,
  listAutoLog,
  listTrustScores,
  loadCa1Caps,
  quickTakedown,
  reenableTrust,
  type AutoJobRow,
  type AutoLogRow,
  type TrustScoreRow,
} from '@/lib/meta-agent/content-ca1-auto';

const CHECKS = [
  'compliance_and_template',
  'no_price_claim',
  'no_real_person_or_photoreal',
  'no_sac_or_restricted',
  'trust_score',
  'dedup',
];

export function ContentCa1AutoPanels({
  caps,
  log,
  scores,
  jobs,
  enabled,
  role,
  onReenable,
  onTakedown,
  onCancel,
}: {
  caps: string[];
  log: AutoLogRow[];
  scores: TrustScoreRow[];
  jobs: AutoJobRow[];
  enabled: boolean;
  role: string;
  onReenable?: (id: string, reason: string) => void;
  onTakedown?: (jobId: string, reason: string) => void;
  onCancel?: (jobId: string, reason: string) => void;
}) {
  if (!enabled) return null;
  const manage = canManageCa1Auto(caps);
  const takedown = canQuickTakedown(caps);
  return (
    <div className="content-ca1-auto-grid" style={{ display: 'grid', gap: 16, width: '100%', maxWidth: 1440 }}>
      <Card>
        <h2>Log tự duyệt</h2>
        {log.map((row) => (
          <div key={row.id} style={{ borderTop: '1px solid #ddd', padding: '8px 0' }}>
            <p>{row.decision === 'approved' ? autoLabel(true) : 'không tự duyệt'} · Trust Score {row.trust_score ?? '—'}</p>
            <ul>
              {CHECKS.map((key) => (
                <li key={key}>{key}: {row.checks[key]?.pass ? 'đạt' : 'không đạt'}</li>
              ))}
            </ul>
            <p>Bài giống nhất {row.nearest_content_id ?? '—'} · độ giống {row.similarity ?? '—'}</p>
          </div>
        ))}
      </Card>
      <Card>
        <h2>Trust Score theo loại bài</h2>
        {scores.map((row) => (
          <div key={row.id} style={{ borderTop: '1px solid #ddd', padding: '8px 0' }}>
            <p>
              {row.template_id ?? row.pillar_id ?? 'loại bài'} · {row.shadow_posts} bài ·
              duyệt nguyên văn {row.agreement_rate ?? '—'} · từ chối {row.reject_rate ?? '—'}
            </p>
            <p>{row.enabled ? 'đang bật' : `đã tắt${row.disabled_reason ? ` · ${row.disabled_reason}` : ''}`}</p>
            {manage && !row.enabled ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  onReenable?.(row.id, String(data.get('reason') || ''));
                }}
              >
                <Input name="reason" placeholder="Lý do bật lại" />
                <Button type="submit">Bật lại</Button>
              </form>
            ) : null}
          </div>
        ))}
      </Card>
      <Card>
        <h2>Bài tự duyệt</h2>
        {jobs.filter((job) => job.auto_approved).map((job) => (
          <div key={job.id} style={{ borderTop: '1px solid #ddd', padding: '8px 0' }}>
            <p>{autoLabel(true)} · {job.state} · {job.caption ?? ''}</p>
            {job.state !== 'PUBLISHED' && manage ? (
              <Button type="button" onClick={() => onCancel?.(job.id, 'huỷ')}>Huỷ</Button>
            ) : null}
            {job.state === 'PUBLISHED' && takedown ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  const reason = String(data.get('reason') || '');
                  if (!reason || !window.confirm('Xác nhận gỡ nhanh bài đã đăng?')) return;
                  onTakedown?.(job.id, reason);
                }}
              >
                <Input name="reason" placeholder="Lý do gỡ nhanh" />
                <Button type="submit">Gỡ nhanh</Button>
                {role === 'editor' || role === 'account_manager' ? <small> Gửi yêu cầu khẩn cho Approver.</small> : null}
              </form>
            ) : null}
          </div>
        ))}
      </Card>
    </div>
  );
}

export function ContentCa1AutoScreen() {
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [clientId, setClientId] = useState('');
  const [caps, setCaps] = useState<string[]>([]);
  const [log, setLog] = useState<AutoLogRow[]>([]);
  const [scores, setScores] = useState<TrustScoreRow[]>([]);
  const [jobs, setJobs] = useState<AutoJobRow[]>([]);
  const [role, setRole] = useState('editor');
  const enabled = metaAgentContentEnabled();

  useEffect(() => {
    const token = getAccessToken();
    if (!token || !enabled) return;
    void listClients(token).then((body) => setClients(body.rows ?? []));
    void loadCa1Caps(token).then((body) => {
      setCaps(body.caps ?? []);
      const roles = body.roles ?? [];
      setRole(roles.includes('admin_tenant') ? 'admin_tenant' : roles.includes('approver') ? 'approver' : roles.includes('account_manager') ? 'account_manager' : 'editor');
    }).catch(() => setCaps([]));
  }, [enabled]);

  useEffect(() => {
    const token = getAccessToken();
    if (!token || !clientId) return;
    void listAutoLog(token, clientId).then((body) => setLog(body.rows ?? [])).catch(() => setLog([]));
    void listTrustScores(token, clientId).then((body) => setScores(body.rows ?? [])).catch(() => setScores([]));
    void listAutoJobs(token, clientId).then((body) => setJobs(body.rows ?? [])).catch(() => setJobs([]));
  }, [clientId]);

  if (!enabled) return <p>Tự duyệt CA1 đang tắt.</p>;
  return (
    <div style={{ display: 'grid', gap: 16, width: '100%', maxWidth: 1440 }}>
      <h1>Tự duyệt CA1</h1>
      <label>
        Khách
        <select value={clientId} onChange={(event) => setClientId(event.target.value)}>
          <option value="">Chọn khách</option>
          {clients.map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}
        </select>
      </label>
      <ContentCa1AutoPanels
        caps={caps}
        log={log}
        scores={scores}
        jobs={jobs}
        enabled={enabled}
        role={role}
        onReenable={(id, reason) => {
          const token = getAccessToken();
          if (token) void reenableTrust(token, id, reason);
        }}
        onTakedown={(jobId, reason) => {
          const token = getAccessToken();
          if (token) void quickTakedown(token, jobId, reason);
        }}
        onCancel={(jobId, reason) => {
          const token = getAccessToken();
          if (token) void cancelAutoJob(token, jobId, reason);
        }}
      />
    </div>
  );
}
