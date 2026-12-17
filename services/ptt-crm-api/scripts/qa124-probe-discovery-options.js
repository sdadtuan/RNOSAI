'use strict';
const { Pool } = require('pg');
const { readFileSync } = require('fs');
const { join } = require('path');
if (!process.env.DATABASE_URL) {
  for (const line of readFileSync(join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^DATABASE_URL=(.+)$/.exec(line.trim());
    if (m) process.env.DATABASE_URL = m[1].trim();
  }
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
(async () => {
  const g = await pool.query(`
    SELECT count(DISTINCT brief_category_key) AS cats,
           count(*) AS services
      FROM crm_service_groups WHERE is_active`);
  const em = await pool.query(`
    SELECT g.code,
           (SELECT count(*) FROM crm_service_scope_rows r
             JOIN crm_services s ON s.id=r.service_id
            WHERE s.group_id=g.id AND coalesce(nullif(trim(r.feature),''),'')<>'') AS scopes,
           (SELECT count(DISTINCT ph.code) FROM crm_service_items i
             JOIN crm_services s ON s.id=i.service_id AND s.is_active
             JOIN crm_service_phases ph ON ph.code=i.phase_code
            WHERE s.group_id=g.id AND i.is_active) AS phases
      FROM crm_service_groups g WHERE g.code IN ('EM','TM','ZOA')`);
  console.log('categories', g.rows[0]);
  console.log('fallback groups', em.rows);
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});