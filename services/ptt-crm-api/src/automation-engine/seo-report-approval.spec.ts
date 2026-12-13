import { AutomationEngineController } from './automation-engine.controller';

describe('engine approval of a weekly report', () => {
  it('notifies after mirroring an approved report item', async () => {
    const notify = jest.fn();
    const mirrored = {
      id: 'item-1',
      proposal_type: 'report',
      title: 'Báo cáo tuần',
      customer_id: '42',
      payload_json: { report_id: 'r1', requested_by: 'req' },
    };
    const repo = {
      getApproval: jest.fn().mockResolvedValue({ id: 'ap1', status: 'pending', execution_id: 'ex1' }),
      decideApproval: jest.fn(),
      mirrorSeoItemDecision: jest.fn().mockResolvedValue(mirrored),
      enqueue: jest.fn().mockResolvedValue({ queued: true }),
    };
    const staffAuth = { me: jest.fn().mockResolvedValue({ id: 'user-ceo', email: 'ceo@ptt.test', position_code: 'CEO' }) };
    const controller = new AutomationEngineController(repo as never, staffAuth as never, {} as never, {} as never, { notifyApprovedReport: notify } as never);
    await controller.approve({ staffUser: { sub: 'user-ceo' } } as never, 'ap1', {});
    expect(notify).toHaveBeenCalledWith(mirrored, 'user-ceo');
  });

  it('does not notify when the mirrored item is not a report', async () => {
    const notify = jest.fn();
    const repo = {
      getApproval: jest.fn().mockResolvedValue({ id: 'ap1', status: 'pending', execution_id: 'ex1' }),
      decideApproval: jest.fn(),
      mirrorSeoItemDecision: jest.fn().mockResolvedValue({ id: 'item-2', proposal_type: 'schema_jsonld', title: 'Schema', customer_id: '42', payload_json: {} }),
      enqueue: jest.fn().mockResolvedValue({ queued: true }),
    };
    const staffAuth = { me: jest.fn().mockResolvedValue({ id: 'user-ceo', email: 'ceo@ptt.test', position_code: 'CEO' }) };
    const controller = new AutomationEngineController(repo as never, staffAuth as never, {} as never, {} as never, { notifyApprovedReport: notify } as never);
    await controller.approve({ staffUser: { sub: 'user-ceo' } } as never, 'ap1', {});
    expect(notify).not.toHaveBeenCalled();
  });
});
