import { businessCalendar } from '../leads-funnel/business-hours.util';
import {
  placeTaskQueue,
  saigonYmd,
  type BookedInterval,
} from './impl-task-schedule.util';

type Sql = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

const OPEN = `('CHO_NHAN', 'DANG_THUC_HIEN', 'CHO_NGHIEM_THU', 'CAN_SUA')`;

type OpenScheduleRow = {
  id: number;
  assignee_staff_id: number | null;
  planned_hours: number | null;
  activated_at: Date | null;
  scheduled_start_at: Date | null;
  scheduled_due_at: Date | null;
};

function asDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

async function loadOpenRows(db: Sql): Promise<OpenScheduleRow[]> {
  const res = await db.query(
    `SELECT id,
            assignee_staff_id,
            planned_hours::float8 AS planned_hours,
            activated_at,
            scheduled_start_at,
            scheduled_due_at
       FROM crm_impl_tasks
      WHERE status IN ${OPEN}`,
  );
  return res.rows.map((row) => ({
    id: Number(row.id),
    assignee_staff_id: row.assignee_staff_id != null ? Number(row.assignee_staff_id) : null,
    planned_hours: row.planned_hours != null ? Number(row.planned_hours) : null,
    activated_at: asDate(row.activated_at),
    scheduled_start_at: asDate(row.scheduled_start_at),
    scheduled_due_at: asDate(row.scheduled_due_at),
  }));
}

export function bookedFromRows(rows: OpenScheduleRow[], excludeTaskId?: number): Map<number, BookedInterval[]> {
  const map = new Map<number, BookedInterval[]>();
  for (const row of rows) {
    if (excludeTaskId != null && row.id === excludeTaskId) continue;
    if (row.assignee_staff_id == null || !row.scheduled_start_at || !row.scheduled_due_at) continue;
    const list = map.get(row.assignee_staff_id) ?? [];
    list.push({ start: row.scheduled_start_at, end: row.scheduled_due_at });
    map.set(row.assignee_staff_id, list);
  }
  return map;
}

/** Fill open tasks that have neither scheduled instant. Does not overwrite a non-null column. */
export async function backfillNullTaskSchedules(db: Sql, now = new Date()): Promise<number> {
  const rows = await loadOpenRows(db);
  const pending = rows
    .filter((row) => !row.scheduled_start_at && !row.scheduled_due_at)
    .sort((a, b) => {
      const ta = a.activated_at?.getTime() ?? now.getTime();
      const tb = b.activated_at?.getTime() ?? now.getTime();
      return ta - tb || a.id - b.id;
    });
  if (!pending.length) return 0;
  const cal = businessCalendar('marketing');
  const placed = placeTaskQueue(
    new Date(0),
    bookedFromRows(rows),
    pending.map((row, index) => ({
      id: String(row.id),
      assigneeId: row.assignee_staff_id,
      plannedHours: row.planned_hours,
      sortOrder: index,
      notBefore: row.activated_at ?? now,
    })),
    cal,
  );
  let wrote = 0;
  for (const slot of placed) {
    const res = await db.query(
      `UPDATE crm_impl_tasks
          SET scheduled_start_at = $2,
              scheduled_due_at = $3,
              deadline = $4::date,
              due_overridden = FALSE,
              updated_at = NOW()
        WHERE id = $1
          AND scheduled_start_at IS NULL
          AND scheduled_due_at IS NULL`,
      [Number(slot.id), slot.start.toISOString(), slot.due.toISOString(), saigonYmd(slot.due)],
    );
    wrote += Number((res as { rowCount?: number }).rowCount ?? 0);
  }
  return wrote;
}

export async function loadOpenBookedByStaff(db: Sql, excludeTaskId?: number): Promise<Map<number, BookedInterval[]>> {
  const rows = await loadOpenRows(db);
  return bookedFromRows(rows, excludeTaskId);
}
