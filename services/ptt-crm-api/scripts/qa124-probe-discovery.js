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
  const scopes = await pool.query(`
    SELECT upper(trim(g.code)) AS group_code, count(r.id)::int AS n
      FROM crm_service_groups g
      JOIN crm_services s ON s.group_id = g.id AND s.is_active
      LEFT JOIN crm_service_scope_rows r ON r.service_id = s.id
               AND coalesce(nullif(trim(r.feature), ''), '') <> ''
     WHERE g.is_active
     GROUP BY g.code ORDER BY g.code`);
  console.log('scope counts', scopes.rows);
  const phases = await pool.query(`
    SELECT upper(trim(s.code)) AS service_code, ph.code AS phase_code, ph.name AS phase_name
      FROM crm_services s
      JOIN crm_service_items i ON i.service_id = s.id AND i.is_active
      JOIN crm_service_phases ph ON ph.code = i.phase_code
     WHERE s.is_active
     GROUP BY s.code, ph.code, ph.name, ph.seq
     ORDER BY s.code, ph.seq`);
  console.log('phase sample', phases.rows.slice(0, 5));
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});