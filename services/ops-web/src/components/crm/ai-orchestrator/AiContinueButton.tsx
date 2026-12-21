'use client';

import { useCallback, useEffect, useState } from 'react';
import { aiOrchApi, type AiDealState } from '@/lib/crm/ai-orchestrator-api';
import type { StoredStaffUser } from '@/lib/auth';

const AM_CONTINUE_POSITIONS = new Set(['am', 'acm', 'am-lead', 'am_lead', 'amlead', 'account-manager', 'ceo', 'admin', 'super-admin', 'super_admin', 'superadmin']);

export function canHandToAi(user: StoredStaffUser | null | undefined): boolean {
  const code = String(user?.position_code ?? '').trim().toLowerCase().replace(/\s+/g, '');
  return AM_CONTINUE_POSITIONS.has(code);
}

/** "Giao AI làm tiếp" — for leads already handed to AM: resume/start the AI run from the submitted Sales brief. */
export function AiContinueButton({ token, leadId, user }: { token: string; leadId: number; user: StoredStaffUser | null | undefined }) {
  const [state, setState] = useState<AiDealState | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const allowed = canHandToAi(user);

  const load = useCallback(async () => {
    try {
      setState(await aiOrchApi.dealState(token, leadId));
    } catch {
      setState(null);
    }
  }, [token, leadId]);

  useEffect(() => {
    if (allowed && token) void load();
  }, [allowed, token, load]);

  if (!allowed || !state) return null;
  const run = state.run;
  const active = run && run.status !== 'completed' && run.status !== 'cancelled';
  const waitingAtBrief = Boolean(active && run!.status === 'waiting_human' && run!.current_step === 'brief');
  const canStart = !active && state.deal_mode !== 'manual';
  if (!state.sales_brief_present || !(waitingAtBrief || canStart)) return null;

  async function go() {
    setBusy(true);
    setErr('');
    setMsg('');
    try {
      const r = await aiOrchApi.fromSalesBrief(token, leadId, { via: 'am_continue' });
      if (r.ai === 'started' || r.ai === 'resumed') setMsg('Đã giao AI làm tiếp từ brief Sales. Theo dõi ở thẻ "AI Agent quản lý".');
      else setMsg(r.message || 'Không thay đổi (' + r.ai + ').');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="ai-continue-am" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '0.5rem 0' }}>
      <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void go()}>
        {busy ? 'Đang giao AI…' : '🤖 Giao AI làm tiếp'}
      </button>
      <span className="muted" style={{ fontSize: '0.8rem' }}>
        AI Agent quản lý dùng brief Sales đã nộp và chạy tiếp từ Giải pháp.
        {waitingAtBrief && run?.handoff_reason ? ' Hiện AI đang chờ: ' + run.handoff_reason.slice(0, 160) : ''}
      </span>
      {msg ? <span style={{ fontSize: '0.85rem', color: '#067647' }}>{msg}</span> : null}
      {err ? <span style={{ fontSize: '0.85rem', color: '#b42318' }}>{err}</span> : null}
    </div>
  );
}
