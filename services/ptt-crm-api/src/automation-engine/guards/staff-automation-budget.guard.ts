import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { isAutomationApprover } from '../automation-approver.util';

/** Approvers and super-admin may open the budget. The view cap is not enough. */
@Injectable()
export class StaffAutomationBudgetReaderGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<
      Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }
    >();
    if (req.staffAuthVia === 'internal') return true;
    if (!req.staffUser) throw new UnauthorizedException({ error: 'Unauthorized' });
    const me = await this.staffAuth.me(req.staffUser);
    if (isAutomationApprover(me.position_code) || this.staffAuth.isSuperAdminPosition(me.position_code)) {
      return true;
    }
    throw new ForbiddenException({ error: 'budget_view_denied' });
  }
}
