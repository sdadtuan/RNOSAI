import { Body, Controller, Get, Headers, Param, Post, Query, UseGuards } from '@nestjs/common';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { RecommendationsService } from './recommendations.service';

function capsOf(header?: string): string[] {
  return (header ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

@Controller('api/v1/meta-agent/recommendations')
@UseGuards(StaffOrInternalKeyGuard)
export class RecommendationsController {
  constructor(private readonly recommendations: RecommendationsService) {}

  @Get()
  list(
    @Headers('x-staff-caps') caps?: string,
    @Query('status') status?: string,
    @Query('client_id') clientId?: string,
  ) {
    return this.recommendations.list(capsOf(caps), { status, client_id: clientId });
  }

  @Get('kpi')
  kpi(@Headers('x-staff-caps') caps?: string) {
    return this.recommendations.kpi(capsOf(caps));
  }

  @Get(':id')
  detail(@Param('id') id: string, @Headers('x-staff-caps') caps?: string) {
    return this.recommendations.detail(id, capsOf(caps));
  }

  @Post(':id/feedback')
  feedback(
    @Param('id') id: string,
    @Body() body: { decision?: string; reason_code?: string; comment?: string; decided_by?: string },
    @Headers('x-staff-caps') caps?: string,
  ) {
    return this.recommendations.feedback(id, body, capsOf(caps));
  }
}
