import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { PortalMetaInsightsService } from '../src/agency/portal-meta-insights.service';
import { assertLocalDatabaseUrl, addDays, isoDateOnly } from '../src/agency/portal-meta-insights.util';

function loadDotEnvFile(): void {
  const path = join(__dirname, '..', '.env');
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim();
    if (process.env[key]) continue;
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

loadDotEnvFile();

function parseArgs(argv: string[]): { account: string; client: string; days: number } {
  let account = '';
  let client = '';
  let days = 90;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--account' && argv[i + 1]) account = argv[++i];
    else if (argv[i] === '--client' && argv[i + 1]) client = argv[++i];
    else if (argv[i] === '--days' && argv[i + 1]) days = Number(argv[++i]) || 90;
  }
  if (!account || !client) {
    throw new Error('usage: sync-portal-meta-insights-local.ts --account <id> --client <uuid> [--days 90]');
  }
  return { account, client, days };
}

async function main() {
  const dbUrl = process.env.DATABASE_URL ?? '';
  if (!dbUrl) {
    process.stderr.write('DATABASE_URL missing\n');
    process.exit(1);
  }
  assertLocalDatabaseUrl(dbUrl);

  const { account, client, days } = parseArgs(process.argv);
  const until = isoDateOnly(new Date());
  const since = addDays(until, -(days - 1));

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'log'] });
  try {
    const svc = app.get(PortalMetaInsightsService);
    const out = await svc.syncAccount(client, account, { since, until });
    process.stdout.write(
      JSON.stringify(
        {
          ok: out.ok,
          account_id: out.account_id,
          since: out.since,
          until: out.until,
          rows: out.rows,
          last_synced_at: out.last_synced_at,
          error: out.error ?? null,
        },
        null,
        2,
      ) + '\n',
    );
    process.exitCode = out.ok ? 0 : 1;
  } finally {
    await app.close();
  }
}

void main().catch((err) => {
  process.stderr.write(String(err instanceof Error ? err.message : err) + '\n');
  process.exit(1);
});
