import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';

/**
 * Authenticated staff only, for routes that decide per user.
 * Unlike StaffOrInternalKeyGuard it never accepts the internal key, never opens when auth is
 * disabled or no key is configured, and ignores the access_token query parameter (a token in a
 * URL ends up in logs). Chat-scoped tokens are not staff sessions for this route.
 */
@Injectable()
export class StaffOnlyGuard implements CanActivate {
  constructor(private readonly staffAuth: StaffAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request & { staffUser?: StaffJwtPayload }>();
    const header = String(req.headers.authorization ?? '').trim();
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) throw new UnauthorizedException({ error: 'Bearer token required' });
    const payload = await this.staffAuth.verifyAccessToken(token);
    if (payload.scope) throw new UnauthorizedException({ error: 'Unauthorized' });
    req.staffUser = payload;
    return true;
  }
}
