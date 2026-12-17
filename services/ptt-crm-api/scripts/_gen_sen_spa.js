const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function loadEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
  }
  return env;
}

function stripUrls(value) {
  if (Array.isArray(value)) return value.map(stripUrls);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'data_url' || key === 'access_token' || key === 'refresh_token') continue;
    out[key] = stripUrls(item);
  }
  return out;
}

async function main() {
  const env = loadEnv();
  const base = 'http://127.0.0.1:' + (env.PORT || env.CRM_API_PORT || 3000);
  const loginRes = await fetch(base + '/api/v1/staff/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@local', password: 'admin123' }),
  });
  const loginBody = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok || !loginBody.access_token) {
    fs.writeFileSync(path.join(root, '_spa_gen.json'), JSON.stringify({ step: 'login', status: loginRes.status, error: loginBody.error || loginBody.message || 'login failed' }, null, 2));
    process.exit(1);
  }
  const res = await fetch(base + '/api/v1/leads/900000180/presales/marketing-plan/ai-draft', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + loginBody.access_token,
      'content-type': 'application/json',
    },
    body: '{}',
    signal: AbortSignal.timeout(14 * 60 * 1000),
  });
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch { body = { parse_error: text.slice(0, 400) }; }
  const strategy = body.plan && (body.plan.strategy_framework_json || body.plan.strategy_framework);
  const rawAi = strategy && typeof strategy === 'object' ? strategy.solution_ai : null;
  let sections = null;
  let title = '';
  if (typeof rawAi === 'string') {
    try {
      const packed = JSON.parse(rawAi);
      sections = packed.sections || null;
      title = packed.title || '';
    } catch { sections = null; }
  } else if (rawAi && typeof rawAi === 'object') {
    sections = rawAi.sections || null;
    title = rawAi.title || '';
  }
  let files = [];
  try {
    files = Array.isArray(strategy && strategy.mkt_files) ? strategy.mkt_files : JSON.parse((strategy && strategy.mkt_files) || '[]');
  } catch { files = []; }
  const summary = {
    status: res.status,
    ai: body.ai || null,
    warnings: body.warnings || null,
    proposal: body.proposal || null,
    error: body.error || body.message || null,
    title,
    file_names: files.map((file) => ({ id: file.id, name: file.name, mime: file.mime })),
    sections,
  };
  fs.writeFileSync(path.join(root, '_spa_gen.json'), JSON.stringify(stripUrls(summary), null, 2));
  if (!res.ok) process.exit(1);
}

main().catch((err) => {
  fs.writeFileSync(path.join(root, '_spa_gen.json'), JSON.stringify({ step: 'throw', error: err instanceof Error ? err.message : String(err) }, null, 2));
  process.exit(1);
});