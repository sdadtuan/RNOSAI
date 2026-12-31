import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfigService } from '../config/app-config.service';

@Injectable()
export class SeoGa4ReportRepository implements OnModuleDestroy {
  private pool: Pool | null = null;

  constructor(private readonly config: AppConfigService) {}

  private db(): Pool {
    if (!this.pool) this.pool = new Pool({ connectionString: this.config.databaseUrl, max: 2 });
    return this.pool;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool) await this.pool.end();
    this.pool = null;
  }

  async channelRows(customerId: string, fromDate: string, toDate: string): Promise<Array<{
    channel: string; sessions: number; engagedSessions: number; eventCount: number; keyEvents: number;
  }>> {
    const result = await this.db().query(
      `SELECT channel,
              COALESCE(SUM(sessions), 0)::int AS sessions,
              COALESCE(SUM(engaged_sessions), 0)::int AS engaged_sessions,
              COALESCE(SUM(event_count), 0)::int AS event_count,
              COALESCE(SUM(key_events), 0)::float AS key_events
         FROM seo_ga4_channel_daily
        WHERE customer_id = $1::bigint
          AND stat_date >= $2::date
          AND stat_date <= $3::date
        GROUP BY channel`,
      [customerId, fromDate, toDate],
    );
    return result.rows.map((row) => ({
      channel: String(row.channel ?? ''),
      sessions: Number(row.sessions ?? 0),
      engagedSessions: Number(row.engaged_sessions ?? 0),
      eventCount: Number(row.event_count ?? 0),
      keyEvents: Number(row.key_events ?? 0),
    }));
  }

  async propertyDays(customerId: string, fromDate: string, toDate: string): Promise<Array<{
    sessions: number; engagedSessions: number; eventCount: number; keyEvents: number;
  }>> {
    const result = await this.db().query(
      `SELECT sessions, engaged_sessions, event_count, key_events
         FROM seo_ga4_property_daily
        WHERE customer_id = $1::bigint
          AND stat_date >= $2::date
          AND stat_date <= $3::date
        ORDER BY stat_date`,
      [customerId, fromDate, toDate],
    );
    return result.rows.map((row) => ({
      sessions: Number(row.sessions ?? 0),
      engagedSessions: Number(row.engaged_sessions ?? 0),
      eventCount: Number(row.event_count ?? 0),
      keyEvents: Number(row.key_events ?? 0),
    }));
  }

  async propertySessions(customerId: string, fromDate: string, toDate: string): Promise<number | null> {
    const result = await this.db().query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(sessions), 0)::int AS sessions
         FROM seo_ga4_property_daily
        WHERE customer_id = $1::bigint
          AND stat_date >= $2::date
          AND stat_date <= $3::date`,
      [customerId, fromDate, toDate],
    );
    if (!Number(result.rows[0]?.n ?? 0)) return null;
    return Number(result.rows[0]?.sessions ?? 0);
  }
}
