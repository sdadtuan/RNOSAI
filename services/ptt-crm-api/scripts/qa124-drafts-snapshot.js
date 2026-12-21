const {Pool}=require('pg');(async()=>{const p=new Pool({connectionString:process.env.DATABASE_URL,max:1});
const r=await p.query(`select r.version_id, count(*) n, count(r.assignee_staff_id) a, max(r.updated_at) mx from crm_impl_plan_rows r join crm_impl_plan_versions v on v.id=r.version_id where v.status='draft' group by 1 order by 1`);
console.log(JSON.stringify(r.rows));
await p.end();})().catch(e=>{console.error(e.message);process.exit(1)})