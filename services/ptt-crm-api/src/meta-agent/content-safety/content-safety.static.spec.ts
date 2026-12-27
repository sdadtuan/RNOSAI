import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { dbHandleViolations } from './content-safety.static-check';

const DIR = __dirname;
const sources = readdirSync(DIR)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
  .map((name) => ({ name, text: readFileSync(join(DIR, name), 'utf8') }));

describe('content-safety static check', () => {
  it('finds the module files', () => {
    expect(sources.map((s) => s.name).sort()).toEqual([
      'content-safety.controller.ts',
      'content-safety.module.ts',
      'content-safety.rules.ts',
      'content-safety.service.ts',
      'content-safety.static-check.ts',
    ]);
  });

  it('every content-safety file passes the database-handle check', () => {
    for (const { name, text } of sources) {
      expect({ name, violations: dbHandleViolations(name, text) }).toEqual({ name, violations: [] });
    }
  });

  it('does not query a content table or decrypt a token from Nest', () => {
    for (const { name, text } of sources) {
      expect({
        name,
        sql: /\b(FROM|INTO|UPDATE)\s+(content_|meta_connections|publish_targets|publish_jobs|publish_attempts|meta_kill_switches|meta_circuit_breakers)/i.test(text),
      }).toEqual({ name, sql: false });
      expect(text).not.toMatch(/new Pool\(/);
      expect(text).not.toMatch(/queryWithMetaTenant|withMetaTenantTransaction/);
      expect(text).not.toMatch(/decrypt_token|token_encrypted|page_token_encrypted/);
    }
  });
});
