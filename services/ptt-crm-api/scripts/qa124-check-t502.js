const {Pool}=require('pg');(async()=>{const p=new Pool({connectionString:process.env.DATABASE_URL,max:1});
const r=await p.query(`select r.id, r.item_code, r.assignee_staff_id, r.deadline, r.deadline_at, r.due_locked, r.planned_hours, r.qty, r.predecessor_row_ids, r.notes, r.acceptance_criteria, r.created_at from crm_impl_plan_rows r where r.version_id=11 order by r.sort_order`);
for(const x of r.rows) console.log(JSON.stringify(x));
await p.end();})().catch(e=>{console.error(e.message);process.exit(1)})