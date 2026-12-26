export interface SeoAiBudgetDefaults {
  monthlyCapUsd: number;
  dailyAlertUsd: number;
  monthlyAlertRatios: number[];
}

export interface SeoAiBudgetDecision {
  allow: boolean;
  reason?: 'monthly_cap';
  alerts: Array<'monthly_50' | 'monthly_80' | 'daily_5'>;
  monthlyCapUsd: number;
  dailyAlertUsd: number;
  monthlyUsd: number;
  dailyUsd: number;
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  if (raw == null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function seoAiBudgetDefaults(env: Record<string, string | undefined> = {}): SeoAiBudgetDefaults {
  return {
    monthlyCapUsd: positiveNumber(env.SEO_OPENAI_MONTHLY_CAP_USD, 50),
    dailyAlertUsd: positiveNumber(env.SEO_OPENAI_DAILY_ALERT_USD, 5),
    monthlyAlertRatios: [0.5, 0.8],
  };
}

export function evaluateSeoAiBudget(input: {
  monthlyUsd: number;
  dailyUsd: number;
  nextCostUsd: number;
  env?: Record<string, string | undefined>;
}): SeoAiBudgetDecision {
  const defaults = seoAiBudgetDefaults(input.env ?? {});
  const monthlyUsd = Number.isFinite(input.monthlyUsd) ? input.monthlyUsd : 0;
  const dailyUsd = Number.isFinite(input.dailyUsd) ? input.dailyUsd : 0;
  const next = Number.isFinite(input.nextCostUsd) ? Math.max(0, input.nextCostUsd) : 0;
  const alerts: SeoAiBudgetDecision['alerts'] = [];
  const projectedMonthly = monthlyUsd + next;
  if (projectedMonthly + 1e-9 >= defaults.monthlyCapUsd * 0.5) alerts.push('monthly_50');
  if (projectedMonthly + 1e-9 >= defaults.monthlyCapUsd * 0.8) alerts.push('monthly_80');
  if (dailyUsd + next > defaults.dailyAlertUsd + 1e-9 || dailyUsd > defaults.dailyAlertUsd + 1e-9) alerts.push('daily_5');
  if (projectedMonthly > defaults.monthlyCapUsd + 1e-9) {
    return {
      allow: false,
      reason: 'monthly_cap',
      alerts,
      monthlyCapUsd: defaults.monthlyCapUsd,
      dailyAlertUsd: defaults.dailyAlertUsd,
      monthlyUsd,
      dailyUsd,
    };
  }
  return {
    allow: true,
    alerts,
    monthlyCapUsd: defaults.monthlyCapUsd,
    dailyAlertUsd: defaults.dailyAlertUsd,
    monthlyUsd,
    dailyUsd,
  };
}

export function seoAiBudgetMessage(decision: SeoAiBudgetDecision): string {
  if (!decision.allow) {
    return `Đã vượt trần chi phí AI SEO ${decision.monthlyCapUsd} USD/tháng. Hệ thống đã chặn gọi OpenAI.`;
  }
  if (decision.alerts.includes('daily_5')) {
    return `Chi phí AI SEO trong ngày đã vượt ${decision.dailyAlertUsd} USD.`;
  }
  if (decision.alerts.includes('monthly_80')) {
    return `Chi phí AI SEO tháng này đã đạt 80% trần ${decision.monthlyCapUsd} USD.`;
  }
  if (decision.alerts.includes('monthly_50')) {
    return `Chi phí AI SEO tháng này đã đạt 50% trần ${decision.monthlyCapUsd} USD.`;
  }
  return '';
}

export function seoAiBudgetAlertTitle(kind: SeoAiBudgetDecision['alerts'][number], capUsd: number, dailyAlertUsd: number): string {
  if (kind === 'daily_5') return `Cảnh báo chi phí AI SEO: vượt ${dailyAlertUsd} USD/ngày`;
  if (kind === 'monthly_80') return `Cảnh báo chi phí AI SEO: đạt 80% trần ${capUsd} USD/tháng`;
  return `Cảnh báo chi phí AI SEO: đạt 50% trần ${capUsd} USD/tháng`;
}
