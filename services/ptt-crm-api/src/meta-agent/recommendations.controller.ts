import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffUser } from '../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { RecommendationsService } from './recommendations.service';
import { StaffOnlyGuard } from './staff-only.guard';

/**
 * Caps, tenant and client scope are resolved on the server from the authenticated staff user.
 * The body may carry decision, reason_code and comment. Anything else in it is ignored,
 * including a decided_by value.
 */
@Controller('api/v1/meta-agent/recommendations')
@UseGuards(StaffOnlyGuard)
export class RecommendationsController {
  constructor(private readonly recommendations: RecommendationsService) {}

  @Get()
  list(
    @StaffUser() staff: StaffJwtPayload | undefined,
    @Query('status') status?: string,
    @Query('client_id') clientId?: string,
  ) {
    return this.recommendations.list(staff, { status, client_id: clientId });
  }

  @Get('kpi')
  kpi(@StaffUser() staff: StaffJwtPayload | undefined) {
    return this.recommendations.kpi(staff);
  }

  @Get(':id')
  detail(@StaffUser() staff: StaffJwtPayload | undefined, @Param('id') id: string) {
    return this.recommendations.detail(staff, id);
  }

  @Post(':id/feedback')
  feedback(
    @StaffUser() staff: StaffJwtPayload | undefined,
    @Param('id') id: string,
    @Body() body: { decision?: string; reason_code?: string; comment?: string },
  ) {
    return this.recommendations.feedback(staff, id, body ?? {});
  }
}
