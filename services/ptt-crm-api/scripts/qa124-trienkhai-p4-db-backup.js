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

const TABLES = [
  'crm_impl_projects',
  'crm_impl_project_invites',
  'crm_impl_plans',
  'crm_impl_plan_versions',
  'crm_impl_plan_rows',
  'crm_impl_config',
  'crm_staff',
  'crm_impl_tasks',
  'crm_impl_task_logs',
  'crm_impl_task_submissions',
];

async function main() {
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const outDir = join(__dirname, '..', '..', '..', 'tmp', 'qa124', 'db-backup', `${ts}-trienkhai-p4`);
  mkdirSync(outDir, { recursive: true });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const manifest = [`generated: ${new Date().toISOString()}`, ''];
  for (const table of TABLES) {
    const exists = await pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
      [table],
    );
    if ((exists.rowCount ?? 0) === 0) {
      manifest.push(`${table}\tMISSING`);
      continue;
    }
    const cols = await pool.query(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1
        ORDER BY ordinal_position`,
      [table],
    );
    const ddlLines = cols.rows.map(
      (c) =>
        `  ${c.column_name} ${c.data_type}${c.is_nullable === 'NO' ? ' NOT NULL' : ''}${
          c.column_default ? ` DEFAULT ${c.column_default}` : ''
        }`,
    );
    writeFileSync(
      join(outDir, `${table}.ddl.txt`),
      `-- snapshot columns for ${table}\nCREATE TABLE ${table} (\n${ddlLines.join(',\n')}\n);`,
      'utf8',
    );
    const rows = await pool.query(`SELECT row_to_json(t)::text AS j FROM "${table}" t`);
    writeFileSync(
      join(outDir, `${table}.rows.jsonl`),
      rows.rows.map((r) => r.j).join('\n') + (rows.rows.length ? '\n' : ''),
      'utf8',
    );
    manifest.push(`${table}\t${rows.rows.length}`);
  }
  writeFileSync(join(outDir, 'manifest.tsv'), manifest.join('\n'), 'utf8');
  await pool.end();
  console.log('BACKUP_DIR', outDir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});