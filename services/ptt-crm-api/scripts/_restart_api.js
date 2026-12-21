const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const env = { ...process.env };
const envFile = path.join(root, '.env');
for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) continue;
  const eq = trimmed.indexOf('=');
  if (eq <= 0) continue;
  const key = trimmed.slice(0, eq).trim();
  let value = trimmed.slice(eq + 1).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  env[key] = value;
}

const node = path.resolve(root, '../../.tools/node-v22.12.0-win-x64/node.exe');
const out = fs.openSync(path.join(root, '_api_agent_restart.log'), 'a');
const err = fs.openSync(path.join(root, '_api_agent_restart.log.err'), 'a');
const child = spawn(node, ['dist/main.js'], {
  cwd: root,
  env,
  detached: true,
  stdio: ['ignore', out, err],
  windowsHide: true,
});
child.unref();
process.stdout.write(String(child.pid));
