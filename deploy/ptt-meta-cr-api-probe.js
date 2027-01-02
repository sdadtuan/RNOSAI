// Read-only check of the signed path from ptt-crm-api to ptt-meta-cr-api.
// Calls the compiled forwardGd3 on a route that does not exist: 404 not_found means the signature was accepted.
// Usage: node deploy/ptt-meta-cr-api-probe.js < /home/deploy/secrets/ptt-crm-api-gd3.env
'use strict';
const fs = require('fs');
const { randomUUID } = require('crypto');

for (const line of fs.readFileSync(0, 'utf8').split('\n')) {
  const m = /^(PTT_META_GD3_API_(?:SIGNING_KEY|INTERNAL_URL))=(.*)$/.exec(line.trim());
  if (m) process.env[m[1]] = m[2];
}
const dist = process.env.CR_API_PROBE_DIST || '/var/www/rnosai/services/ptt-crm-api/dist';
const { forwardGd3 } = require(`${dist}/meta-agent/meta-gd3-forward.js`);

forwardGd3('GET', '/probe', {}, null, {
  tenant: '00000000-0000-4000-8000-000000000000',
  client: '',
  clientScope: '*',
  actor: 'cr-api-probe',
  kind: 'staff',
  requestId: randomUUID(),
}).then(({ status, body }) => {
  const error = body && body.error;
  const ok = status === 404 && error === 'not_found';
  console.log(`${ok ? 'OK' : 'FAIL'} status=${status} error=${error}`);
  process.exitCode = ok ? 0 : 1;
});
