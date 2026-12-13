import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { AutomationEngineController } from './automation-engine.controller';
import { AutomationEngineRepository } from './automation-engine.repository';
import { AutomationWorkflowsRepository } from '../automation-workflows/automation-workflows.repository';
import { evaluateBudget, statusAfterBudget, type BudgetCap, type BudgetProvider } from './budget-guard.util';

const SQL_ROOT = join(__dirname, '../../../../deploy/sql');
const REPO_ROOTS = [
  join(__dirname),
  join(__dirname, '../seo-agent'),
  join(__dirname, '../automation-workflows'),
];

const PREREQ = `
CREATE TABLE crm_customers (
  id BIGINT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE automation_workflows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID,
  name VARCHAR(255) NOT NULL,
  trigger_type VARCHAR(32) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  version INT NOT NULL DEFAULT 1,
  definition_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE automation_workflow_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES automation_workflows (id) ON DELETE CASCADE,
  node_key VARCHAR(64) NOT NULL,
  node_type VARCHAR(32) NOT NULL
    CHECK (node_type IN ('trigger', 'condition', 'delay', 'approval')),
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  next_node_key VARCHAR(64),
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, node_key)
);
CREATE TABLE automation_workflow_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES automation_workflows (id) ON DELETE CASCADE,
  client_id UUID,
  entity_type VARCHAR(32),
  entity_id TEXT,
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'waiting', 'succeeded', 'failed', 'cancelled')),
  idempotency_key VARCHAR(128),
  current_node_key VARCHAR(64),
  context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  started_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

type Queryable = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
  exec: (sql: string) => Promise<unknown>;
  close: () => Promise<void>;
  connect: () => Promise<{ query: Queryable['query']; release: () => void }>;
};

function dualCasts(source: string): string[] {
  const problems: string[] = [];
  const queries = source.match(/`(?:\\`|[^`])*`/gs) ?? [];
  for (const query of queries) {
    if (!query.includes('SELECT') && !query.includes('INSERT') && !query.includes('UPDATE') && !query.includes('WHERE')) {
      continue;
    }
    const casts = new Map<string, Set<string>>();
    for (const match of query.matchAll(/\$(\d+)::([a-z0-9_[\]]+)/gi)) {
      const types = casts.get(match[1]) ?? new Set<string>();
      types.add(match[2].toLowerCase());
      casts.set(match[1], types);
    }
    for (const [param, types] of casts) {
      if (types.size > 1) problems.push(`$${param} cast as ${[...types].join(' and ')}`);
    }
  }
  return problems;
}

function mapCap(row: Record<string, unknown>): BudgetCap {
  const daily = row.daily_cap_usd;
  const monthly = row.monthly_cap_usd;
  return {
    scope: String(row.scope) as BudgetCap['scope'],
    scopeId: row.scope_id == null || row.scope_id === '' ? null : String(row.scope_id),
    provider: String(row.provider) as BudgetProvider,
    dailyCapUsd: daily == null ? null : Number(daily),
    monthlyCapUsd: monthly == null ? null : Number(monthly),
    active: row.active !== false,
  };
}

describe('automation SQL parameter casts', () => {
  it('does not reuse one parameter as two Postgres types', () => {
    const failures: string[] = [];
    for (const dir of REPO_ROOTS) {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.ts') || name.endsWith('.spec.ts')) continue;
        const source = readFileSync(join(dir, name), 'utf8');
        for (const problem of dualCasts(source)) failures.push(`${name}: ${problem}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

const pgliteReady = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ').includes('--experimental-vm-modules');

(pgliteReady ? describe : describe.skip)('automation budget SQL on Postgres', () => {
  let db: Queryable;
  let engine: AutomationEngineRepository;
  let workflows: AutomationWorkflowsRepository;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    db = {
      query: async (text, values) => {
        const result = await pg.query<Record<string, unknown>>(text, values as never[]);
        return { rows: result.rows, rowCount: result.rows.length };
      },
      exec: (sql) => pg.exec(sql),
      close: () => pg.close(),
      connect: async () => ({
        query: async (text, values) => {
          const result = await pg.query<Record<string, unknown>>(text, values as never[]);
          return { rows: result.rows, rowCount: result.rows.length };
        },
        release: () => undefined,
      }),
    };
    await db.exec(PREREQ);
    await db.exec(readFileSync(join(SQL_ROOT, 'automation-engine-w1.sql'), 'utf8'));
    await db.exec(readFileSync(join(SQL_ROOT, 'seo-agent.sql'), 'utf8'));
    const config = { databaseUrl: 'postgres://unused' } as AppConfigService;
    engine = new AutomationEngineRepository(config);
    engine.useQueryExecutor(db);
    workflows = new AutomationWorkflowsRepository(config);
    workflows.useQueryExecutor(db);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('rejects the old spend query that casts one parameter as bigint and uuid', async () => {
    await expect(
      db.query(
        `SELECT 1
           FROM automation_cost_ledger
          WHERE (
            $2 = 'global'
            OR ($2 = 'customer' AND customer_id = $3::bigint)
            OR ($2 = 'project' AND project_id = $3::uuid)
          )`,
        ['all', 'global', null],
      ),
    ).rejects.toMatchObject({ code: '42846' });
  });

  it('sums spend for global, customer and project without a cast error', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111';
    await engine.insertCost({
      executionId: null as unknown as string,
      nodeKey: 'n1',
      provider: 'openai',
      costUsd: 1.5,
      customerId: '42',
      projectId,
    });
    await engine.insertCost({
      executionId: null as unknown as string,
      nodeKey: 'n2',
      provider: 'gemini',
      costUsd: 0.5,
      customerId: '7',
      projectId: null,
    });

    const global = await engine.spend('global', null, 'all');
    expect(global.dailyUsd).toBeCloseTo(2);
    expect(global.monthlyUsd).toBeCloseTo(2);

    const customer = await engine.spend('customer', '42', 'openai');
    expect(customer.dailyUsd).toBeCloseTo(1.5);
    expect((await engine.spend('customer', '7', 'all')).dailyUsd).toBeCloseTo(0.5);
    expect((await engine.spend('project', projectId, 'all')).dailyUsd).toBeCloseTo(1.5);
    expect((await engine.spend('project', '22222222-2222-4222-8222-222222222222', 'all')).dailyUsd).toBe(0);
  });

  it('blocks an unconfigured paid cap and lets GET/PUT persist a real cap', async () => {
    const open = evaluateBudget({
      provider: 'openai',
      costUsd: 0.01,
      customerId: null,
      projectId: null,
      caps: (await engine.listCaps()).map(mapCap),
      spend: {
        global: await engine.spend('global', null, 'openai'),
        customer: null,
        project: null,
      },
    });
    expect(open).toEqual({ allow: false, reason: 'unconfigured', tier: 'global' });
    expect(statusAfterBudget(open)).toBe('waiting_budget');

    const free = evaluateBudget({
      provider: 'gsc',
      costUsd: 0,
      customerId: '42',
      projectId: null,
      caps: [],
      spend: { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: { dailyUsd: 0, monthlyUsd: 0 }, project: null },
    });
    expect(statusAfterBudget(free)).toBe('ok');

    const staffAuth = {
      me: jest.fn(),
      hasCap: jest.fn().mockReturnValue(false),
      isSuperAdminPosition: (code: string | null | undefined) => String(code ?? '') === 'super-admin',
    };
    const controller = new AutomationEngineController(
      engine,
      staffAuth as never,
      {} as never,
      { logChange: jest.fn().mockResolvedValue(undefined) } as never,
    );
    const req = (position: string) => {
      staffAuth.me.mockResolvedValue({ position_code: position, email: `${position}@ptt.test`, caps: [] });
      return { staffAuthVia: 'jwt' as const, staffUser: { sub: 'u1', email: `${position}@ptt.test` } };
    };

    const viewed = await controller.budget(req('super-admin') as never);
    expect(viewed.errors).toEqual([]);
    expect(viewed.data.can_edit).toBe(false);
    expect(viewed.data.approval_ttl_hours).toBe(48);
    expect(viewed.data.spend.dailyUsd).toBeGreaterThan(0);
    staffAuth.hasCap.mockReturnValue(true);
    await expect(controller.budget(req('admin') as never)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.budget(req('mkt-01') as never)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.saveBudget(req('super-admin') as never, {
        caps: [{ scope: 'global', provider: 'all', daily_cap_usd: 10, monthly_cap_usd: 100 }],
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.saveBudget(req('ceo') as never, {
        caps: [{ scope: 'global', provider: 'openai', daily_cap_usd: -1, monthly_cap_usd: 1 }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.saveBudget(req('mkl') as never, { hosts: ['127.0.0.1'], approval_ttl_hours: 48 }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const saved = await controller.saveBudget(req('mkl') as never, {
      caps: [
        { scope: 'global', provider: 'all', daily_cap_usd: 10, monthly_cap_usd: 100 },
        { scope: 'customer', scope_id: '42', provider: 'openai', daily_cap_usd: 3, monthly_cap_usd: 20 },
      ],
      hosts: ['hooks.example.com'],
      approval_ttl_hours: 48,
    });
    expect(saved.data.can_edit).toBe(true);
    expect(saved.data.hosts).toEqual(['hooks.example.com']);
    expect(saved.data.approval_ttl_hours).toBe(48);
    const globalCap = saved.data.caps.find((row) => row.scope === 'global' && row.provider === 'all');
    expect(Number(globalCap?.daily_cap_usd)).toBe(10);

    const allowed = evaluateBudget({
      provider: 'gemini',
      costUsd: 0.2,
      customerId: null,
      projectId: null,
      caps: saved.data.caps.map((row) => mapCap(row as Record<string, unknown>)),
      spend: { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: null, project: null },
    });
    expect(allowed.allow).toBe(true);

    const missingDaily = evaluateBudget({
      provider: 'openai',
      costUsd: 0.01,
      customerId: null,
      projectId: null,
      caps: [mapCap({ scope: 'global', scope_id: '', provider: 'all', daily_cap_usd: null, monthly_cap_usd: 10, active: true })],
      spend: { global: { dailyUsd: 0, monthlyUsd: 0 }, customer: null, project: null },
    });
    expect(missingDaily).toEqual({ allow: false, reason: 'unconfigured', tier: 'global' });
    expect(statusAfterBudget(missingDaily)).toBe('waiting_budget');
  });

  it('shows a null-client draft only when the list asks for unscoped rows', async () => {
    const clientA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const clientB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await db.query(
      `INSERT INTO automation_workflows (name, trigger_type, status, client_id)
       VALUES ('Nháp không khách', 'manual', 'draft', NULL),
              ('Thuộc A', 'manual', 'draft', $1::uuid),
              ('Thuộc B', 'manual', 'draft', $2::uuid)`,
      [clientA, clientB],
    );
    const hidden = await workflows.list({ limit: 50, offset: 0, clientIds: [clientA], includeUnscoped: false });
    expect(hidden.rows.map((row) => row.name)).toEqual(['Thuộc A']);
    const visible = await workflows.list({ limit: 50, offset: 0, clientIds: [clientA], includeUnscoped: true });
    expect(visible.rows.map((row) => row.name).sort()).toEqual(['Nháp không khách', 'Thuộc A']);
    const all = await workflows.list({ limit: 50, offset: 0, clientIds: null, includeUnscoped: false });
    expect(all.total).toBe(3);
  });
});
