import {
  isMarketingPlanCeoSlaWorkerEnabled,
  tickMarketingPlanCeoSla,
  type MpCeoSlaTickPort,
  type MpSlaDueRow,
} from './marketing-plan-ceo-sla.worker';

function row(id: number): MpSlaDueRow {
  return {
    id,
    name: `Plan ${id}`,
    lead_id: 10 + id,
    lead_name: `Lead ${id}`,
    owner_staff_id: 5,
    sla_due_at: '2026-11-25T04:00:00.000Z',
  };
}

describe('marketing-plan-ceo-sla.worker', () => {
  it('is enabled locally unless explicitly turned off', () => {
    expect(isMarketingPlanCeoSlaWorkerEnabled({})).toBe(true);
    expect(isMarketingPlanCeoSlaWorkerEnabled({ PTT_MP_CEO_SLA_WORKER: '1' })).toBe(true);
    expect(isMarketingPlanCeoSlaWorkerEnabled({ PTT_MP_CEO_SLA_WORKER: '0' })).toBe(false);
    expect(isMarketingPlanCeoSlaWorkerEnabled({ PTT_MP_CEO_SLA_WORKER: 'false' })).toBe(false);
    expect(isMarketingPlanCeoSlaWorkerEnabled({ PTT_MP_CEO_SLA_WORKER: 'off' })).toBe(false);
  });

  it('notifies each overdue plan once and skips lost mark races', async () => {
    const notified: number[] = [];
    const marked: number[] = [];
    const port: MpCeoSlaTickPort = {
      listOverdue: async () => [row(1), row(2), row(3)],
      markReminded: async (id) => {
        marked.push(id);
        return id !== 2;
      },
      notify: async (item) => {
        notified.push(item.id);
      },
    };
    const first = await tickMarketingPlanCeoSla(new Date(), port);
    expect(first.reminded).toBe(2);
    expect(marked).toEqual([1, 2, 3]);
    expect(notified).toEqual([1, 3]);

    const port2: MpCeoSlaTickPort = {
      listOverdue: async () => [],
      markReminded: async () => true,
      notify: async (item) => {
        notified.push(item.id);
      },
    };
    const second = await tickMarketingPlanCeoSla(new Date(), port2);
    expect(second.reminded).toBe(0);
    expect(notified).toEqual([1, 3]);
  });
});