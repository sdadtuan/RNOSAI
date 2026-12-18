import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { StaffUser } from '../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { MetaTenantRbacService } from './meta-tenant-rbac.service';
import { StaffOnlyGuard } from './staff-only.guard';

/**
 * Staff session only: no internal key, no X-Tenant-Id / X-Caps / X-Actor. The tenant and caps of the
 * caller come from MetaPrincipalService. No internal job calls this route today; one that needs it gets
 * its own internal route instead of the internal key here.
 */
@Controller('api/v1/meta/tenant-roles')
@UseGuards(StaffOnlyGuard)
export class MetaTenantRbacController {
  constructor(private readonly roles: MetaTenantRbacService) {}

  @Post('assignments')
  assign(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: { user_ref?: string; role_code?: string }) {
    return this.roles.assign(staff, String(body?.user_ref ?? '').trim(), String(body?.role_code ?? '').trim());
  }

  @Post('check')
  check(@StaffUser() staff: StaffJwtPayload | undefined, @Body() body: { user_ref?: string; cap?: string }) {
    return this.roles.check(staff, String(body?.user_ref ?? '').trim(), String(body?.cap ?? '').trim());
  }
}
