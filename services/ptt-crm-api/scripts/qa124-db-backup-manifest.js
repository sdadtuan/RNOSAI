'use strict';
const { Pool } = require('pg');
const { mkdirSync, writeFileSync, readFileSync } = require('fs');
const { join } = require('path');
if (!process.env.DATABASE_URL) {
  const envPath = join(__dirname, '..', '.env');
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^DATABASE_URL=(.+)$/.exec(line.trim());
    if (m) process.env.DATABASE_URL = m[1].trim();
  }
}

async function main() {
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const outDir = join(__dirname, '..', '..', '..', 'tmp', 'qa124', 'db-backup', ts);
  mkdirSync(outDir, { recursive: true });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const tables = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );
  const lines = [`-- logical row counts`, `generated: ${new Date().toISOString()}`, ''];
  for (const { tablename } of tables.rows) {
    const count = await pool.query(`SELECT count(*)::int AS n FROM "${tablename}"`);
    lines.push(`${tablename}\t${count.rows[0]?.n ?? 0}`);
  }
  writeFileSync(join(outDir, 'table-row-counts.tsv'), lines.join('\n'), 'utf8');
  await pool.end();
  console.log('BACKUP_MANIFEST', outDir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});