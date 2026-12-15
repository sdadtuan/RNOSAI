import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { MetaTenantRbacService } from './meta-tenant-rbac.service';

@Controller('api/v1/meta/tenant-roles')
@UseGuards(StaffOrInternalKeyGuard)
export class MetaTenantRbacController {
  constructor(private readonly roles: MetaTenantRbacService) {}

  @Post('assignments')
  assign(@Body() body: { user_ref?: string; role_code?: string }) {
    return this.roles.assign(String(body?.user_ref ?? '').trim(), String(body?.role_code ?? '').trim());
  }

  @Post('check')
  check(@Body() body: { user_ref?: string; cap?: string }) {
    return this.roles.check(String(body?.user_ref ?? '').trim(), String(body?.cap ?? '').trim());
  }
}
