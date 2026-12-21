import type { StaffAuthService } from '../staff-auth/staff-auth.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';

export async function staffMayViewMonthlySalary(
  staffAuth: StaffAuthService,
  user: StaffJwtPayload | undefined,
  viaInternal: boolean,
): Promise<boolean> {
  if (viaInternal) return true;
  if (!user) return false;
  if (await staffAuth.isSuperAdminUser(user)) return true;
  const me = await staffAuth.me(user);
  const position = String(me.position_code ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
  return position === 'ceo';
}

export function stripMonthlySalaryFromStaffRow<T extends Record<string, unknown>>(row: T): T {
  if (!('monthly_salary_vnd' in row)) return row;
  const { monthly_salary_vnd: _omit, ...rest } = row;
  return rest as T;
}