import { Injectable } from '@nestjs/common';
import { buildGa4Report, Ga4Report } from './seo-ga4-report';
import { SeoGa4ReportRepository } from './seo-ga4-report.repository';
import { parseMonth, previousMonth } from './seo-monthly-report.util';
import { seoGa4ReportEnabled } from './seo-report-flags';

@Injectable()
export class SeoGa4ReportService {
  constructor(private readonly repo: SeoGa4ReportRepository) {}

  /** Same numbers MH05 and the monthly report use. Reads CRM only. */
  async readForCustomer(customerId: string, period: string): Promise<Ga4Report> {
    const month = parseMonth(period);
    if (!seoGa4ReportEnabled()) {
      return buildGa4Report({ flagOn: false, period, channels: [], propertyDays: [], previousPropertySessions: null });
    }
    if (!month) {
      return {
        ...buildGa4Report({ flagOn: true, period, channels: [], propertyDays: [], previousPropertySessions: null }),
        reason: 'Chưa có dữ liệu. Lý do: kỳ không hợp lệ.',
      };
    }
    const previous = previousMonth(month);
    const [channels, propertyDays, previousPropertySessions] = await Promise.all([
      this.repo.channelRows(customerId, month.fromDate, month.toDate),
      this.repo.propertyDays(customerId, month.fromDate, month.toDate),
      this.repo.propertySessions(customerId, previous.fromDate, previous.toDate),
    ]);
    return buildGa4Report({
      flagOn: true,
      period: month.month,
      channels,
      propertyDays,
      previousPropertySessions,
    });
  }
}
