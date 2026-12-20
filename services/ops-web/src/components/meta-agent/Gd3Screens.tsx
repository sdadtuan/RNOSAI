'use client';

import { useState } from 'react';
import { Button, Card, Input, Select } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { metaAgentGd3Enabled } from '@/lib/meta-agent/flags';
import {
  autonomyAction,
  confirmPromotion,
  CR_STATUS_FILTERS,
  crAction,
  crStatusView,
  evidenceReady,
  reasonReady,
  fetchBreakers,
  fetchDecryptLog,
  fetchFullAccess,
  fetchGd3Audit,
  fetchKillSwitches,
  fetchL2Gate,
  fetchL3Gate,
  fetchLedger,
  fetchPolicy,
  fetchTokens,
  gd3Can,
  gd3ErrorText,
  getChangeRequest,
  killAction,
  listChangeRequests,
  resetBreaker,
  type AutonomyVerb,
  type CrVerb,
  type KillLevel,
} from '@/lib/meta-agent/gd3';
import { MetaAgentPageShell } from './MetaAgentPageShell';
import { FailureNotice, FormField, useLoader } from './console-parts';
import {
  AuditView,
  BreakerView,
  CrDetailView,
  CrTable,
  FullAccessView,
  GateView,
  KillSwitchView,
  LedgerView,
  PolicyView,
  TokenView,
} from './Gd3Parts';

const FLAG = 'NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED';

async function withToken<T>(run: (token: string) => Promise<T>): Promise<T> {
  const token = getAccessToken();
  if (!token) throw new Error('no_token');
  return run(token);
}

/* ---------- Tab CR trong Hàng duyệt ---------- */

export function CrQueue() {
  const [status, setStatus] = useState('PENDING_APPROVAL');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const list = useLoader((token) => listChangeRequests(token, { status }), true, `cr-${status}`);
  const detail = useLoader((token) => getChangeRequest(token, selected), Boolean(selected), `crd-${selected}`);
  const roles = detail.data?.access?.roles ?? list.data?.access?.roles ?? [];

  async function act(verb: CrVerb, body: Record<string, unknown>) {
    setBusy(true);
    setError('');
    setDone('');
    try {
      const out = await withToken((token) => crAction(token, selected, verb, body));
      const next = String(out.rollback_status ?? out.status ?? '');
      setDone(
        out.rollback_waits_for_person
          ? 'Đã tạo CR hoàn tác. CR này đang chờ người duyệt (chốt chặn C6).'
          : `Đã ghi. Trạng thái: ${crStatusView(next).label}.`,
      );
      await detail.reload();
      await list.reload();
    } catch (err) {
      setError(gd3ErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Card data-testid="gd3-cr-queue">
        <h3>CR ads R3/R4</h3>
        <p className="maa-sm muted">
          Duyệt ở đây chỉ chuyển trạng thái CR. Việc ghi lên Meta do executor làm sau thời gian trễ, qua cổng hạn mức ghi.
        </p>
        <FormField id="gd3-cr-status" label="Trạng thái">
          <Select id="gd3-cr-status" value={status} onChange={(event) => setStatus(event.target.value)}>
            {CR_STATUS_FILTERS.map((value) => (
              <option key={value} value={value}>
                {crStatusView(value).label}
              </option>
            ))}
          </Select>
        </FormField>
        {list.failure ? <FailureNotice failure={list.failure} onRetry={() => void list.reload()} subject="hàng duyệt CR" /> : null}
        {list.loading ? <p>Đang tải…</p> : null}
        {list.data ? <CrTable rows={list.data.rows} selected={selected} onSelect={setSelected} /> : null}
      </Card>
      {done ? (
        <div className="maa-callout maa-callout--ok" role="status" data-testid="gd3-done">
          <span>{done}</span>
        </div>
      ) : null}
      {selected && detail.failure ? (
        <FailureNotice failure={detail.failure} onRetry={() => void detail.reload()} subject="chi tiết CR" />
      ) : null}
      {detail.data ? (
        <CrDetailView cr={detail.data.change_request} roles={roles} now={new Date()} busy={busy} error={error} onAction={(v, b) => void act(v, b)} />
      ) : null}
    </>
  );
}

/* ---------- Policy & tự chủ ---------- */

function AutonomyBody() {
  const [clientId, setClientId] = useState('');
  const [account, setAccount] = useState('');
  const [actionType, setActionType] = useState('budget_change');
  const [playbook, setPlaybook] = useState('PB-01');
  const [query, setQuery] = useState<{ clientId: string; account: string; actionType: string; playbook: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [reason, setReason] = useState('');
  const [pendingId, setPendingId] = useState('');
  const [factName, setFactName] = useState('kill_switch_rollback_test');
  const [factPassed, setFactPassed] = useState('true');
  const [evidence, setEvidence] = useState('');
  const ready = Boolean(query);
  const key = query ? `${query.clientId}|${query.account}|${query.actionType}|${query.playbook}` : '';

  const policy = useLoader((token) => fetchPolicy(token, query ? { client_id: query.clientId, ad_account_id: query.account } : {}), ready, `p-${key}`);
  const l2 = useLoader((token) => fetchL2Gate(token, query!.account, query!.clientId, query!.actionType), ready, `l2-${key}`);
  const l3 = useLoader((token) => fetchL3Gate(token, query!.account, query!.clientId, query!.playbook), ready, `l3-${key}`);
  const ledger = useLoader((token) => fetchLedger(token, query!.account, query!.clientId), ready, `lg-${key}`);
  const roles = ledger.data?.access?.roles ?? l2.data?.access?.roles ?? [];

  async function run(label: string, call: (token: string) => Promise<unknown>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await withToken(call);
      setMessage(label);
      await ledger.reload();
      await l2.reload();
      await l3.reload();
    } catch (err) {
      setError(gd3ErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  const act = (verb: AutonomyVerb, body: Record<string, unknown>, label: string) =>
    run(label, (token) => autonomyAction(token, query!.account, verb, { client_id: query!.clientId, ...body }));

  function submitFact() {
    if (!evidenceReady(evidence)) {
      setError('Cần bằng chứng (ví dụ: mã CR kiểm thử, đường dẫn biên bản). Chưa ghi gì.');
      return;
    }
    void act('facts', { name: factName, passed: factPassed === 'true', detail: { note: evidence.trim() } }, 'Đã ghi sự kiện kèm bằng chứng.');
  }

  return (
    <>
      <Card>
        <h3>Chọn khách và ad account</h3>
        <div className="maa-row">
          <FormField id="gd3-client" label="Mã khách (UUID)">
            <Input id="gd3-client" value={clientId} onChange={(event) => setClientId(event.target.value)} />
          </FormField>
          <FormField id="gd3-account" label="Ad account">
            <Input id="gd3-account" value={account} onChange={(event) => setAccount(event.target.value)} />
          </FormField>
          <FormField id="gd3-action-type" label="Loại hành động (L2)">
            <Input id="gd3-action-type" value={actionType} onChange={(event) => setActionType(event.target.value)} />
          </FormField>
          <FormField id="gd3-playbook" label="Playbook (L3)">
            <Input id="gd3-playbook" value={playbook} onChange={(event) => setPlaybook(event.target.value)} />
          </FormField>
        </div>
        <Button
          variant="primary"
          size="sm"
          disabled={!clientId.trim() || !account.trim()}
          onClick={() => setQuery({ clientId: clientId.trim(), account: account.trim(), actionType: actionType.trim(), playbook: playbook.trim() })}
        >
          Xem
        </Button>
      </Card>
      {!ready ? <p className="maa-sm muted">Nhập mã khách và ad account rồi bấm Xem.</p> : null}
      {message ? (
        <div className="maa-callout maa-callout--ok" role="status">
          <span>{message}</span>
        </div>
      ) : null}
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {policy.failure ? <FailureNotice failure={policy.failure} onRetry={() => void policy.reload()} subject="policy" /> : null}
      {policy.data ? <PolicyView data={policy.data} /> : null}
      {l2.failure ? <FailureNotice failure={l2.failure} onRetry={() => void l2.reload()} subject="điều kiện L2" /> : null}
      {l2.data ? <GateView title="Điều kiện lên L2" data={l2.data} /> : null}
      {l3.failure ? <FailureNotice failure={l3.failure} onRetry={() => void l3.reload()} subject="điều kiện L3" /> : null}
      {l3.data ? <GateView title={`Điều kiện lên L3 (${query?.playbook})`} data={l3.data} /> : null}
      {ledger.failure ? <FailureNotice failure={ledger.failure} onRetry={() => void ledger.reload()} subject="sổ tự chủ" /> : null}
      {ledger.data ? <LedgerView records={ledger.data.records} /> : null}
      {ready && ledger.data ? (
        <Card data-testid="gd3-autonomy-actions">
          <h3>Thao tác</h3>
          <p className="maa-sm muted">
            L1 → L2 cần hai người: một người yêu cầu, người khác xác nhận. PB-01 ở L3 vẫn chờ người duyệt từng lần.
          </p>
          <div className="maa-row">
            {gd3Can(roles, 'promotion_request') ? (
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void act('promotions', { action_type: query!.actionType }, 'Đã gửi yêu cầu nâng L2. Cần người thứ hai xác nhận.')}>
                Yêu cầu nâng L2
              </Button>
            ) : null}
            {gd3Can(roles, 'promote_l3') ? (
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void act('l3', { playbook_code: query!.playbook }, 'Đã nâng playbook lên L3.')}>
                Nâng {query!.playbook} lên L3
              </Button>
            ) : null}
          </div>
          {gd3Can(roles, 'promotion_confirm') ? (
            <div className="maa-row">
              <FormField id="gd3-pending" label="Mã yêu cầu chờ xác nhận">
                <Input id="gd3-pending" value={pendingId} onChange={(event) => setPendingId(event.target.value)} />
              </FormField>
              <Button
                variant="primary"
                size="sm"
                disabled={busy || !pendingId.trim()}
                onClick={() => void run('Đã xác nhận nâng L2.', (token) => confirmPromotion(token, query!.account, pendingId.trim(), query!.clientId))}
              >
                Xác nhận (người thứ hai)
              </Button>
            </div>
          ) : null}
          <FormField id="gd3-auto-reason" label="Lý do (cho hạ mức / gỡ đóng băng)">
            <Input id="gd3-auto-reason" value={reason} onChange={(event) => setReason(event.target.value)} />
          </FormField>
          <div className="maa-row">
            {gd3Can(roles, 'demote') ? (
              <Button variant="danger" size="sm" disabled={busy || !reasonReady(reason)} onClick={() => void act('demote', { reason: reason.trim(), level: 'L1' }, 'Đã hạ về L1.')}>
                Hạ về L1
              </Button>
            ) : null}
            {gd3Can(roles, 'lift_freeze') ? (
              <Button variant="secondary" size="sm" disabled={busy || !reasonReady(reason)} onClick={() => void act('lift-freeze', { reason: reason.trim() }, 'Đã gỡ đóng băng.')}>
                Gỡ đóng băng
              </Button>
            ) : null}
          </div>
          {gd3Can(roles, 'fact') ? (
            <div data-testid="gd3-fact">
              <h4>Ghi sự kiện kiểm thử (admin)</h4>
              <FormField id="gd3-fact-name" label="Sự kiện">
                <Select id="gd3-fact-name" value={factName} onChange={(event) => setFactName(event.target.value)}>
                  <option value="kill_switch_rollback_test">Kiểm thử kill switch + hoàn tác</option>
                  <option value="test_account_trial">Chạy thử trên tài khoản test</option>
                </Select>
              </FormField>
              <FormField id="gd3-fact-passed" label="Kết quả">
                <Select id="gd3-fact-passed" value={factPassed} onChange={(event) => setFactPassed(event.target.value)}>
                  <option value="true">Đạt</option>
                  <option value="false">Không đạt</option>
                </Select>
              </FormField>
              <FormField id="gd3-fact-evidence" label="Bằng chứng (bắt buộc)" hint="Không có bằng chứng thì máy chủ trả lỗi và không ghi gì.">
                <Input id="gd3-fact-evidence" value={evidence} onChange={(event) => setEvidence(event.target.value)} />
              </FormField>
              <Button variant="primary" size="sm" disabled={busy} onClick={submitFact}>
                Ghi sự kiện
              </Button>
            </div>
          ) : null}
        </Card>
      ) : null}
    </>
  );
}

export function AutonomyScreen() {
  return (
    <MetaAgentPageShell title="Policy & tự chủ" subtitle="Xem policy, điều kiện L2/L3 và sổ nâng/hạ mức" featureEnabled={metaAgentGd3Enabled()} featureFlagName={FLAG}>
      <AutonomyBody />
    </MetaAgentPageShell>
  );
}

/* ---------- An toàn: kill switch, cầu dao, token, audit ---------- */

function SafetyBody() {
  const kills = useLoader(fetchKillSwitches, true, 'kills');
  const breakers = useLoader(fetchBreakers, true, 'breakers');
  const roles = kills.data?.access?.roles ?? breakers.data?.access?.roles ?? [];
  const privileged = gd3Can(roles, 'tokens');
  const tokens = useLoader(fetchTokens, privileged, `tokens-${privileged}`);
  const full = useLoader(fetchFullAccess, privileged, `full-${privileged}`);
  const audit = useLoader((token) => fetchGd3Audit(token), privileged, `audit-${privileged}`);
  const decrypt = useLoader((token) => fetchDecryptLog(token), privileged, `decrypt-${privileged}`);
  const [busy, setBusy] = useState(false);
  const [killError, setKillError] = useState('');
  const [breakerError, setBreakerError] = useState('');
  const [done, setDone] = useState('');

  async function onKill(mode: 'activate' | 'deactivate', body: { level: KillLevel; reason: string; scope_id?: string }) {
    setBusy(true);
    setKillError('');
    setDone('');
    try {
      await withToken((token) => killAction(token, mode, body));
      setDone(mode === 'activate' ? `Đã bật ${body.level}. Tài khoản trong phạm vi tạm về L0 (không ghi hạ mức).` : `Đã tắt ${body.level}.`);
      await kills.reload();
    } catch (err) {
      setKillError(gd3ErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function onReset(body: { code: string; reason: string; scope?: string; scope_id?: string }) {
    setBusy(true);
    setBreakerError('');
    setDone('');
    try {
      await withToken((token) => resetBreaker(token, body));
      setDone(`Đã đặt lại ${body.code}.`);
      await breakers.reload();
    } catch (err) {
      setBreakerError(gd3ErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {done ? (
        <div className="maa-callout maa-callout--ok" role="status">
          <span>{done}</span>
        </div>
      ) : null}
      {kills.failure ? <FailureNotice failure={kills.failure} onRetry={() => void kills.reload()} subject="kill switch" /> : null}
      {kills.data ? <KillSwitchView data={kills.data} roles={roles} busy={busy} error={killError} onAction={(m, b) => void onKill(m, b)} /> : null}
      {breakers.failure ? <FailureNotice failure={breakers.failure} onRetry={() => void breakers.reload()} subject="cầu dao" /> : null}
      {breakers.data ? (
        <BreakerView data={breakers.data} canReset={gd3Can(roles, 'breaker_reset')} busy={busy} error={breakerError} onReset={(b) => void onReset(b)} />
      ) : null}
      {!privileged && (kills.data || breakers.data) ? (
        <p className="maa-sm muted" data-testid="gd3-privileged-hidden">
          Token, tiến độ 500 lượt gọi và nhật ký audit chỉ hiện cho admin tenant và người duyệt.
        </p>
      ) : null}
      {tokens.failure ? <FailureNotice failure={tokens.failure} onRetry={() => void tokens.reload()} subject="token" /> : null}
      {tokens.data ? <TokenView rows={tokens.data.accounts} /> : null}
      {full.failure ? <FailureNotice failure={full.failure} onRetry={() => void full.reload()} subject="tiến độ 500 lượt gọi" /> : null}
      {full.data ? <FullAccessView data={full.data} /> : null}
      {audit.failure ? <FailureNotice failure={audit.failure} onRetry={() => void audit.reload()} subject="nhật ký audit GĐ3" /> : null}
      {audit.data ? <AuditView title="Nhật ký audit GĐ3" rows={audit.data.rows} testId="gd3-audit" /> : null}
      {decrypt.failure ? <FailureNotice failure={decrypt.failure} onRetry={() => void decrypt.reload()} subject="nhật ký giải mã token" /> : null}
      {decrypt.data ? <AuditView title="Nhật ký giải mã token" rows={decrypt.data.rows} testId="gd3-decrypt" /> : null}
    </>
  );
}

export function SafetyScreen() {
  return (
    <MetaAgentPageShell title="An toàn GĐ3" subtitle="Kill switch, cầu dao, token ghi và nhật ký" featureEnabled={metaAgentGd3Enabled()} featureFlagName={FLAG}>
      <SafetyBody />
    </MetaAgentPageShell>
  );
}
