import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { StaffAuthService } from '../../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../../staff-auth/staff-jwt.util';

type StaffRequest = Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' };

/** Pricing library: valid internal key may read catalog shape; JWT staff still needs p13_catalog caps. */
@Injectable()
export class P13PricingLibraryViewGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<StaffRequest>();
    if (req.staffAuthVia === 'internal') return true;
    if (!req.staffUser) throw new UnauthorizedException({ error: 'Unauthorized' });
    const me = await this.staffAuth.me(req.staffUser);
    if (
      this.staffAuth.hasCap(me.caps, 'p13_catalog', 'view') ||
      this.staffAuth.hasCap(me.caps, 'p13_catalog', 'manage')
    ) {
      return true;
    }
    throw new ForbiddenException({ error: 'missing_cap', section: 'p13_catalog', action: 'view' });
  }
}

/** Pricing library writes: JWT with manage cap, or service internal key (money still gated in controller). */
@Injectable()
export class P13PricingLibraryManageGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<StaffRequest>();
    if (req.staffAuthVia === 'internal') return true;
    if (!req.staffUser) throw new UnauthorizedException({ error: 'Unauthorized' });
    const me = await this.staffAuth.me(req.staffUser);
    if (this.staffAuth.hasCap(me.caps, 'p13_catalog', 'manage')) return true;
    throw new ForbiddenException({ error: 'missing_cap', section: 'p13_catalog', action: 'manage' });
  }
}