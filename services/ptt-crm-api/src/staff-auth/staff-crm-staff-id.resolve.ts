import { isUuidStaffUserId } from './staff-sessions.repository';
import { parseNumericStaffSub, sanitizePgBigintUserId } from './staff-user-id.util';
import type { StaffJwtPayload } from './staff-jwt.util';

export type CrmStaffIdQueryable = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

/** Resolve JWT actor to crm_staff.id for PG FK columns; null when no roster row (e.g. SUPER-ADMIN). */
export async function resolveCrmStaffIdForFk(
  db: CrmStaffIdQueryable,
  payload: StaffJwtPayload | undefined,
): Promise<number | null> {
  if (!payload?.sub) return null;

  const email = payload.email?.trim();
  if (email) {
    const byEmail = await db
      .query(
        `SELECT id FROM crm_staff
         WHERE active IS TRUE AND lower(trim(email)) = lower(trim($1))
         LIMIT 1`,
        [email],
      )
      .catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    const id = byEmail.rows[0]?.id;
    if (id != null) return sanitizePgBigintUserId(Number(id));
  }

  if (isUuidStaffUserId(payload.sub)) {
    const byAuth = await db
      .query(
        `SELECT s.id
           FROM crm_staff s
           INNER JOIN staff_users u ON lower(trim(u.email)) = lower(trim(s.email))
          WHERE u.id = $1::uuid AND u.active IS TRUE AND s.active IS TRUE
          LIMIT 1`,
        [payload.sub],
      )
      .catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    const id = byAuth.rows[0]?.id;
    if (id != null) return sanitizePgBigintUserId(Number(id));
    return null;
  }

  const numeric = parseNumericStaffSub(payload.sub);
  if (numeric != null) {
    const byId = await db
      .query(`SELECT id FROM crm_staff WHERE id = $1 AND active IS TRUE LIMIT 1`, [numeric])
      .catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    const id = byId.rows[0]?.id;
    if (id != null) return sanitizePgBigintUserId(Number(id));
  }

  return null;
}