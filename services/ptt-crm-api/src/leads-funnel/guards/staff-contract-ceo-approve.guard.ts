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

/** CEO or Super-Admin (plus internal key) — contract approve/reject/pending inbox. */
@Injectable()
export class StaffContractCeoApproveGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<
      Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }
    >();
    if (req.staffAuthVia === 'internal') return true;
    if (!req.staffUser) throw new UnauthorizedException({ error: 'Unauthorized' });
    if (await this.staffAuth.isSuperAdminUser(req.staffUser)) return true;
    const me = await this.staffAuth.me(req.staffUser);
    const position = String(me.position_code ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '');
    if (position === 'ceo') return true;
    throw new ForbiddenException({ error: 'missing_cap', section: 'crm_contracts', action: 'approve' });
  }
}