import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { dbHandleViolations } from './content-ca1-auto.static-check';

const DIR = __dirname;
const sources = readdirSync(DIR)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
  .map((name) => ({ name, text: readFileSync(join(DIR, name), 'utf8') }));

describe('content-ca1-auto static check', () => {
  it('finds the module files', () => {
    expect(sources.map((s) => s.name).sort()).toEqual([
      'content-ca1-auto.controller.ts',
      'content-ca1-auto.module.ts',
      'content-ca1-auto.rules.ts',
      'content-ca1-auto.service.ts',
      'content-ca1-auto.static-check.ts',
    ]);
  });

  it('every content-ca1-auto file passes the database-handle check', () => {
    for (const { name, text } of sources) {
      expect({ name, violations: dbHandleViolations(name, text) }).toEqual({ name, violations: [] });
    }
  });

  it('does not query a content table or decrypt a token from Nest', () => {
    for (const { name, text } of sources) {
      expect({
        name,
        sql: /\b(FROM|INTO|UPDATE)\s+(content_|meta_connections|publish_targets|publish_jobs)/i.test(text),
      }).toEqual({ name, sql: false });
      expect(text).not.toMatch(/new Pool\(/);
      expect(text).not.toMatch(/queryWithMetaTenant|withMetaTenantTransaction/);
      expect(text).not.toMatch(/decrypt_token|token_encrypted|page_token_encrypted/);
    }
  });
});
