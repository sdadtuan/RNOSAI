import { ForbiddenException } from '@nestjs/common';
import { ImplTaskService } from './impl-task.service';

function buildService(opts: { actorStaffId: number; actorIsAi: boolean; leaderId: number; leaderIsAi: boolean; isCeo: boolean }) {
  const notified: Array<{ user_id: string; title: string; body: string }> = [];
  const client = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('is_ai_agent')) {
        const id = Number(params?.[0]);
        if (id === opts.actorStaffId) return { rows: [{ flag: opts.actorIsAi }] };
        if (id === opts.leaderId) return { rows: [{ flag: opts.leaderIsAi }] };
        return { rows: [{ flag: false }] };
      }
      if (sql.includes('FROM crm_impl_task_submissions WHERE id = $1')) {
        return { rows: [{ id: 10, task_id: 5, submitted_at: new Date().toISOString(), review_status: 'pending' }] };
      }
      if (sql.includes('marketing_leader_id FROM crm_impl_projects')) {
        return { rows: [{ lead_id: 42, marketing_leader_id: opts.leaderId }] };
      }
      if (sql.includes('FROM staff_users u') && sql.includes('crm_positions')) {
        return { rows: [{ id: 'ceo-user-1' }] };
      }
      if (sql.includes('MAX(version_no)')) return { rows: [{ next: 1 }] };
      if (sql.includes('COUNT(*)')) return { rows: [{ c: 0 }] };
      if (sql.includes('INSERT INTO crm_impl_task_submissions')) {
        return { rows: [{ id: 11, task_id: 5, version_no: 1, submitted_at: new Date().toISOString(), review_status: 'pending', evidence_links: [], attachments: [] }] };
      }
      if (sql.includes('SELECT id, name, COALESCE(is_ai_agent, FALSE) AS is_ai_agent FROM crm_staff')) {
        return { rows: [{ id: 55, name: 'Designer Người', is_ai_agent: false }] };
      }
      return { rows: [] };
    }),
  };
  const taskPg = {
    withTransaction: async <T>(fn: (c: unknown) => Promise<T>) => fn(client),
    loadTask: jest.fn(async () => ({
      id: 5,
      project_id: 7,
      title: 'Viết bài PR',
      status: 'CHO_NGHIEM_THU',
      assignee_staff_id: opts.actorStaffId,
      deadline: null,
      scheduled_due_at: null,
    })),
  };
  const staffAuth = {
    resolveCrmStaffUserId: async () => opts.actorStaffId,
    isSuperAdminUser: async () => false,
    me: async () => ({ position_code: opts.isCeo ? 'CEO' : 'MKL' }),
  };
  const notifications = {
    authUserIdForStaff: async (id: number) => 'staff-' + id,
    create: jest.fn(async (n: { user_id: string; title: string; body: string }) => { notified.push(n); }),
  };
  const svc = new ImplTaskService({} as never, taskPg as never, staffAuth as never, notifications as never);
  return { svc, taskPg, notified };
}

const dummyUser = { sub: 'u', email: 'x@ptt.vn', display_name: 'X', position_id: 1, token_type: 'access', iat: 0, exp: 0 } as never;

describe('ImplTaskService — CEO nghiệm thu task khi Leader là AI', () => {
  it('blocks an AI Leader from reviewing/approving any task', async () => {
    const { svc } = buildService({ actorStaffId: 129, actorIsAi: true, leaderId: 129, leaderIsAi: true, isCeo: false });
    await expect(svc.review(5, 10, 'accept', undefined, dummyUser)).rejects.toThrow(ForbiddenException);
  });

  it('blocks a non-CEO human when project Leader is AI', async () => {
    const { svc } = buildService({ actorStaffId: 50, actorIsAi: false, leaderId: 129, leaderIsAi: true, isCeo: false });
    await expect(svc.review(5, 10, 'accept', undefined, dummyUser)).rejects.toThrow(ForbiddenException);
  });

  it('allows CEO to review/approve when project Leader is AI', async () => {
    const { svc } = buildService({ actorStaffId: 1, actorIsAi: false, leaderId: 129, leaderIsAi: true, isCeo: true });
    const res = await svc.review(5, 10, 'accept', undefined, dummyUser);
    expect(res.decision).toBe('accept');
  });

  it('notifies CEO on submit when project Leader is AI', async () => {
    const { svc, taskPg, notified } = buildService({ actorStaffId: 201, actorIsAi: true, leaderId: 129, leaderIsAi: true, isCeo: false });
    taskPg.loadTask.mockResolvedValueOnce({
      id: 5,
      project_id: 7,
      title: 'Viết bài PR',
      status: 'DANG_THUC_HIEN',
      assignee_staff_id: 201,
      deadline: null,
      scheduled_due_at: null,
    });
    await svc.submit(5, { hours: 1, evidence_note: 'Đã hoàn thành bản nháp đầy đủ', evidence_links: ['https://example.com/deliverable'] }, dummyUser);
    expect(notified.some((n) => n.user_id === 'ceo-user-1' && n.title.includes('CEO nghiệm thu'))).toBe(true);
  });

  it('blocks an AI actor from reassigning a task', async () => {
    const { svc } = buildService({ actorStaffId: 129, actorIsAi: true, leaderId: 129, leaderIsAi: true, isCeo: false });
    await expect(svc.reassign(5, 55, 'Đổi sang người', dummyUser)).rejects.toThrow(ForbiddenException);
  });

  it('allows CEO to reassign a task to a human and clears AI blocker', async () => {
    const { svc, taskPg, notified } = buildService({ actorStaffId: 1, actorIsAi: false, leaderId: 129, leaderIsAi: true, isCeo: true });
    taskPg.loadTask.mockResolvedValueOnce({
      id: 5,
      project_id: 7,
      title: 'Thiết kế banner',
      status: 'DANG_THUC_HIEN',
      assignee_staff_id: 139,
      deadline: null,
      scheduled_due_at: null,
    });
    const res = await svc.reassign(5, 55, 'Giao designer người làm', dummyUser);
    expect(res.assignee_staff_id).toBe(55);
    expect(res.assignee_is_ai).toBe(false);
    expect(res.status).toBe('CHO_NHAN');
    expect(notified.some((n) => n.user_id === 'staff-55')).toBe(true);
  });
});
