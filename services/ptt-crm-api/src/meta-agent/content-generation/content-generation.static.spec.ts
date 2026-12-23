import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { dbHandleViolations } from './content-generation.static-check';

const DIR = __dirname;
const sources = readdirSync(DIR)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
  .map((name) => ({ name, text: readFileSync(join(DIR, name), 'utf8') }));

describe('content-generation static check', () => {
  it('finds the module files', () => {
    expect(sources.map((s) => s.name).sort()).toEqual([
      'content-generation.controller.ts',
      'content-generation.module.ts',
      'content-generation.rules.ts',
      'content-generation.service.ts',
      'content-generation.static-check.ts',
    ]);
  });

  it('every content-generation file passes the database-handle check', () => {
    for (const { name, text } of sources) {
      expect({ name, violations: dbHandleViolations(name, text) }).toEqual({ name, violations: [] });
    }
  });

  it('does not query a content table from Nest', () => {
    for (const { name, text } of sources) {
      expect({ name, sql: /\b(FROM|INTO|UPDATE)\s+content_/i.test(text) }).toEqual({ name, sql: false });
      expect(text).not.toMatch(/new Pool\(/);
      expect(text).not.toMatch(/queryWithMetaTenant|withMetaTenantTransaction/);
    }
  });
});
