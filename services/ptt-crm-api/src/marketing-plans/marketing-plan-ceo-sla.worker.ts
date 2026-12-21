import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { MarketingPlanWorkspacePg } from './marketing-plan-workspace.pg';

/** Every 60s so a 2-business-hour CEO SLA is noticed promptly. */
const TICK_MS = 60_000;

export type MpSlaDueRow = {
  id: number;
  name: string;
  lead_id: number | null;
  lead_name: string;
  owner_staff_id: number | null;
  sla_due_at: string;
};

export type MpCeoSlaTickPort = {
  listOverdue(now: Date): Promise<MpSlaDueRow[]>;
  markReminded(id: number, at: Date): Promise<boolean>;
  notify(row: MpSlaDueRow): Promise<void>;
};

/** Worker is on unless explicitly disabled (PTT_MP_CEO_SLA_WORKER=0). */
export function isMarketingPlanCeoSlaWorkerEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = String(env.PTT_MP_CEO_SLA_WORKER ?? '').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}

export async function tickMarketingPlanCeoSla(
  now: Date,
  port: MpCeoSlaTickPort,
): Promise<{ reminded: number }> {
  const overdue = await port.listOverdue(now);
  let reminded = 0;
  for (const row of overdue) {
    const won = await port.markReminded(row.id, now);
    if (!won) continue;
    await port.notify(row);
    reminded += 1;
  }
  return { reminded };
}

@Injectable()
export class MarketingPlanCeoSlaWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MarketingPlanCeoSlaWorker.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(private readonly workspace: MarketingPlanWorkspacePg) {}

  onModuleInit(): void {
    if (!isMarketingPlanCeoSlaWorkerEnabled()) {
      this.logger.log('MarketingPlanCeoSlaWorker off (PTT_MP_CEO_SLA_WORKER=0)');
      return;
    }
    this.logger.log('MarketingPlanCeoSlaWorker on; tick every 60s for pending CEO SLA');
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    setTimeout(() => void this.tick(), 20_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = new Date()): Promise<{ reminded: number }> {
    if (this.ticking) return { reminded: 0 };
    this.ticking = true;
    try {
      const result = await tickMarketingPlanCeoSla(now, {
        listOverdue: (at) => this.workspace.listSlaOverdue(at),
        markReminded: (id, at) => this.workspace.markSlaReminded(id, at),
        notify: (row) => this.notifyOverdue(row),
      });
      if (result.reminded) {
        this.logger.log(`Marketing Plan CEO SLA reminded=${result.reminded}`);
      }
      return result;
    } catch (err) {
      this.logger.error(
        `MarketingPlanCeoSlaJob failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { reminded: 0 };
    } finally {
      this.ticking = false;
    }
  }

  private async notifyOverdue(row: MpSlaDueRow): Promise<void> {
    const leadName = row.lead_name || row.name || `Marketing Plan #${row.id}`;
    const payload = {
      kind: 'marketing_plan_sla',
      title: 'Marketing Plan quá hạn SLA CEO',
      body: `${leadName} — đã quá 2 giờ làm việc chưa có quyết định duyệt/trả sửa.`,
      link_href: `/crm/marketing-plan/${row.id}`,
      meta: { plan_id: row.id, lead_id: row.lead_id, sla_due_at: row.sla_due_at },
    };
    await this.workspace.notifyByPositionCodes(['ceo'], payload);
    const staffIds: number[] = [];
    if (row.owner_staff_id != null) staffIds.push(row.owner_staff_id);
    await this.workspace.notifyStaffIds(staffIds, payload);
    await this.workspace.notifyByPositionCodes(['mkl', 'mkt-01', 'mkt01'], payload);
  }
}