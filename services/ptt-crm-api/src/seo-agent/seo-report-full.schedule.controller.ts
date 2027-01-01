import { Controller, Post, UseGuards } from '@nestjs/common';
import { SeoCronSecretGuard } from '../seo-cron/seo-cron-secret.guard';
import { SeoReportFullService } from './seo-report-full.service';

@Controller('api/v1/seo-agent')
@UseGuards(SeoCronSecretGuard)
export class SeoReportFullScheduleController {
  constructor(private readonly reports: SeoReportFullService) {}

  @Post('reports/full/schedule/drafts')
  schedule() {
    return this.reports.scheduleDrafts();
  }
}
