export type WorkPlanStaffRef = { id: number; name: string };

export type WorkPlanSeedItem = {
  uid: string;
  title: string;
  item_code: string | null;
  group_code: string | null;
  group_name: string | null;
  qty: number;
  planned_hours: number | null;
  role_id: string | null;
  assignee_staff_id: number | null;
  assignee_name: string;
  deadline: string | null;
  notes: string;
  acceptance: string;
};

export type ImplTaskSeedResult = {
  created: number;
  skipped: number;
  missing_assignee: number;
  reason: string | null;
  task_ids: number[];
  source_keys: string[];
};

export function emptyImplTaskSeedResult(reason: string | null = null): ImplTaskSeedResult {
  return { created: 0, skipped: 0, missing_assignee: 0, reason, task_ids: [], source_keys: [] };
}

export function workPlanTaskSourceKey(planId: number, uid: string): string {
  return `MP|${planId}|${uid}`;
}

export function isMpWorkPlanSourceKey(sourceKey: string, planId?: number): boolean {
  const key = String(sourceKey ?? '');
  if (planId != null) return key.startsWith(`MP|${planId}|`);
  return /^MP\|\d+\|/.test(key);
}

function slugPart(value: string, max = 40): string {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max);
  return slug || 'item';
}

function safeUid(raw: unknown, index: number, itemCode: string, title: string): string {
  const given = String(raw ?? '').trim();
  if (/^[A-Za-z0-9._-]{1,80}$/.test(given)) return given;
  return `wp-${index + 1}-${slugPart(itemCode || title)}`;
}

const KNOWN_GROUPS = ['ADS', 'BI', 'BOT', 'CRM', 'CS', 'DSH', 'EM', 'MAU', 'SEO', 'TM', 'WEB', 'ZOA'];

/** Library item codes start with the service-group code (e.g. SEO-012). */
function groupFromItemCode(itemCode: string): string | null {
  const prefix = String(itemCode ?? '').trim().toUpperCase().split(/[-_.\s]/)[0] ?? '';
  return KNOWN_GROUPS.includes(prefix) ? prefix : null;
}

function deadlineYmd(raw: unknown): string | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const m = text.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function resolveAssignee(
  rec: Record<string, unknown>,
  staff: WorkPlanStaffRef[],
): { id: number | null; name: string } {
  const byId = Number(rec.assignee_staff_id ?? rec.owner_staff_id ?? 0);
  if (Number.isFinite(byId) && byId > 0) {
    const hit = staff.find((s) => s.id === byId);
    return { id: byId, name: hit?.name || String(rec.assignee_name ?? '').trim() };
  }
  const name = String(rec.assignee_name ?? '').trim();
  if (!name) return { id: null, name: '' };
  const needle = name.toLowerCase();
  const hit = staff.find((s) => s.name.trim().toLowerCase() === needle);
  if (hit) return { id: hit.id, name: hit.name };
  // Enforce 1 responsible person per task: do not assign ambiguous multi-person strings.
  if (/[,;&+/]/.test(name)) return { id: null, name: '' };
  return { id: null, name };
}

export function normalizeWorkPlanItems(raw: unknown, staff: WorkPlanStaffRef[] = []): WorkPlanSeedItem[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkPlanSeedItem[] = [];
  raw.forEach((item, index) => {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const title = String(rec.title ?? rec.item_code ?? '').trim();
    const itemCode = String(rec.item_code ?? '').trim();
    if (!title && !itemCode) return;
    const assignee = resolveAssignee(rec, staff);
    const hoursRaw = rec.planned_hours ?? rec.est_hours;
    const hours = hoursRaw == null || hoursRaw === '' ? null : Number(hoursRaw);
    const qtyRaw = rec.qty == null || rec.qty === '' ? 1 : Number(rec.qty);
    out.push({
      uid: safeUid(rec.uid ?? rec.id, index, itemCode, title),
      title: title || itemCode,
      item_code: itemCode || null,
      group_code: String(rec.group_code ?? '').trim() || groupFromItemCode(itemCode),
      group_name: String(rec.group_name ?? '').trim() || null,
      qty: Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1,
      planned_hours: Number.isFinite(hours) && (hours as number) > 0 ? Number(hours) : null,
      role_id: String(rec.role_id ?? '').trim() || null,
      assignee_staff_id: assignee.id,
      assignee_name: assignee.name,
      deadline: deadlineYmd(rec.deadline),
      notes: String(rec.notes ?? '').trim(),
      acceptance: String(rec.acceptance ?? rec.acceptance_criteria ?? '').trim(),
    });
  });
  return out;
}

/** Keep stable uids on items so a later CEO approval stays idempotent. */
export function ensureWorkPlanItemUids(items: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(items)) return [];
  return items.map((item, index) => {
    const rec = item && typeof item === 'object' ? { ...(item as Record<string, unknown>) } : {};
    const title = String(rec.title ?? rec.item_code ?? '').trim();
    const itemCode = String(rec.item_code ?? '').trim();
    rec.uid = safeUid(rec.uid ?? rec.id, index, itemCode, title);
    return rec;
  });
}