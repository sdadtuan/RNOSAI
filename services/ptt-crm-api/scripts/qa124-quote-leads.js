const {Pool}=require('pg');(async()=>{const p=new Pool({connectionString:process.env.DATABASE_URL,max:1});
const r=await p.query(`select lead_id, id, jsonb_typeof(quote_sheet) t, length(quote_sheet::text) len from crm_lead_presales where quote_sheet is not null order by updated_at desc limit 12`);
console.log(JSON.stringify(r.rows));
await p.end();})().catch(e=>{console.error(e.message);process.exit(1)})