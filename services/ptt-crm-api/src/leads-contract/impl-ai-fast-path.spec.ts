import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ImplTaskService } from './impl-task.service';
import { ImplPlanService } from './impl-plan.service';
import { projectLedByActiveAiStaff } from './impl-ai-leader.pg.util';

type Opts = { aiLed: boolean; mpBlocking?: boolean; effStatus: string | null };

function fakeClient(o: Opts, log: string[]) {
  return {
    query: jest.fn(async (sql: string) => {
      log.push(sql.replace(/\s+/g, ' ').trim().slice(0, 90));
      if (sql.includes('JOIN crm_staff s ON s.id = p.marketing_leader_id')) return { rows: o.aiLed ? [{ '?column?': 1 }] : [] };
      if (sql.includes("plan_kind = 'official'")) {
        return { rows: [{ id: 90, mp_gate_required: true, mp_workflow_status: o.mpBlocking === false ? 'approved' : 'draft', mp_sections_json: {} }] };
      }
      if (sql.includes('FOR UPDATE')) return { rows: [{ id: 7, tasks_activated_at: null, status: 'DA_NHAN_LEADER' }] };
      if (sql.includes('effective_version_id')) return { rows: [{ plan_id: 3, effective_version_id: o.effStatus ? 5 : null }] };
      if (sql.includes('FROM crm_impl_plan_versions WHERE id')) return { rows: [{ id: 5, status: o.effStatus, reviewed_at: null }] };
      return { rows: [] };
    }),
  };
}

const dummyUser = { sub: 'u', email: 'ai.leader@ai-agent.local', display_name: 'AI', position_id: 1, token_type: 'access', iat: 0, exp: 0 } as never;

function buildTaskService(o: Opts) {
  const log: string[] = [];
  const client = fakeClient(o, log);
  const planPg = {
    projectByLeadId: async () => ({ id: 7, lead_id: 42, marketing_leader_id: o.aiLed ? 129 : 108, status: 'DA_NHAN_LEADER' }),
    withClient: async <T>(fn: (c: unknown) => Promise<T>) => fn(client),
    loadRows: jest.fn(async () => { throw new Error('STOP_AFTER_PLAN_CHECK'); }),
  };
  const taskPg = { withTransaction: async <T>(fn: (c: unknown) => Promise<T>) => fn(client) };
  const staffAuth = { resolveCrmStaffUserId: async () => (o.aiLed ? 129 : 108), isSuperAdminUser: async () => false, me: async () => ({ position_code: 'MKL' }) };
  const svc = new ImplTaskService(planPg as never, taskPg as never, staffAuth as never, { create: jest.fn() } as never);
  return { svc, planPg, log };
}

describe('AI fast path gates (Triển khai activate / plan)', () => {
  it('projectLedByActiveAiStaff is true only when the query finds an active AI leader', async () => {
    expect(await projectLedByActiveAiStaff(fakeClient({ aiLed: true, effStatus: null }, []) as never, 42)).toBe(true);
    expect(await projectLedByActiveAiStaff(fakeClient({ aiLed: false, effStatus: null }, []) as never, 42)).toBe(false);
  });

  it('human-led project: official MP gate still blocks activation', async () => {
    const { svc } = buildTaskService({ aiLed: false, effStatus: 'approved' });
    await expect(svc.activate(42, dummyUser)).rejects.toThrow(ForbiddenException);
  });

  it('human-led project: a draft effective plan cannot be activated', async () => {
    const { svc } = buildTaskService({ aiLed: false, mpBlocking: false, effStatus: 'draft' });
    await expect(svc.activate(42, dummyUser)).rejects.toThrow('Kế hoạch chưa được duyệt.');
  });

  it('human-led project: no effective plan → still requires CEO-approved plan', async () => {
    const { svc } = buildTaskService({ aiLed: false, mpBlocking: false, effStatus: null });
    await expect(svc.activate(42, dummyUser)).rejects.toThrow('Chưa có kế hoạch CEO duyệt.');
  });

  it('AI-led project: MP gate bypassed and AI-prepared draft plan passes the plan check', async () => {
    const { svc, planPg } = buildTaskService({ aiLed: true, effStatus: 'draft' });
    await expect(svc.activate(42, dummyUser)).rejects.toThrow('STOP_AFTER_PLAN_CHECK');
    expect(planPg.loadRows).toHaveBeenCalled();
  });

  it('AI-led project: approved plan still activates normally', async () => {
    const { svc } = buildTaskService({ aiLed: true, effStatus: 'approved' });
    await expect(svc.activate(42, dummyUser)).rejects.toThrow('STOP_AFTER_PLAN_CHECK');
  });

  it('markAiPreparedDraftReady refuses projects whose leader is not AI', async () => {
    const log: string[] = [];
    const client = fakeClient({ aiLed: false, effStatus: null }, log);
    const planPg = {
      projectByLeadId: async () => ({ id: 7, lead_id: 42, marketing_leader_id: 108 }),
      withClient: async <T>(fn: (c: unknown) => Promise<T>) => fn(client),
    };
    const svc = new ImplPlanService(planPg as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await expect(svc.markAiPreparedDraftReady(42, 5, dummyUser)).rejects.toThrow(ForbiddenException);
  });

  it('createDraft on a human-led project still enforces the official MP gate', async () => {
    const client = fakeClient({ aiLed: false, effStatus: null }, []);
    const planPg = { withClient: async <T>(fn: (c: unknown) => Promise<T>) => fn(client), projectByLeadId: async () => null };
    const svc = new ImplPlanService(planPg as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await expect(svc.createDraft(42, dummyUser)).rejects.toThrow(ForbiddenException);
  });

  it('createDraft on an AI-led project passes the MP gate (stops at missing project)', async () => {
    const client = fakeClient({ aiLed: true, effStatus: null }, []);
    const planPg = { withClient: async <T>(fn: (c: unknown) => Promise<T>) => fn(client), projectByLeadId: async () => null };
    const svc = new ImplPlanService(planPg as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    await expect(svc.createDraft(42, dummyUser)).rejects.not.toThrow(ForbiddenException);
  });
});
void BadRequestException;
