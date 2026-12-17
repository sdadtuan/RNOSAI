import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { applyPricingLibraryImport, sha256Buffer } from '../catalog/catalog-library-import';
import { parsePricingLibraryWorkbook } from '../catalog/catalog-library-xlsx';

function flag(name: string): boolean {
  return process.argv.includes(name);
}

function option(name: string): string | undefined {
  const hit = process.argv.find((arg) => arg.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : undefined;
}

function resolveFile(fileArg: string): string {
  const candidates = [
    resolve(process.cwd(), fileArg),
    resolve(process.cwd(), '../..', fileArg),
    resolve(__dirname, '../../../../..', fileArg),
  ];
  return candidates.find((path) => existsSync(path)) ?? candidates[0];
}

async function main(): Promise<void> {
  const fileArg = option('--file') ?? 'tmp/qa124/excel-review-20261123.xlsx';
  const filePath = resolveFile(fileArg);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }
  const buf = readFileSync(filePath);
  const parsed = await parsePricingLibraryWorkbook(buf);
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const summary = await applyPricingLibraryImport(pool, parsed, {
      dryRun: flag('--dry-run'),
      fileName: fileArg.split(/[/\\]/).pop() || 'library.xlsx',
      fileSha256: sha256Buffer(buf),
      actor: process.env.P13_IMPORT_ACTOR || 'cli',
      libraryVersion: 'qa124-20261123',
    });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});