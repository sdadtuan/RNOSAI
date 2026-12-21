'use strict';
const { Pool } = require('pg');
const { readFileSync } = require('fs');
const { join } = require('path');
if (!process.env.DATABASE_URL) {
  const envPath = join(__dirname, '..', '.env');
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^DATABASE_URL=(.+)$/.exec(line.trim());
    if (m) process.env.DATABASE_URL = m[1].trim();
  }
}

const CATEGORY_SEED = [
  { key: 'brand', title: 'Truyền thông thương hiệu', sort: 1, codes: ['BI', 'CS', 'WEB'] },
  { key: 'acquire', title: 'Thu hút khách hàng tiềm năng', sort: 2, codes: ['ADS', 'SEO'] },
  { key: 'nurture', title: 'Nuôi dưỡng & Tạo chuyển đổi', sort: 3, codes: ['EM', 'MAU', 'ZOA'] },
  { key: 'ai', title: 'AI System & Intelligence', sort: 4, codes: ['BOT', 'DSH', 'CRM'] },
  { key: 'produce', title: 'PR, sản xuất & activation', sort: 5, codes: ['TM'] },
];

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query(`
    ALTER TABLE crm_service_groups ADD COLUMN IF NOT EXISTS brief_category_key text;
    ALTER TABLE crm_service_groups ADD COLUMN IF NOT EXISTS brief_category_title text;
    ALTER TABLE crm_service_groups ADD COLUMN IF NOT EXISTS brief_category_sort int`);
  for (const row of CATEGORY_SEED) {
    await pool.query(
      `UPDATE crm_service_groups
          SET brief_category_key = $1,
              brief_category_title = $2,
              brief_category_sort = $3
        WHERE is_active AND upper(trim(code)) = ANY($4::text[])`,
      [row.key, row.title, row.sort, row.codes],
    );
  }
  const groups = await pool.query(
    `SELECT code, brief_category_key, brief_category_title, brief_category_sort
       FROM crm_service_groups WHERE is_active ORDER BY brief_category_sort, sort_order, code`,
  );
  console.log(JSON.stringify(groups.rows, null, 2));
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});