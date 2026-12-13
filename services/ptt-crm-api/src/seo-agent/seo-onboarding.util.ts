import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { BudgetCap, BudgetProvider, evaluateBudget, isFreeBudgetProvider } from '../automation-engine/budget-guard.util';
import { isAutomationWorkerEnabled } from '../automation-engine/worker-startup';

/**
 * Hostname only. Punycode, no scheme, www, port, userinfo, query, hash, or path.
 * An empty or single-label result is not a site domain.
 */
export function normalizeSiteDomain(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new UnprocessableEntityException({ error: 'invalid_domain', message: 'Domain không hợp lệ.' });
  }
  let input = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  if (input.startsWith('//')) input = input.slice(2);
  let host = '';
  try {
    host = new URL(`https://${input}`).hostname;
  } catch {
    throw new UnprocessableEntityException({ error: 'invalid_domain', message: 'Domain không hợp lệ.' });
  }
  host = host.replace(/\.$/, '').replace(/^www\./, '');
  if (!host || !host.includes('.') || host.startsWith('.') || host.includes(' ')) {
    throw new UnprocessableEntityException({ error: 'invalid_domain', message: 'Domain không hợp lệ.' });
  }
  return host;
}

export interface TestRunNodeCost {
  provider: string | null;
  costUsd: number;
}

export interface TestRunDecision {
  status: 'worker_disabled' | 'waiting_budget' | 'dry_run';
  message: string;
  nodes: TestRunNodeCost[];
}

/** Checks every paid node. No outbound call. A missing cap is "Thiếu trần ngân sách", not a finished run. */
export function decideTestRun(input: {
  workerEnabled: boolean;
  customerId: string | null;
  caps: BudgetCap[];
  nodes: TestRunNodeCost[];
}): TestRunDecision {
  const nodes = input.nodes.map((node) => ({
    provider: node.provider,
    costUsd: Number.isFinite(node.costUsd) ? node.costUsd : 0,
  }));
  if (!input.workerEnabled) {
    return {
      status: 'worker_disabled',
      message: 'Tiến trình API đang ghi AUTOMATION_WORKER_ENABLED=tắt. Kiểm tra không xếp hàng. Bật worker khi muốn xử lý thật.',
      nodes,
    };
  }
  for (const node of nodes) {
    if (!node.provider || isFreeBudgetProvider(node.provider)) continue;
    const decision = evaluateBudget({
      provider: node.provider as BudgetProvider,
      costUsd: node.costUsd,
      customerId: input.customerId,
      projectId: null,
      caps: input.caps,
      spend: {
        global: { dailyUsd: 0, monthlyUsd: 0 },
        customer: input.customerId ? { dailyUsd: 0, monthlyUsd: 0 } : null,
        project: null,
      },
    });
    if (!decision.allow) {
      return {
        status: 'waiting_budget',
        message: `Thiếu trần ngân sách cho ${node.provider}. Provider trả phí không chạy khi chưa cấu hình trần.`,
        nodes,
      };
    }
  }
  return {
    status: 'dry_run',
    message: 'Đủ điều kiện chạy. Không gọi API trả phí và không sửa website.',
    nodes,
  };
}

export function workerEnabledFromEnv(env: Record<string, string | undefined>): boolean {
  return isAutomationWorkerEnabled(env);
}

/**
 * A site needs a project the user chose: a non-empty name, or an existing seo_projects id.
 * The website domain is never used as that name.
 */
export function requireOnboardingProject(input: {
  projectName?: string | null;
  seoProjectId?: string | null;
}): { projectName: string; seoProjectId: string | null } {
  const projectName = String(input.projectName ?? '').trim();
  const rawId = String(input.seoProjectId ?? '').trim();
  const seoProjectId = /^[1-9]\d*$/.test(rawId) ? rawId : null;
  if (!projectName && !seoProjectId) {
    throw new BadRequestException({ error: 'project_required' });
  }
  return { projectName, seoProjectId };
}
