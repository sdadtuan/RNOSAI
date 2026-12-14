import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException, ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { SeoAgentRepository } from './seo-agent.repository';

const SOURCE = readFileSync(join(__dirname, 'seo-agent.repository.ts'), 'utf8');

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');

(pgliteReady ? describe : describe.skip)('existing client lookup', () => {
  let repo: SeoAgentRepository;
  let count: () => Promise<number>;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.exec(`
      CREATE TABLE clients (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
      );
    `);
    await pg.query(
      `INSERT INTO clients (id, code, name) VALUES
         ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'ptt', 'PTT'),
         ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'ptt', 'PTT khác'),
         ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'spa', 'Spa')`,
    );
    const query = async (text: string, values?: unknown[]) => {
      const result = await pg.query<Record<string, unknown>>(text, values as never[]);
      return { rows: result.rows };
    };
    repo = new SeoAgentRepository({ databaseUrl: 'postgres://unused' } as AppConfigService);
    repo.useQueryExecutor({ query });
    count = async () => {
      const result = await pg.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM clients');
      return Number(result.rows[0].n);
    };
  }, 60_000);

  it('does not insert into clients', () => {
    expect(SOURCE).not.toMatch(/INSERT INTO clients/i);
  });

  it('resolves an exact code and leaves the table unchanged', async () => {
    const before = await count();
    await expect(repo.resolveExistingClient('spa')).resolves.toBe('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    expect(await count()).toBe(before);
  });

  it('returns 422 when the code does not exist', async () => {
    const before = await count();
    await expect(repo.resolveExistingClient('khong-co')).rejects.toMatchObject({ status: 422 });
    expect(await count()).toBe(before);
  });

  it('returns 409 when the exact code matches more than one row', async () => {
    const before = await count();
    await expect(repo.resolveExistingClient('ptt')).rejects.toMatchObject({ status: 409 });
    expect(await count()).toBe(before);
  });

  it('returns 400 for a uuid lookalike and does not cast it', async () => {
    const before = await count();
    await expect(repo.resolveExistingClient('12345678-1234-1234-1234-123456789abc')).rejects.toMatchObject({
      status: 400,
    });
    expect(await count()).toBe(before);
  });

  it('returns 422 for a well-formed uuid that is not in clients', async () => {
    await expect(repo.resolveExistingClient('dddddddd-dddd-4ddd-8ddd-dddddddddddd')).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });
});
