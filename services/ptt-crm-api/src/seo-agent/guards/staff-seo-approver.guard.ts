import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';
import { assertSeoApprover } from '../seo-approver.util';

/** CEO / CEO-* / CEO_* / MKL / Account Manager. SEO Agent routes only. Internal key alone is not an approver. */
@Injectable()
export class StaffSeoApproverGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<
      Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }
    >();
    if (req.staffAuthVia === 'internal' || !req.staffUser) {
      throw new UnauthorizedException({ error: 'approver_required' });
    }
    const me = await this.staffAuth.me(req.staffUser);
    assertSeoApprover(me.position_code);
    return true;
  }
}

/** Approve/reject may also be completed by a configured backup approver; the service enforces that check. */
@Injectable()
export class StaffSeoDecisionGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<
      Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }
    >();
    if (req.staffAuthVia === 'internal' || !req.staffUser) {
      throw new UnauthorizedException({ error: 'approver_required' });
    }
    await this.staffAuth.me(req.staffUser);
    return true;
  }
}
