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
import { assertAutomationApprover } from '../automation-approver.util';

/** configure cap AND CEO/MKL position. Internal key alone is not an approver. */
@Injectable()
export class StaffAutomationApproverGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<
      Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }
    >();
    if (req.staffAuthVia === 'internal' || !req.staffUser) {
      throw new UnauthorizedException({ error: 'approver_required' });
    }
    const me = await this.staffAuth.me(req.staffUser);
    if (!this.staffAuth.hasCap(me.caps, 'automation_workflows', 'configure')) {
      throw new ForbiddenException({
        error: 'missing_cap',
        section: 'automation_workflows',
        action: 'configure',
      });
    }
    assertAutomationApprover(me.position_code);
    return true;
  }
}
