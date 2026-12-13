import { BudgetCap, BudgetProvider, evaluateBudget, statusAfterBudget } from '../automation-engine/budget-guard.util';
import { isAutomationWorkerEnabled } from '../automation-engine/worker-startup';

export function normalizeSiteDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.$/, '');
}

export interface TestRunDecision {
  status: 'worker_disabled' | 'waiting_budget' | 'dry_run';
  message: string;
}

/** Dry-run never calls a paid API. A missing cap stops paid work in waiting_budget. */
export function decideTestRun(input: {
  workerEnabled: boolean;
  provider: string | null;
  costUsd: number;
  customerId: string | null;
  caps: BudgetCap[];
}): TestRunDecision {
  if (!input.workerEnabled) {
    return {
      status: 'worker_disabled',
      message: 'Tiến trình API đang ghi AUTOMATION_WORKER_ENABLED=tắt. Chạy thử không xếp hàng im lặng. Bật worker khi muốn xử lý thật.',
    };
  }
  if (!input.provider) {
    return {
      status: 'dry_run',
      message: 'Chạy thử xong. Workflow này không gọi provider trả phí.',
    };
  }
  const provider = input.provider as BudgetProvider;
  const decision = evaluateBudget({
    provider,
    costUsd: input.costUsd,
    customerId: input.customerId,
    projectId: null,
    caps: input.caps,
    spend: { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: input.customerId ? { dailyUsd: 0, monthlyUsd: 0 } : null, project: null },
  });
  if (!decision.allow) {
    return {
      status: statusAfterBudget(decision) === 'waiting_budget' ? 'waiting_budget' : 'waiting_budget',
      message: 'Chưa có trần cho provider trả phí. Lần chạy thử dừng ở waiting_budget. PageSpeed và GSC không cần trần.',
    };
  }
  return {
    status: 'dry_run',
    message: 'Chạy thử xong. Không gọi API trả phí và không sửa website.',
  };
}

export function workerEnabledFromEnv(env: Record<string, string | undefined>): boolean {
  return isAutomationWorkerEnabled(env);
}
