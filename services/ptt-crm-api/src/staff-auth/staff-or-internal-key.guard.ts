import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { StaffAuthService } from './staff-auth.service';
import { authenticateStaffJwtOrInternalKey, StaffAuthRequest } from './staff-jwt-or-internal-key.auth';

/**
 * Staff JWT or matching x-ptt-internal-key. Missing/empty PTT_CRM_INTERNAL_KEY never grants access.
 */
@Injectable()
export class StaffOrInternalKeyGuard implements CanActivate {
  constructor(
    private readonly config: AppConfigService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const req = context.switchToHttp().getRequest<StaffAuthRequest>();
    return authenticateStaffJwtOrInternalKey(req, this.config, this.staffAuth);
  }
}