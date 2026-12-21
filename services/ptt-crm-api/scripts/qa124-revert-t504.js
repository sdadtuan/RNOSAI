const {Pool}=require('pg');const fs=require('fs');(async()=>{const p=new Pool({connectionString:process.env.DATABASE_URL,max:1});
const before=await p.query(`select * from crm_impl_plan_rows where version_id=11 order by sort_order`);
fs.writeFileSync('D:/CURSOR PROJECT/RNOSAI-main/tmp/qa124/db-backup/t504-v11-rows-before-revert.json', JSON.stringify(before.rows,null,1));
const u=await p.query(`update crm_impl_plan_rows set assignee_staff_id=null where version_id=11 and id in (107,108,109,110) and updated_at >= '2026-11-24T07:36:00Z'`);
console.log('reverted rows', u.rowCount);
const a=await p.query(`select count(assignee_staff_id) a, count(*) n from crm_impl_plan_rows where version_id=11`);console.log(JSON.stringify(a.rows[0]));
await p.end();})().catch(e=>{console.error(e.message);process.exit(1)})