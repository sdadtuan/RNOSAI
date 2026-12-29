import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { PortalMetaInsightsRepository } from '../agency/portal-meta-insights.repository';
import { LeadsWriteService } from '../leads/leads-write.service';
import { PgLeadsWriteRepository } from '../leads/pg-leads-write.repository';
import { extractLeadUtm } from './utm-capture.util';
import { legacyRowToNormalizedLead } from './webhook-lead.mapper';
import { preparedLeadToCreateBody } from './webhook-nest-ingest.util';

const TENANT_A = 'a4000000-0000-4000-8000-00000000000a';
const CLIENT_A = 'a4000000-0000-4000-8000-0000000000ca';
const ROOT = resolve(__dirname, '../../../..');
const C18 = resolve(ROOT, 'docs/specs/2026-12-15-meta-agent-gd2-utm.sql');
const UP = resolve(ROOT, 'docs/specs/2027-01-02-meta-agent-gd4-4a-crm-attribution.sql');

function testUrl(): string | null {
  const url = (process.env.PTT_META_GD4_4A_TEST_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const db = parsed.pathname.replace(/^\//, '');
    const port = parsed.port || '5432';
    if (!db.includes('test') || port === '5432' || port === '5433') return null;
    return url;
  } catch {
    return null;
  }
}

const url = testUrl();
const describeDb = url ? describe : describe.skip;

describeDb('GĐ4 4A Nest DB paths', () => {
  let pool: Pool;
  let repo: PgLeadsWriteRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url as string });
    const mig = await pool.query(`SELECT version FROM schema_migrations WHERE version IN ('c18-utm', 'gd4-4a-crm-attr')`);
    const versions = new Set(mig.rows.map((row: { version: string }) => row.version));
    if (!versions.has('c18-utm')) {
      await pool.query(readFileSync(C18, 'utf8'));
    }
    if (!versions.has('gd4-4a-crm-attr')) {
      await pool.query(readFileSync(UP, 'utf8'));
    }
    const ready = await pool.query(`SELECT version FROM schema_migrations WHERE version = 'gd4-4a-crm-attr'`);
    if (!ready.rowCount) {
      throw new Error('gd4-4a-crm-attr migration is required');
    }
    await pool.query(
      `INSERT INTO tenants (id, name) VALUES ($1::uuid, 'GD4 Nest A') ON CONFLICT (id) DO NOTHING`,
      [TENANT_A],
    );
    await pool.query(
      `INSERT INTO clients (id, tenant_id, code, name)
       VALUES ($1::uuid, $2::uuid, 'GD4NA', 'Nest Client A')
       ON CONFLICT (id) DO NOTHING`,
      [CLIENT_A, TENANT_A],
    );
    repo = new PgLeadsWriteRepository({
      databaseUrl: url,
      leadsCreateIdMode: 'staging',
    } as never);
  });

  afterAll(async () => {
    await repo.onModuleDestroy();
    await pool.end();
  });

  function writer(): {
    writeLeadUtmBestEffort: (id: number, body: unknown, dup: boolean) => Promise<void>;
  } {
    const svc = Object.create(LeadsWriteService.prototype) as {
      writeRepo: PgLeadsWriteRepository;
      notifyLogger: { warn: () => void };
      writeLeadUtmBestEffort: (id: number, body: unknown, dup: boolean) => Promise<void>;
    };
    svc.writeRepo = repo;
    svc.notifyLogger = { warn: () => undefined };
    return svc;
  }

  it('writes UTM columns through Nest createLead only when C18 is on', async () => {
    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '0';
    const offLead = await repo.createLead({
      full_name: 'Nest Off',
      phone: '0901222001',
      email: 'nest-off@example.com',
      source: 'website',
      channel: 'website',
      client_id: CLIENT_A,
    } as never);
    await writer().writeLeadUtmBestEffort(
      offLead.id,
      {
        full_name: 'Nest Off',
        meta: { utm: { utm_source: 'meta', utm_campaign: 'Spring', utm_content: '11', fbclid: 'nest-off' } },
      },
      false,
    );
    const offRow = await pool.query('SELECT utm_source, utm_campaign FROM crm_leads WHERE sqlite_lead_id = $1', [offLead.id]);
    expect(offRow.rows[0].utm_source).toBeNull();
    expect(offRow.rows[0].utm_campaign).toBeNull();

    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '1';
    const mapped = legacyRowToNormalizedLead(
      {
        full_name: 'Nest On',
        phone: '0901222002',
        email: 'nest-on@example.com',
        utm_source: 'fb',
        utm_medium: 'cpc',
        utm_campaign: 'Spring',
        utm_content: '321',
        utm_term: '654',
        meta: { landing_url: 'https://landing.example/x?campaign_id=33001&ad_id=12001&adset_id=23001' },
      },
      CLIENT_A,
      'meta',
    );
    const onBody = preparedLeadToCreateBody(mapped);
    const onLead = await repo.createLead(onBody as never);
    await writer().writeLeadUtmBestEffort(onLead.id, onBody, false);
    const onRow = await pool.query(
      `SELECT utm_source, utm_medium, utm_campaign, utm_content, utm_term, meta_campaign_id, meta_ad_id, meta_adset_id
         FROM crm_leads WHERE sqlite_lead_id = $1`,
      [onLead.id],
    );
    expect(onRow.rows[0].utm_source).toBe('fb');
    expect(onRow.rows[0].utm_medium).toBe('cpc');
    expect(onRow.rows[0].utm_campaign).toBe('Spring');
    expect(onRow.rows[0].utm_content).toBe('321');
    expect(onRow.rows[0].utm_term).toBe('654');
    expect(onRow.rows[0].meta_campaign_id).toBe('33001');
    expect(onRow.rows[0].meta_ad_id).toBe('321');
    expect(onRow.rows[0].meta_adset_id).toBe('654');

    const urlMapped = legacyRowToNormalizedLead(
      {
        full_name: 'Nest Url',
        phone: '0901222003',
        email: 'nest-url@example.com',
        utm_campaign: 'Spring',
        meta: { landing_url: 'https://landing.example/x?campaign_id=33001&ad_id=12001&adset_id=23001' },
      },
      CLIENT_A,
      'meta',
    );
    const urlBody = preparedLeadToCreateBody(urlMapped);
    urlBody.campaign_id = 'Spring';
    const urlLead = await repo.createLead(urlBody as never);
    await writer().writeLeadUtmBestEffort(urlLead.id, urlBody, false);
    const urlRow = await pool.query(
      `SELECT utm_campaign, meta_campaign_id, meta_ad_id, meta_adset_id
         FROM crm_leads WHERE sqlite_lead_id = $1`,
      [urlLead.id],
    );
    expect(urlRow.rows[0].utm_campaign).toBe('Spring');
    expect(urlRow.rows[0].meta_campaign_id).toBe('33001');
    expect(urlRow.rows[0].meta_ad_id).toBe('12001');
    expect(urlRow.rows[0].meta_adset_id).toBe('23001');

    await writer().writeLeadUtmBestEffort(onLead.id, { ...onBody, utm_campaign: 'Other' }, true);
    const dupRow = await pool.query('SELECT utm_campaign FROM crm_leads WHERE sqlite_lead_id = $1', [onLead.id]);
    expect(dupRow.rows[0].utm_campaign).toBe('Spring');

    expect(extractLeadUtm({ utm_content: 'lead@example.com', utm_source: 'META' }).utm_content).toBeNull();
    process.env.PTT_META_AGENT_UTM_CAPTURE_ENABLED = '0';
  });

  it('upsertInsightRow writes platform value and keeps CRM conversion_value when split is on', async () => {
    await pool.query(
      `INSERT INTO daily_performance (
          client_id, tenant_id, channel, external_campaign_id, external_campaign_name,
          performance_date, spend, conversions, conversion_value
        ) VALUES ($1::uuid, $2::uuid, 'meta', 'camp-portal', 'Portal', '2026-12-03', 10, 2, 55)
        ON CONFLICT DO NOTHING`,
      [CLIENT_A, TENANT_A],
    );
    await pool.query(
      `UPDATE daily_performance SET conversion_value = 55, conversions = 2
        WHERE client_id = $1::uuid AND external_campaign_id = 'camp-portal'`,
      [CLIENT_A],
    );

    const insights = new PortalMetaInsightsRepository({ databaseUrl: url } as never);
    const insightRow = {
      external_campaign_id: 'camp-portal',
      external_campaign_name: 'Portal',
      external_adset_id: '',
      external_adset_name: null,
      external_ad_id: '',
      external_ad_name: null,
      insight_level: 'campaign',
      performance_date: '2026-12-03',
      spend: 10,
      impressions: 1,
      clicks: 1,
      inline_link_clicks: 1,
      reach: null,
      frequency: null,
      cpc: null,
      cpm: null,
      ctr: null,
      leads_platform: 0,
      conversions: 9,
      conversion_value: 99,
      raw_insights: {},
    };

    process.env.PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED = '1';
    await insights.upsertInsightRow(CLIENT_A, '123', insightRow as never);
    const splitRow = await pool.query(
      `SELECT conversion_value, conversion_value_platform FROM daily_performance
        WHERE client_id = $1::uuid AND external_campaign_id = 'camp-portal'`,
      [CLIENT_A],
    );
    expect(Number(splitRow.rows[0].conversion_value)).toBe(55);
    expect(Number(splitRow.rows[0].conversion_value_platform)).toBe(99);

    process.env.PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED = '0';
    await pool.query(
      `ALTER TABLE daily_performance ALTER COLUMN tenant_id SET DEFAULT 'a4000000-0000-4000-8000-00000000000a'::uuid`,
    );
    await insights.upsertInsightRow(CLIENT_A, '123', { ...insightRow, conversion_value: 12, conversions: 1 } as never);
    await pool.query(`ALTER TABLE daily_performance ALTER COLUMN tenant_id DROP DEFAULT`);
    const offInsight = await pool.query(
      `SELECT conversion_value FROM daily_performance
        WHERE client_id = $1::uuid AND external_campaign_id = 'camp-portal'`,
      [CLIENT_A],
    );
    expect(Number(offInsight.rows[0].conversion_value)).toBe(12);
    await insights.onModuleDestroy();
  });
});
