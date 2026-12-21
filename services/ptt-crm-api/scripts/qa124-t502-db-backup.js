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

const TABLES = ['crm_impl_plan_versions', 'crm_impl_plan_rows'];

async function main() {
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const outDir = join(__dirname, '..', '..', '..', 'tmp', 'qa124', 'db-backup', `${ts}-t502-plan-staffing`);
  mkdirSync(outDir, { recursive: true });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const manifest = [`generated: ${new Date().toISOString()}`, 'task: t502', ''];
  for (const table of TABLES) {
    const data = await pool.query(`SELECT * FROM ${table} ORDER BY id`);
    const file = join(outDir, `${table}.json`);
    writeFileSync(file, JSON.stringify(data.rows, null, 0));
    manifest.push(`${table}\t${data.rowCount} rows\t${file}`);
  }
  writeFileSync(join(outDir, 'manifest.txt'), manifest.join('\n'));
  console.log('backup:', outDir);
  await pool.end();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});