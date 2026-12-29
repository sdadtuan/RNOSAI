import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { MetaCrmAttributionService } from './meta-crm-attribution.service';
import { StaffOnlyGuard } from './staff-only.guard';

@Controller('api/v1/meta-agent/crm/lead-attribution')
@UseGuards(StaffOnlyGuard)
export class MetaCrmAttributionController {
  constructor(private readonly attribution: MetaCrmAttributionService) {}

  @Get('coverage')
  coverage(
    @StaffUser() staff: StaffJwtPayload | undefined,
    @Query() query: { client_id?: string; date_from?: string; date_to?: string },
  ) {
    return this.attribution.coverage(staff, query ?? {});
  }
}
