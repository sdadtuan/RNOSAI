import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { assertAutomationApprover } from '../automation-approver.util';

/** CEO / CEO-* / CEO_* / MKL only. The configure cap is not an approver check. Internal key alone is not an approver. */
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
    assertAutomationApprover(me.position_code);
    return true;
  }
}
