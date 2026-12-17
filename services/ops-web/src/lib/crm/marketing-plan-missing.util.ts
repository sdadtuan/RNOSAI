export type MarketingPlanMissingItem = { section: string; field: string; label: string };

export type MarketingPlanTabMeta = { key: string; no: string; en: string; vi: string };

export type MarketingPlanStepGroupMeta = {
  key: string;
  no: string;
  en: string;
  vi: string;
  sections: readonly string[];
};

export type MarketingPlanMissingSectionGroup = {
  section: string;
  no: string;
  en: string;
  line: string;
  firstItem: MarketingPlanMissingItem;
};

function isLegacyStatusMissing(item: MarketingPlanMissingItem): boolean {
  return item.field === 'status' || item.label.includes('đánh dấu Đã xong');
}

function stripSectionTitlePrefix(label: string, vi: string, en: string): string {
  const trimmed = label.trim();
  const viPrefix = `${vi}: `;
  if (trimmed.startsWith(viPrefix)) return trimmed.slice(viPrefix.length);
  const enPrefix = `${en}: `;
  if (trimmed.startsWith(enPrefix)) return trimmed.slice(enPrefix.length);
  return trimmed;
}

function stripMissingFieldLabel(
  label: string,
  sectionKey: string,
  sectionTabs: readonly MarketingPlanTabMeta[],
): string {
  const tab = sectionTabs.find((t) => t.key === sectionKey);
  if (!tab) return label.trim();
  return stripSectionTitlePrefix(label, tab.vi, tab.en);
}

export function groupMarketingPlanMissingBySection(
  missing: MarketingPlanMissingItem[],
  steps: readonly MarketingPlanStepGroupMeta[],
  sectionTabs: readonly MarketingPlanTabMeta[],
): MarketingPlanMissingSectionGroup[] {
  const items = dedupeMarketingPlanMissing(missing).filter((item) => !isLegacyStatusMissing(item));
  const out: MarketingPlanMissingSectionGroup[] = [];
  for (const step of steps) {
    const stepItems = items.filter((item) => step.sections.includes(item.section));
    if (!stepItems.length) continue;
    const parts = stepItems.map((item) => stripMissingFieldLabel(item.label, item.section, sectionTabs));
    out.push({
      section: step.key,
      no: step.no,
      en: step.en,
      line: `${step.no} ${step.vi}: ${parts.join(', ')}`,
      firstItem: stepItems[0]!,
    });
  }
  return out;
}

const EDITABLE_WORKFLOWS = new Set(['draft', 'in_progress', 'returned']);

export function dedupeMarketingPlanMissing(items: MarketingPlanMissingItem[]): MarketingPlanMissingItem[] {
  const seen = new Set<string>();
  const out: MarketingPlanMissingItem[] = [];
  for (const item of items) {
    const key = item.label.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function showMarketingPlanMissingNotice(
  workflowStatus: string,
  locked: boolean,
  missingCount: number,
): boolean {
  if (locked) return false;
  if (workflowStatus === 'pending_ceo' || workflowStatus === 'approved') return false;
  if (!EDITABLE_WORKFLOWS.has(workflowStatus)) return false;
  return missingCount > 0;
}

export function showMarketingPlanSubmitActions(
  canEdit: boolean,
  locked: boolean,
  workflowStatus: string,
): boolean {
  if (!canEdit || locked) return false;
  if (workflowStatus === 'pending_ceo' || workflowStatus === 'approved') return false;
  return true;
}

export function marketingPlanContentSubForField(field: string): 'topic' | 'production' | 'publishing' | null {
  if (field === 'pillars' || field === 'topics') return 'topic';
  return null;
}

const MPW_FIELD_FLASH_MS = 1600;

export function focusMarketingPlanField(root: ParentNode, field: string): void {
  const safe = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(field) : field.replace(/"/g, '\\"');
  const el = root.querySelector(`[data-mp-field="${safe}"]`) as HTMLElement | null;
  if (!el) return;
  const flashEl = el;
  flashEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button') {
    el.focus({ preventScroll: true });
  } else {
    const focusable = el.querySelector<HTMLElement>('textarea, input, select, button');
    focusable?.focus({ preventScroll: true });
  }
  flashEl.classList.add('mpw-field--flash');
  if (typeof window !== 'undefined') {
    window.setTimeout(() => flashEl.classList.remove('mpw-field--flash'), MPW_FIELD_FLASH_MS);
  }
}

export function marketingPlanSubmitTooltip(
  canSubmit: boolean,
  busy: boolean,
  missing: MarketingPlanMissingItem[],
): string | undefined {
  if (busy) return 'Đang xử lý…';
  if (canSubmit) return undefined;
  const labels = dedupeMarketingPlanMissing(missing).map((m) => m.label);
  if (!labels.length) return 'Chưa đủ điều kiện gửi CEO duyệt';
  const maxShow = 4;
  const head = labels.slice(0, maxShow).join('; ');
  if (labels.length > maxShow) {
    return `Chưa đủ điều kiện: còn ${labels.length} mục cần bổ sung — ${head}…`;
  }
  return `Chưa đủ điều kiện: ${head}`;
}