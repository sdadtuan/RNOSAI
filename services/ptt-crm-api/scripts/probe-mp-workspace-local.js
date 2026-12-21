const { readFileSync } = require('fs');
const { join } = require('path');
const envPath = join(__dirname, '..', '.env');
const env = {};
for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const t = line.trim();
  if (!t || t.startsWith('#')) continue;
  const eq = t.indexOf('=');
  if (eq <= 0) continue;
  let v = t.slice(eq + 1).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  env[t.slice(0, eq).trim()] = v;
}
const key = env.PTT_CRM_INTERNAL_KEY;
if (!key) {
  console.log('NO_INTERNAL_KEY');
  process.exit(2);
}
async function hit(path) {
  const res = await fetch('http://127.0.0.1:3000' + path, {
    headers: { 'x-ptt-internal-key': key },
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text.slice(0, 200); }
  return { path, status: res.status, body };
}
(async () => {
  const list = await hit('/api/crm/marketing-plans?kind=official');
  const plans = list.body && list.body.plans ? list.body.plans : [];
  console.log('LIST', list.status, 'count', plans.length);
  if (plans[0]) {
    const p = plans[0];
    console.log('LIST_ROW', JSON.stringify({
      id: p.id, plan_kind: p.plan_kind, lead_id: p.lead_id, lead_name: p.lead_name,
      am_name: p.am_name, mp_workflow_status: p.mp_workflow_status,
      mp_workflow_label: p.mp_workflow_label, sections_done: p.sections_done,
      sections_total: p.sections_total, name: String(p.name||'').slice(0,80),
    }));
  }
  const id = plans[0] ? plans[0].id : 71;
  const detail = await hit('/api/crm/marketing-plans/' + id);
  const ws = detail.body && detail.body.workspace;
  console.log('DETAIL', detail.status, 'kind', detail.body && detail.body.plan_kind, 'has_workspace', Boolean(ws));
  if (ws) {
    console.log('WS', JSON.stringify({
      workflow_status: ws.workflow_status,
      workflow_label: ws.workflow_label,
      section_keys: ws.sections ? Object.keys(ws.sections) : [],
      missing: (ws.missing||[]).length,
      inherited_lead: ws.inherited && ws.inherited.lead_name,
      links_content: ws.section_links && ws.section_links.content,
    }));
  }
  const gate = await hit('/api/crm/marketing-plans/for-lead/900000187');
  console.log('GATE', gate.status, JSON.stringify(gate.body));
  const lib = await hit('/api/crm/marketing-plans/library-items');
  const groups = lib.body && lib.body.groups ? lib.body.groups.length : null;
  const items = lib.body && lib.body.items ? lib.body.items.length : null;
  console.log('LIB', lib.status, 'groups', groups, 'items', items);
  const prelim = await hit('/api/crm/marketing-plans?kind=preliminary');
  console.log('PRELIM', prelim.status, 'count', prelim.body && prelim.body.plans && prelim.body.plans.length);
})().catch((e) => { console.error(e); process.exit(1); });
