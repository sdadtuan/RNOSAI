import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffSeoViewGuard } from '../seo-admin/guards/staff-seo-view.guard';
import { SeoRankDepthService } from './seo-rank-depth.service';

@Controller('api/v1/seo-agent')
@UseGuards(StaffOrInternalKeyGuard, StaffSeoViewGuard)
export class SeoRankDepthController {
  constructor(private readonly depth: SeoRankDepthService) {}

  @Get('reports/rank-depth')
  async screen(@Query('customer_id') customerId?: string, @Query('period') period?: string) {
    return { data: await this.depth.readForCustomer(String(customerId ?? ''), String(period ?? '')), errors: [] };
  }
}
