import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { dbHandleViolations } from './content-assets.static-check';

const DIR = __dirname;
const sources = readdirSync(DIR)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
  .map((name) => ({ name, text: readFileSync(join(DIR, name), 'utf8') }));

describe('content-assets static check', () => {
  it('finds the module files', () => {
    expect(sources.map((s) => s.name).sort()).toEqual([
      'content-assets-file.controller.ts',
      'content-assets-file.service.ts',
      'content-assets.controller.ts',
      'content-assets.module.ts',
      'content-assets.rules.ts',
      'content-assets.service.ts',
      'content-assets.sign.ts',
      'content-assets.static-check.ts',
    ]);
  });

  it('every content-assets file passes the database-handle check', () => {
    for (const { name, text } of sources) {
      expect({ name, violations: dbHandleViolations(name, text) }).toEqual({ name, violations: [] });
    }
  });

  it('only the public file service reads an asset row, inside the tenant helper', () => {
    for (const { name, text } of sources) {
      if (name === 'content-assets-file.service.ts') {
        expect(text).toMatch(/withMetaTenantTransaction/);
        expect(text).toMatch(/alwaysTenant: true/);
        expect(text).toMatch(/verifyAssetSignature/);
        continue;
      }
      expect({ name, sql: /\b(FROM|INTO|UPDATE)\s+content_/i.test(text) }).toEqual({ name, sql: false });
      expect(text).not.toMatch(/new Pool\(/);
      expect(text).not.toMatch(/queryWithMetaTenant|withMetaTenantTransaction/);
    }
  });

  it('does not copy a fallback signing key', () => {
    const sign = sources.find((s) => s.name === 'content-assets.sign.ts')?.text ?? '';
    expect(sign).toContain('PTT_META_ASSET_URL_SIGNING_KEY');
    expect(sign).not.toMatch(/fallback|default-key|changeme/i);
  });
});
