import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AutomationWorkerModule } from './automation-engine/automation-worker.module';
import { resolveWorkerStartup } from './automation-engine/worker-startup';

function loadDotEnvFile(): void {
  const candidates = [join(__dirname, '.env'), join(__dirname, '..', '.env'), join(process.cwd(), '.env'), join(process.cwd(), '..', '..', '.env')];
  const path = candidates.find((item) => existsSync(item));
  if (!path) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || process.env[key]) continue;
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

async function bootstrap(): Promise<void> {
  loadDotEnvFile();
  const startup = resolveWorkerStartup(process.env);
  if (startup.action === 'exit') {
    const stream = startup.code === 0 ? process.stdout : process.stderr;
    stream.write(`${startup.message}\n`);
    process.exit(startup.code);
  }
  process.env.PTT_PROCESS_ROLE = 'automation-worker';
  if (!process.env.PTT_DB_POOL_MAX) process.env.PTT_DB_POOL_MAX = '2';
  const app = await NestFactory.createApplicationContext(AutomationWorkerModule, {
    logger: ['log', 'warn', 'error'],
  });
  app.enableShutdownHooks();
}

void bootstrap().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
