import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { dbHandleViolations } from './content-planning.static-check';

/**
 * S2-4 lesson: every statement on the content tables runs with app.tenant_id set. This scans every non-spec file in
 * content-planning/ and fails on a raw pool query, on queryWithMetaTenant / withMetaTenantTransaction without
 * alwaysTenant, and on a client.query outside the one tenant transaction helper.
 */
const DIR = __dirname;
const sources = readdirSync(DIR)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'))
  .map((name) => ({ name, text: readFileSync(join(DIR, name), 'utf8') }));

/** Text of the call that starts at `open` (index of its '('), up to the matching ')'. */
function callText(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    if (source[i] === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return source.slice(open);
}

describe('content-planning static check', () => {
  it('finds the module files', () => {
    expect(sources.map((s) => s.name).sort()).toEqual([
      'content-planning.controller.ts',
      'content-planning.module.ts',
      'content-planning.rules.ts',
      'content-planning.service.ts',
      'content-planning.static-check.ts',
    ]);
  });

  it('flags a copied database handle before it can query', () => {
    const bad = `
      class Sample {
        private get db() { return this.pool; }
        async leak() {
          const raw = this.db;
          await raw.query('SELECT * FROM content_pillars');
        }
      }
    `;
    expect(dbHandleViolations('sample.ts', bad).length).toBeGreaterThan(0);
    const good = `
      class Sample {
        private get db() { return this.pool; }
        read() { return queryWithMetaTenant(this.db, 'SELECT 1', [], { alwaysTenant: true }); }
      }
    `;
    expect(dbHandleViolations('sample.ts', good)).toEqual([]);
  });

  it('every content-planning file passes the database-handle check', () => {
    for (const { name, text } of sources) {
      expect({ name, violations: dbHandleViolations(name, text) }).toEqual({ name, violations: [] });
    }
  });

  it('never queries the pool directly', () => {
    for (const { name, text } of sources) {
      expect({ name, raw: /\b(pool|db)\s*\.\s*(query|connect)\s*\(/.test(text.replace(/new Pool\([^)]*\)/g, '')) }).toEqual({
        name,
        raw: false,
      });
      expect(text).not.toMatch(/this\.db\.query\(/);
      expect(text).not.toMatch(/this\.pool\.query\(/);
    }
  });

  it('every queryWithMetaTenant and withMetaTenantTransaction passes alwaysTenant: true', () => {
    let calls = 0;
    for (const { name, text } of sources) {
      const re = /\b(queryWithMetaTenant|withMetaTenantTransaction)\s*(<[^>]*>)?\s*\(/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(text)) !== null) {
        calls += 1;
        const call = callText(text, text.indexOf('(', match.index + match[1].length));
        const viaConstant = /\bTENANT_GUC\b/.test(call);
        const inline = /alwaysTenant:\s*true/.test(call);
        expect({ name, call: call.slice(0, 80), ok: viaConstant || inline }).toEqual({ name, call: call.slice(0, 80), ok: true });
      }
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    const service = sources.find((s) => s.name === 'content-planning.service.ts')!.text;
    expect(service).toMatch(/const TENANT_GUC = \{ alwaysTenant: true \} as const;/);
  });

  it('a transaction client is opened only by the tenant transaction helper, and every client.query gets that client', () => {
    const service = sources.find((s) => s.name === 'content-planning.service.ts')!.text;
    const helperStart = service.indexOf('private write<T>(');
    const helperEnd = service.indexOf('private async assertClient');
    expect(helperStart).toBeGreaterThan(0);
    const helper = service.slice(helperStart, helperEnd);
    expect(helper).toMatch(/withMetaTenantTransaction\(/);
    expect(helper).toMatch(/TENANT_GUC/);
    // The only callback that receives a PoolClient is the one passed to withMetaTenantTransaction in write().
    const outside = service.slice(0, helperStart) + service.slice(helperEnd);
    expect(outside).not.toMatch(/withMetaTenantTransaction\(|pool\.connect\(|\.connect\(\)/);
    // Every method that runs client.query is private and takes `client: PoolClient`, so it can only be reached from write().
    const headers = [...service.matchAll(/\n  ((?:private |async )*(?:get )?[A-Za-z]\w*(?:<T>)?\([^{;]*)\{/g)];
    expect(headers.length).toBeGreaterThan(15);
    // Each client.query sits in a private helper that receives `client: PoolClient`, or in the write callback that
    // withMetaTenantTransaction hands its client to. Public handlers never open a client of their own.
    const clientScopes = [
      ...headers.filter((h) => /^private /.test(h[1]) && /client: PoolClient/.test(h[1])).map((h) => h.index ?? 0),
      ...[...service.matchAll(/async \(client\) => \{/g)].map((m) => m.index ?? 0),
    ].sort((a, b) => a - b);
    const starts = headers.map((h) => h.index ?? 0);
    for (const use of service.matchAll(/\bclient\.query\(/g)) {
      const at = use.index ?? 0;
      const scope = [...clientScopes].reverse().find((s) => s < at);
      const nextMethod = starts.find((s) => s > (scope ?? 0));
      expect({ at, ok: scope !== undefined && (nextMethod === undefined || at < nextMethod) }).toEqual({ at, ok: true });
    }
    headers.forEach((match, index) => {
      const header = match[1];
      const body = service.slice(match.index ?? 0, headers[index + 1]?.index ?? service.length);
      // Public handlers reach the database only through this.read( (queryWithMetaTenant) or this.write(.
      if (/^async \w+\(staff/.test(header)) {
        // listClients has no client to scope, so it calls queryWithMetaTenant itself, always with TENANT_GUC.
        const direct = /withMetaTenantTransaction\(/.test(body)
          || (/queryWithMetaTenant\(/.test(body) && !(header.startsWith('async listClients(') && /TENANT_GUC,\s*\);/.test(body)));
        expect({ header: header.slice(0, 40), direct }).toEqual({ header: header.slice(0, 40), direct: false });
        expect({ header: header.slice(0, 40), gated: /this\.gate\(staff, (true|false)\)/.test(body) }).toEqual({
          header: header.slice(0, 40),
          gated: true,
        });
      }
    });
    for (const { name, text } of sources.filter((s) => s.name !== 'content-planning.service.ts')) {
      expect({ name, clientQuery: /\bclient\.query\(|PoolClient/.test(text) }).toEqual({ name, clientQuery: false });
    }
  });

  it('every SQL string on a content table is filtered by tenant_id', () => {
    const service = sources.find((s) => s.name === 'content-planning.service.ts')!.text;
    const statements = (service.match(/`[^`]*`/g) ?? []).filter((sql) => /\b(FROM|INTO|UPDATE) (content_pillars|content_calendar|content_items)\b/.test(sql));
    expect(statements.length).toBeGreaterThan(10);
    for (const sql of statements) {
      if (/^\s*`?\s*INSERT INTO/.test(sql)) {
        expect(sql).toMatch(/tenant_id/);
      } else {
        expect({ sql: sql.slice(0, 60), ok: /tenant_id = \$1::uuid|c\.tenant_id = \$1::uuid|i\.tenant_id = \$1::uuid/.test(sql) }).toEqual({
          sql: sql.slice(0, 60),
          ok: true,
        });
      }
    }
  });
});
