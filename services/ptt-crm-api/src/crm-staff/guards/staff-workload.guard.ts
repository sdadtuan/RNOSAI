import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { isMarketingLeaderPosition } from '../../b2b-projects/b2b-director.util';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { staffMayViewMonthlySalary } from '../staff-ceo-salary.util';

@Injectable()
export class StaffWorkloadViewGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<
      Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }
    >();
    if (req.staffAuthVia === 'internal') return true;
    if (!req.staffUser) throw new UnauthorizedException({ error: 'Unauthorized' });
    if (await staffMayViewMonthlySalary(this.staffAuth, req.staffUser, false)) return true;
    const me = await this.staffAuth.me(req.staffUser);
    if (isMarketingLeaderPosition(me.position_code)) return true;
    throw new ForbiddenException({ error: 'missing_cap', section: 'staff_workload' });
  }
}

export async function workloadSalaryVisible(
  staffAuth: StaffAuthService,
  user?: StaffJwtPayload,
  viaInternal = false,
): Promise<boolean> {
  return staffMayViewMonthlySalary(staffAuth, user, viaInternal);
}