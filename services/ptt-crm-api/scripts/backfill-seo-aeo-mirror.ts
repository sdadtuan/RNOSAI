/**
 * Copies existing SEO Agent data (seo_agent_page_metrics, seo_agent_gsc_daily, technical seo_agent_issues)
 * into the seo_aeo tables, with the same mapping as the live mirror.
 *
 *   DATABASE_URL=... npx ts-node --transpile-only scripts/backfill-seo-aeo-mirror.ts --dry-run   (default, SELECT only)
 *   DATABASE_URL=... npx ts-node --transpile-only scripts/backfill-seo-aeo-mirror.ts --apply     (writes, one transaction)
 *
 * Idempotent. Needs deploy/sql/seo_aeo_agent_mirror.sql applied before --apply.
 * Prints counts only, never row data and never the connection string.
 */
import { Pool } from 'pg';
import { formatBackfillReport, runSeoAeoBackfill } from '../src/seo-agent/seo-aeo-backfill.util';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  if (apply && args.includes('--dry-run')) {
    process.stderr.write('Use either --dry-run or --apply, not both.\n');
    process.exit(2);
  }
  const dbUrl = String(process.env.DATABASE_URL || process.env.PTT_DATABASE_URL || '').trim();
  if (!dbUrl) {
    process.stderr.write('DATABASE_URL / PTT_DATABASE_URL missing\n');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: dbUrl, max: 1 });
  const client = await pool.connect();
  try {
    if (apply) await client.query('BEGIN');
    else await client.query('BEGIN READ ONLY');
    const report = await runSeoAeoBackfill(client, { apply });
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    process.stdout.write(`${formatBackfillReport(report)}\n`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'none';
    process.stderr.write(`backfill failed: ${err instanceof Error && !(err as { code?: unknown }).code ? err.message : `pg_code=${code}`}\n`);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

void main();
