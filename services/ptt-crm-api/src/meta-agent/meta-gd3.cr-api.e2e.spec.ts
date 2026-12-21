import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { ClientOffboardService } from '../agency/client-offboard.service';
import { AppConfigService } from '../config/app-config.service';
import { PortalAuthService } from '../portal/portal-auth.service';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { staffJwt } from './meta-agent-testkit-spec';
import { GD3_FLAGS } from './meta-gd3-routes';
import {
  Gd3AutonomyController,
  Gd3CrController,
  Gd3DraftController,
  Gd3GrowthController,
  Gd3PortalController,
  Gd3RiskController,
} from './meta-gd3.controllers';
import { MetaGd3Module, metaGd3Imports } from './meta-gd3.module';
import { Gd3InternalClient } from './meta-gd3-forward';
import { MetaGd3Service } from './meta-gd3.service';
import { MetaPrincipalService } from './meta-principal.service';
import { RecommendationsController } from './recommendations.controller';
import { RecommendationsService } from './recommendations.service';
import { StaffOnlyGuard } from './staff-only.guard';

/**
 * GĐ3 D14 B7 (NFR-R.5 end to end): the GĐ3 routes of the main Nest app with the REAL MetaGd3Service and
 * MetaPrincipalService (real SQL on the temporary database) sign each request and call the REAL ptt_meta.cr_api
 * process (one Flask process on 127.0.0.1, test mode, application role without BYPASSRLS, random signing key).
 * Only the session lookups are fixed tokens, as in the other pg specs. Needs PTT_META_GD3_E2E_TEST_DATABASE_URL
 * (database name with "test", port other than 5432/5433), prepared like the D10 database.
 */
const DB = (process.env.PTT_META_GD3_E2E_TEST_DATABASE_URL ?? '').trim();
const PYTHON = (process.env.PTT_META_GD3_E2E_PYTHON ?? 'python3').trim();
const ROOT = path.resolve(__dirname, '../../../..');

function safe(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /test/.test(parsed.pathname) && parsed.port !== '' && !['5432', '5433'].includes(parsed.port);
  } catch {
    return false;
  }
}
const maybe = safe(DB) ? describe : describe.skip;

function seed<T = Record<string, unknown>>(...args: string[]): T {
  return runSeed<T>('tests.gd3_e2e_seed', args);
}

/** D11 C2: the draft campaign part (grants, client pre-flight config, creative, executor with the fake transport). */
function draftSeed<T = Record<string, unknown>>(...args: string[]): T {
  return runSeed<T>('tests.gd3_e2e_draft_seed', args);
}

/** D12 C2: experiments / audiences / bandit (test account policy, meta_entities, ad rows, fake audience executor). */
function growthSeed<T = Record<string, unknown>>(...args: string[]): T {
  return runSeed<T>('tests.gd3_e2e_growth_seed', args);
}

function runSeed<T>(module: string, args: string[]): T {
  const out = execFileSync(PYTHON, ['-m', module, args[0], DB, ...args.slice(1)], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '' },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim().split('\n').pop() as string) as T;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

type Seeded = {
  app_url: string;
  tenant_a: string;
  client_a: string;
  client_b: string;
  client_c: string;
  users: Record<'approver_a' | 'admin_a' | 'buyer_a' | 'am_a' | 'buyer_gone' | 'approver_b', string>;
  crs: Record<
    'api_r2' | 'direct_r2' | 'api_r3' | 'direct_r3' | 'reject' | 'portal' | 'hidden' | 'buyer' | 'gone' | 'killed' | 'outside',
    string
  >;
  account: string;
  flags: Record<string, string>;
};
type State = {
  status: string;
  risk_level: string;
  approvals: [string, string][];
  audit: [string, string, string, string][];
  evaluations: [string, string][];
  holds: string[][];
};
type Direct = { states?: string[]; risk_level?: string; on_hold?: boolean; error?: string; facts: Record<string, unknown> };
type DraftSeeded = { account: string; creative: string; file: string; env: Record<string, string> };
type DraftState = {
  status: string;
  change_type: string;
  action: string;
  preflight: string | null;
  draft_status: string | null;
  links: [string, string, boolean][];
  audit: [string, string, string][];
};
type GrowthSeeded = {
  account: string;
  adsets: Record<'arm_a' | 'arm_b' | 'ok' | 'ok2' | 'learn', string>;
  campaign: string;
  env: Record<string, string>;
  list_file: string;
  arm_ad: string;
};
type GrowthState = {
  status: string;
  risk_level: string;
  change_type: string;
  action: string;
  source: string;
  proposed_by: string | null;
  approvals: number;
};
/** FAKE customer rows (marked); these canaries must never appear in a table, an answer or the audit. */
const CANARY_EMAIL = 'FAKE.canary.e2e.d12@example.invalid';
const CANARY_PHONE = '0900001299';
const CANARY_NAME = 'FAKECANARYE2E';
/** Smallest PNG header the creative check accepts (magic bytes); no real image. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

maybe('GĐ3 D14 B7: Nest GĐ3 routes -> real ptt_meta.cr_api -> temporary Postgres', () => {
  let s: Seeded;
  let python: ChildProcess | undefined;
  let app: INestApplication | undefined;
  let admin: Pool | undefined;
  let base = '';
  let d: DraftSeeded;
  let g: GrowthSeeded;
  let root = '';
  let flagsOn: Record<string, string> = {};
  const saved: Record<string, string | undefined> = {};
  const ENV_NAMES = ['PTT_META_GD3_API_SIGNING_KEY', 'PTT_META_GD3_API_INTERNAL_URL', ...Object.values(GD3_FLAGS)];

  const setFlags = (on: Record<string, string>) => {
    for (const flag of Object.values(GD3_FLAGS)) delete process.env[flag];
    for (const [name, value] of Object.entries(on)) if (Object.values(GD3_FLAGS).includes(name as never)) process.env[name] = value;
  };

  beforeAll(async () => {
    for (const name of ENV_NAMES) saved[name] = process.env[name];
    s = seed<Seeded>('prepare');
    d = draftSeed<DraftSeeded>('prepare');
    g = growthSeed<GrowthSeeded>('prepare');
    flagsOn = { ...s.flags, ...d.env, ...g.env };
    root = mkdtempSync(path.join(os.tmpdir(), 'gd3-d11-e2e-upload-'));
    writeFileSync(path.join(root, d.file), PNG);
    writeFileSync(path.join(root, g.list_file),
      `email,phone,first_name\n${CANARY_EMAIL},${CANARY_PHONE},${CANARY_NAME}\nFAKE.two.e2e.d12@example.invalid,,\n`);
    const key = randomBytes(32).toString('hex');
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    python = spawn(PYTHON, ['-m', 'ptt_meta.cr_api'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? '',
        ...flagsOn,
        PTT_META_CREATIVE_UPLOAD_ROOT: root,
        PTT_META_AUDIENCE_LIST_ROOT: root,
        PTT_META_GD3_API_TEST_MODE: '1',
        PTT_META_TENANT_TEST_DATABASE_URL: s.app_url,
        DATABASE_URL: s.app_url,
        PTT_META_GD3_API_SIGNING_KEY: key,
        PTT_META_GD3_API_HOST: '127.0.0.1',
        PTT_META_GD3_API_PORT: String(port),
        PTT_META_CAMPAIGN_WRITE_STUB: '1',
      },
      stdio: 'ignore',
    });
    let up = false;
    for (let i = 0; i < 150 && !up; i += 1) {
      up = await fetch(`${base}/health`).then((res) => res.ok).catch(() => false);
      if (!up) await new Promise((done) => setTimeout(done, 100));
    }
    if (!up) throw new Error('ptt_meta.cr_api did not start');
    process.env.PTT_META_GD3_API_SIGNING_KEY = key;
    process.env.PTT_META_GD3_API_INTERNAL_URL = base;
    setFlags(flagsOn);

    const sessions: Record<string, string> = {
      'staff-approver-a': s.users.approver_a,
      'staff-admin-a': s.users.admin_a,
      'staff-am-a': s.users.am_a,
      'staff-buyer-a': s.users.buyer_a,
      'staff-buyer-gone': s.users.buyer_gone,
      'staff-approver-b': s.users.approver_b,
    };
    const portals: Record<string, { sub: string; email: string; client_id: string; role: 'viewer'; iat: number; exp: number }> = {
      'portal-a': { sub: 'portal-user-a', email: '', client_id: s.client_a, role: 'viewer', iat: 1, exp: 9999999999 },
      'portal-b': { sub: 'portal-user-b', email: '', client_id: s.client_b, role: 'viewer', iat: 1, exp: 9999999999 },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [Gd3CrController, Gd3AutonomyController, Gd3RiskController, Gd3DraftController, Gd3GrowthController,
        Gd3PortalController],
      providers: [
        MetaGd3Service,
        MetaPrincipalService,
        StaffOnlyGuard,
        {
          provide: StaffAuthService,
          useValue: {
            verifyAccessToken: jest.fn(async (token: string) => {
              if (sessions[token]) return staffJwt(sessions[token]);
              throw new UnauthorizedException({ error: 'Unauthorized' });
            }),
          },
        },
        {
          provide: PortalAuthService,
          useValue: {
            verifyTokenAsync: jest.fn(async (token: string) => {
              if (portals[token]) return portals[token];
              throw new UnauthorizedException({ error: 'Unauthorized' });
            }),
            liveUserRole: jest.fn(async () => 'viewer'),
          },
        },
        { provide: ClientOffboardService, useValue: { assertPortalTenantActive: jest.fn(async () => undefined) } },
        { provide: AppConfigService, useValue: { databaseUrl: DB, internalKey: 'k', authDisabled: false } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    admin = new Pool({ connectionString: DB, max: 1 });
  }, 60_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await admin?.end().catch(() => undefined);
    if (python && python.exitCode === null) {
      const exited = new Promise((done) => python?.once('exit', done));
      python.kill('SIGTERM');
      await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
      if (python.exitCode === null) python.kill('SIGKILL');
    }
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    if (s) seed('cleanup');
    if (root) rmSync(root, { recursive: true, force: true });
  }, 30_000);

  const server = () => app!.getHttpServer();
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const state = (cr: string) => seed<State>('state', cr);

  it('the Python process refuses an unsigned call even with forged identity headers', async () => {
    const res = await fetch(`${base}/api/v1/meta-gd3/change-requests`, {
      headers: { 'x-gd3-tenant': s.tenant_a, 'x-gd3-actor': s.users.admin_a, 'x-gd3-kind': 'staff' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'signature_required' });
  });

  it('(a) flags off: 404 *_disabled from Nest, nothing changes', async () => {
    setFlags({});
    try {
      const list = await request(server()).get('/api/v1/meta-agent/change-requests').set(bearer('staff-approver-a'));
      expect([list.status, list.body.error]).toEqual([404, 'gd3_cr_disabled']);
      const approve = await request(server()).post(`/api/v1/meta-agent/change-requests/${s.crs.hidden}/approve`).set(bearer('staff-approver-a')).send({});
      expect(approve.status).toBe(404);
      const portal = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a'));
      expect([portal.status, portal.body.error]).toEqual([404, 'portal_summary_disabled']);
      expect(state(s.crs.hidden).status).toBe('PENDING_APPROVAL');
    } finally {
      setFlags(flagsOn);
    }
  });

  it('(b) list and detail; R2 and R3 approvals through Nest answer exactly like the direct D6 call', async () => {
    const list = await request(server()).get('/api/v1/meta-agent/change-requests').set(bearer('staff-approver-a')).expect(200);
    expect(list.body.rows.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining([s.crs.api_r2, s.crs.direct_r2]));
    const detail = await request(server()).get(`/api/v1/meta-agent/change-requests/${s.crs.api_r2}`).set(bearer('staff-approver-a')).expect(200);
    expect(detail.body.change_request.id).toBe(s.crs.api_r2);
    expect(JSON.stringify(detail.body)).not.toMatch(/access_token|credential_ref|vault:/);
    const scoped = JSON.stringify([s.client_a]);
    for (const [api, twin, signers] of [
      [s.crs.api_r2, s.crs.direct_r2, [['staff-approver-a', s.users.approver_a]]],
      [s.crs.api_r3, s.crs.direct_r3, [['staff-approver-a', s.users.approver_a], ['staff-buyer-a', s.users.buyer_a]]],
    ] as const) {
      for (const [token, user] of signers) {
        const rid = `e2e-d11-${randomBytes(6).toString('hex')}`;
        const viaNest = await request(server())
          .post(`/api/v1/meta-agent/change-requests/${api}/approve`)
          .set({ ...bearer(token), 'X-Request-Id': rid })
          .send({ comment: 'ok' });
        expect(viaNest.headers['x-request-id']).toBe(rid);
        if (api === s.crs.api_r3 && user === s.users.approver_a) {
          expect([viaNest.body.status, viaNest.body.missing_steps]).toEqual(['PENDING_APPROVAL', [['media_buyer']]]);
          const replay = await request(server()).post(`/api/v1/meta-agent/change-requests/${api}/approve`).set(bearer(token)).send({});
          expect([replay.status, replay.body.replayed, replay.body.status]).toEqual([200, true, 'PENDING_APPROVAL']);
          expect(state(api).approvals).toEqual([[user, 'approve']]);
        }
        const direct = seed<Direct>('direct', twin, user, scoped);
        expect(direct.error).toBeUndefined();
        expect(direct.facts).toMatchObject({ caps: ['meta_agent_rec:decide'], in_client_scope: true, data_age_minutes: null });
        expect(viaNest.status).toBe(200);
        expect([viaNest.body.states, viaNest.body.risk_level, viaNest.body.on_hold]).toEqual([direct.states, direct.risk_level, direct.on_hold]);
        const a = state(api);
        const b = state(twin);
        expect([a.status, a.approvals.length, a.evaluations.map((e) => e[1]), a.holds]).toEqual([
          b.status,
          b.approvals.length,
          b.evaluations.map((e) => e[1]),
          b.holds,
        ]);
      }
    }
    // D11 A1: caps / client scope come from the server, so the CAP step passes. R2 is approved by one signer.
    const r2 = state(s.crs.api_r2);
    expect(r2.approvals).toEqual([[s.users.approver_a, 'approve']]);
    expect(r2.evaluations).toEqual([['approve', expect.stringMatching(/^REQUIRE_APPROVAL\(R2\)/)]]);
    // With the write gateway flag on and no write gate in cr_api, the quota step holds the approved CR (fail closed).
    expect([r2.status, r2.holds]).toEqual(['ON_HOLD', [['WRITE_QUOTA']]]);
    // R3: the first signer is not enough, the same person again is a replay, a second different person completes it.
    const r3 = state(s.crs.api_r3);
    expect(r3.approvals.map((x) => x[0]).sort()).toEqual([s.users.approver_a, s.users.buyer_a].sort());
    expect(r3.status).toBe('ON_HOLD');
    expect(r3.evaluations.map((e) => e[0])).toEqual(['approve', 'approve']);
  });

  it('(c) D11: a media buyer inside the client scope approves; signing again is a replay without a new signature', async () => {
    const res = await request(server()).post(`/api/v1/meta-agent/change-requests/${s.crs.buyer}/approve`).set(bearer('staff-buyer-a')).send({});
    expect([res.status, res.body.states.slice(0, 2)]).toEqual([200, ['APPROVED', 'SCHEDULED']]);
    const again = await request(server()).post(`/api/v1/meta-agent/change-requests/${s.crs.buyer}/approve`).set(bearer('staff-buyer-a')).send({});
    expect([again.status, again.body.replayed]).toEqual([200, true]);
    expect(state(s.crs.buyer).approvals).toEqual([[s.users.buyer_a, 'approve']]);
  });

  it('(c) D11: staff outside the client scope gets 403 and signs nothing; a removed role cannot approve', async () => {
    const outside = await request(server()).post(`/api/v1/meta-agent/change-requests/${s.crs.outside}/approve`).set(bearer('staff-approver-a')).send({});
    expect([outside.status, outside.body.error]).toEqual([403, 'client_scope_denied']);
    expect(state(s.crs.outside)).toMatchObject({ status: 'PENDING_APPROVAL', approvals: [], evaluations: [] });
    await admin!.query('DELETE FROM tenant_role_assignments WHERE user_ref = $1', [s.users.buyer_gone]);
    const gone = await request(server()).post(`/api/v1/meta-agent/change-requests/${s.crs.gone}/approve`).set(bearer('staff-buyer-gone')).send({});
    expect(gone.status).toBe(403);
    expect(state(s.crs.gone)).toMatchObject({ status: 'PENDING_APPROVAL', approvals: [], evaluations: [] });
  });

  it('(e) D11: caps / in_client_scope / data_age_minutes / actor in the body are 400 and change nothing', async () => {
    for (const key of ['caps', 'in_client_scope', 'data_age_minutes', 'actor']) {
      const res = await request(server())
        .post(`/api/v1/meta-agent/change-requests/${s.crs.gone}/approve`)
        .set(bearer('staff-approver-a'))
        .send({ [key]: key === 'caps' ? ['meta_agent_rec:decide'] : true });
      expect([res.status, res.body.error]).toEqual([400, 'unknown_fields']);
    }
    expect(state(s.crs.gone)).toMatchObject({ status: 'PENDING_APPROVAL', approvals: [], evaluations: [] });
  });

  it('(b) a reject through Nest is written once with the server actor and the X-Request-Id on the audit chain', async () => {
    const rid = `e2e-rej-${randomBytes(6).toString('hex')}`;
    const res = await request(server())
      .post(`/api/v1/meta-agent/change-requests/${s.crs.hidden}/reject`)
      .set({ ...bearer('staff-approver-a'), 'X-Request-Id': rid })
      .send({ reason: 'không cần' });
    expect([res.status, res.body.status, res.headers['x-request-id']]).toEqual([200, 'REJECTED', rid]);
    expect(state(s.crs.hidden)).toMatchObject({
      status: 'REJECTED',
      audit: [['gd3_api.cr.reject', rid, s.users.approver_a, s.tenant_a]],
    });
  });

  it('(b) K3 on and off with a reason; the row, the actor and the request id are the server ones', async () => {
    const body = { level: 'K3', scope_id: s.account, client_id: s.client_a, reason: 'kiểm thử đầu-cuối' };
    const missing = await request(server()).post('/api/v1/meta-agent/kill-switches/activate').set(bearer('staff-approver-a')).send({ ...body, reason: '' });
    expect([missing.status, missing.body.error]).toEqual([400, 'reason_required']);
    const rid = `e2e-k3-${randomBytes(6).toString('hex')}`;
    const on = await request(server())
      .post('/api/v1/meta-agent/kill-switches/activate')
      .set({ ...bearer('staff-approver-a'), 'X-Request-Id': rid })
      .send(body);
    expect(on.status).toBe(200);
    let kills = seed<{ rows: [string, boolean, string, string, string][]; audit: [string, string, string][] }>('kills', s.account);
    expect(kills.rows).toEqual([['K3', true, 'kiểm thử đầu-cuối', s.users.approver_a, s.tenant_a]]);
    expect(kills.audit).toContainEqual(['gd3_api.kill.activate', rid, s.users.approver_a]);
    const k0 = await request(server()).post('/api/v1/meta-agent/kill-switches/activate').set(bearer('staff-admin-a')).send({ level: 'K0', reason: 'x' });
    expect([k0.status, k0.body.error]).toEqual([403, 'k0_not_via_api']);
    const off = await request(server()).post('/api/v1/meta-agent/kill-switches/deactivate').set(bearer('staff-approver-a')).send({ ...body, reason: 'xong' });
    expect(off.status).toBe(200);
    kills = seed('kills', s.account);
    expect(kills.rows.map((row) => row[1])).toEqual([false]);
  });

  it('(c) tenant B gets 404 for tenant A rows; forged actor / tenant in the body is 400 and changes nothing', async () => {
    const other = await request(server()).get(`/api/v1/meta-agent/change-requests/${s.crs.reject}`).set(bearer('staff-approver-b'));
    expect(other.status).toBe(404);
    const otherReject = await request(server()).post(`/api/v1/meta-agent/change-requests/${s.crs.reject}/reject`).set(bearer('staff-approver-b')).send({ reason: 'x' });
    expect(otherReject.status).toBe(404);
    const listB = await request(server()).get('/api/v1/meta-agent/change-requests').set(bearer('staff-approver-b')).expect(200);
    expect(JSON.stringify(listB.body)).not.toContain(s.crs.reject);
    const forged = await request(server())
      .post(`/api/v1/meta-agent/change-requests/${s.crs.reject}/reject`)
      .set({ ...bearer('staff-approver-a'), 'X-Tenant-Id': s.tenant_a, 'X-Actor': s.users.admin_a })
      .send({ reason: 'x', actor: s.users.admin_a, tenant_id: s.tenant_a });
    expect([forged.status, forged.body.error]).toEqual([400, 'unknown_fields']);
    const am = await request(server()).post(`/api/v1/meta-agent/change-requests/${s.crs.reject}/approve`).set(bearer('staff-am-a')).send({});
    expect([am.status, am.body.error]).toEqual([403, 'role_forbidden']);
    expect(state(s.crs.reject)).toMatchObject({ status: 'PENDING_APPROVAL', approvals: [] });
  });

  it('(d) portal: safe columns only, other client sees nothing, tenant switch off hides the section', async () => {
    const mine = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a')).expect(200);
    const row = mine.body.rows.find((r: { id: string }) => r.id === s.crs.portal);
    expect(row).toBeDefined();
    expect(Object.keys(row).sort()).toEqual(
      ['action', 'currency', 'executed_at', 'id', 'new_value', 'object_level', 'old_value', 'parent_cr_id', 'source', 'status'].sort(),
    );
    const theirs = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-b')).expect(200);
    expect(JSON.stringify(theirs.body)).not.toContain(s.crs.portal);
    await admin!.query('UPDATE meta_tenant_portal_settings SET portal_summary_enabled = FALSE WHERE tenant_id = $1', [s.tenant_a]);
    try {
      const off = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a')).expect(200);
      expect(off.body).toEqual({ ok: false, error: 'portal_summary_not_enabled' });
    } finally {
      await admin!.query('UPDATE meta_tenant_portal_settings SET portal_summary_enabled = TRUE WHERE tenant_id = $1', [s.tenant_a]);
    }
  });

  it('(d) only the portal flag on: the module is loaded and routes answer by their own flags (no 404 for a missing module)', async () => {
    setFlags({ [GD3_FLAGS.portal]: '1' });
    try {
      expect(metaGd3Imports()).toEqual([MetaGd3Module]);
      const portal = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a'));
      expect([portal.status, portal.body.error]).toEqual([404, 'gd3_cr_disabled']);
      const staff = await request(server()).get('/api/v1/meta-agent/change-requests').set(bearer('staff-approver-a'));
      expect([staff.status, staff.body.error]).toEqual([404, 'gd3_cr_disabled']);
      setFlags({ [GD3_FLAGS.portal]: '1', [GD3_FLAGS.cr_core]: '1' });
      const on = await request(server()).get('/api/v1/portal/meta/changes').set(bearer('portal-a')).expect(200);
      expect(on.body.rows.map((r: { id: string }) => r.id)).toContain(s.crs.portal);
    } finally {
      setFlags(flagsOn);
    }
  });

  it('(f) D11: with K1 on, an approval signed with server facts still ends ON_HOLD on the kill switch', async () => {
    const on = await request(server())
      .post('/api/v1/meta-agent/kill-switches/activate')
      .set(bearer('staff-approver-a'))
      .send({ level: 'K1', reason: 'kiểm thử D11' });
    expect(on.status).toBe(200);
    try {
      const res = await request(server()).post(`/api/v1/meta-agent/change-requests/${s.crs.killed}/approve`).set(bearer('staff-approver-a')).send({});
      expect([res.status, res.body.on_hold, res.body.status]).toEqual([200, true, 'ON_HOLD']);
      const after = state(s.crs.killed);
      expect(after.holds[0]).toEqual(expect.arrayContaining(['KILL_SWITCH']));
    } finally {
      const off = await request(server())
        .post('/api/v1/meta-agent/kill-switches/deactivate')
        .set(bearer('staff-admin-a'))
        .send({ level: 'K1', reason: 'xong D11' });
      expect(off.status).toBe(200);
    }
  });

  const draftSpec = (name: string, extra: Record<string, unknown> = {}) => ({
    idempotency_key: `e2e-draft-${name}-${randomBytes(4).toString('hex')}`,
    client_id: s.client_a,
    external_account_id: d.account,
    template_id: 're_traffic_warm',
    campaign_name: `E2E D11 ${name}`,
    adset_name: 'as',
    ad_name: 'ad',
    daily_budget: 200000,
    creative_submission_id: d.creative,
    countries: ['VN'],
    landing_url: 'https://shop.example.vn/khuyen-mai',
    primary_text: 'Giày chạy bộ',
    headline: 'Giảm giá',
    keywords: ['giày'],
    landing_probe: {
      url: 'https://shop.example.vn/khuyen-mai',
      measured_at: new Date().toISOString(),
      elapsed_seconds: 1,
      http_status: 200,
      redirect_hosts: [],
      body_text: 'giày chạy bộ',
    },
    ...extra,
  });
  const counts = () => draftSeed<{ crs: number; links: number; preflight_checks: number }>('counts');

  it('(g) D11 draft flag off: the four draft routes answer 404 gd3_draft_campaigns_disabled and change nothing', async () => {
    const before = counts();
    setFlags(s.flags);
    try {
      for (const [method, url] of [
        ['post', '/api/v1/meta-agent/draft-campaigns'],
        ['post', '/api/v1/meta-agent/draft-campaigns/preflight'],
        ['get', `/api/v1/meta-agent/draft-campaigns/${s.crs.hidden}`],
        ['post', '/api/v1/meta-agent/creatives/upload'],
      ] as const) {
        const res = await (request(server()) as unknown as Record<string, (p: string) => request.Test>)[method](url)
          .set(bearer('staff-am-a'))
          .send(method === 'post' ? draftSpec('off') : undefined);
        expect([url, res.status, res.body.error]).toEqual([url, 404, 'gd3_draft_campaigns_disabled']);
      }
    } finally {
      setFlags(flagsOn);
    }
    expect(counts()).toEqual(before);
  });

  it('(g) D11 creative check, pre-flight, non-PAUSED refused with audit, AC-19 block and forged fields: no CR', async () => {
    const before = counts();
    const upload = await request(server())
      .post('/api/v1/meta-agent/creatives/upload')
      .set(bearer('staff-am-a'))
      .send({ client_id: s.client_a, creative_submission_id: d.creative });
    expect([upload.status, upload.body.format, String(upload.body.sha256).length]).toEqual([200, 'png', 64]);
    const pre = await request(server()).post('/api/v1/meta-agent/draft-campaigns/preflight').set(bearer('staff-buyer-a')).send(draftSpec('pre'));
    expect([pre.status, pre.body.preflight?.verdict]).toEqual([200, 'WARN']);
    const rid = `e2e-d11-active-${randomBytes(6).toString('hex')}`;
    const active = await request(server())
      .post('/api/v1/meta-agent/draft-campaigns')
      .set({ ...bearer('staff-buyer-a'), 'X-Request-Id': rid })
      .send(draftSpec('active', { status: 'ACTIVE' }));
    expect([active.status, active.body.error]).toEqual([400, 'draft_status_not_paused']);
    expect(draftSeed<{ rows: string[][] }>('audit', rid).rows).toEqual([['gd3_api.draft.refused', s.users.buyer_a, s.tenant_a]]);
    const block = await request(server()).post('/api/v1/meta-agent/draft-campaigns').set(bearer('staff-buyer-a'))
      .send(draftSpec('block', { primary_text: 'Thuốc chữa khỏi bệnh' }));
    expect([block.status, block.body.error]).toEqual([409, 'E_PREFLIGHT_BLOCK']);
    for (const field of ['actor', 'tenant_id', 'role', 'caps']) {
      const forged = await request(server()).post('/api/v1/meta-agent/draft-campaigns').set(bearer('staff-buyer-a'))
        .send(draftSpec('forged', { [field]: 'x' }));
      expect([field, forged.status, forged.body.error]).toEqual([field, 400, 'unknown_fields']);
    }
    const outside = await request(server()).post('/api/v1/meta-agent/draft-campaigns').set(bearer('staff-buyer-a'))
      .send(draftSpec('outside', { client_id: s.client_c }));
    expect([outside.status, outside.body.error]).toEqual([403, 'client_scope_denied']);
    const after = counts();
    expect([after.crs, after.links]).toEqual([before.crs, before.links]);
  });

  it('(h) D12 A1: an account manager gets 403 role_forbidden for a draft or its pre-flight; no CR, no pre-flight row', async () => {
    const before = counts();
    for (const url of ['/api/v1/meta-agent/draft-campaigns', '/api/v1/meta-agent/draft-campaigns/preflight']) {
      const res = await request(server()).post(url).set(bearer('staff-am-a')).send(draftSpec('am'));
      expect([url, res.status, res.body.error]).toEqual([url, 403, 'role_forbidden']);
    }
    expect(counts()).toEqual(before);
  });

  it('(h) D11 draft end to end: buyer asks, approver signs, the executor (fake transport) creates PAUSED objects and the link', async () => {
    const rid = `e2e-d11-draft-${randomBytes(6).toString('hex')}`;
    const created = await request(server())
      .post('/api/v1/meta-agent/draft-campaigns')
      .set({ ...bearer('staff-buyer-a'), 'X-Request-Id': rid })
      .send(draftSpec('flow'));
    expect(created.status).toBe(200);
    const cr = String(created.body.cr_id);
    expect([created.body.preflight?.verdict, created.headers['x-request-id']]).toEqual(['WARN', rid]);
    let st = draftSeed<DraftState>('state', cr);
    expect([st.status, st.change_type, st.action, st.preflight]).toEqual(['PENDING_APPROVAL', 'create_campaign', 'create_draft', 'WARN']);
    expect(draftSeed<{ rows: string[][] }>('audit', rid).rows).toContainEqual(['gd3_api.draft.create', s.users.buyer_a, s.tenant_a]);
    const detail = await request(server()).get(`/api/v1/meta-agent/draft-campaigns/${cr}`).set(bearer('staff-am-a')).expect(200);
    expect(detail.body.draft.draft.campaign.status).toBe('PAUSED');
    expect(JSON.stringify(detail.body)).not.toMatch(/access_token|credential_ref|FAKE-/);
    const am = await request(server()).post(`/api/v1/meta-agent/change-requests/${cr}/approve`).set(bearer('staff-am-a')).send({});
    expect([am.status, am.body.error]).toEqual([403, 'role_forbidden']);
    const approve = await request(server()).post(`/api/v1/meta-agent/change-requests/${cr}/approve`).set(bearer('staff-approver-a')).send({});
    expect(approve.status).toBe(200);
    st = draftSeed<DraftState>('state', cr);
    expect(['SCHEDULED', 'ON_HOLD']).toContain(st.status);
    const run = draftSeed<{ status: string; created: [string, string | null][]; token_rows: number }>('execute', cr, root);
    expect(run.status).toBe('SUCCESS');
    expect(run.created.map((o) => o[0])).toEqual(['creative', 'campaign', 'adset', 'ad']);
    expect(run.created.filter((o) => o[0] !== 'creative').map((o) => o[1])).toEqual(['PAUSED', 'PAUSED', 'PAUSED']);
    expect(run.token_rows).toBe(0);
    st = draftSeed<DraftState>('state', cr);
    expect([st.draft_status, st.links]).toEqual(['PAUSED', [[d.creative, 'campaign_write', true]]]);
    const replay = draftSeed<{ outcome: string; created: unknown[] }>('execute', cr, root);
    expect([replay.outcome, replay.created]).toEqual(['replayed', []]);
  });

  const growthCounts = () => growthSeed<{ crs: number; ledger: number }>('counts');
  const experimentSpec = (extra: Record<string, unknown> = {}) => ({
    client_id: s.client_a,
    ad_account_id: g.account,
    campaign_id: g.campaign,
    hypothesis: 'FAKE: hook mới tăng CTR',
    variable: 'creative',
    primary_metric: 'ctr',
    baseline_rate: 0.05,
    expected_daily_traffic_per_arm: 1000,
    arms: [{ name: 'A', adset_id: g.adsets.arm_a }, { name: 'B', adset_id: g.adsets.arm_b }],
    ...extra,
  });

  it('(i) D12: each D12 flag off answers 404 *_disabled from Nest and changes nothing', async () => {
    const before = growthCounts();
    const cases = [
      ['PTT_META_AGENT_EXPERIMENTS_ENABLED', 'gd3_experiments_disabled', 'post', '/api/v1/meta-agent/experiments'],
      ['PTT_META_AGENT_EXPERIMENTS_ENABLED', 'gd3_experiments_disabled', 'get', '/api/v1/meta-agent/experiments'],
      ['PTT_META_AGENT_AUDIENCES_ENABLED', 'gd3_audiences_disabled', 'post', '/api/v1/meta-agent/audiences'],
      ['PTT_META_AGENT_AUDIENCES_ENABLED', 'gd3_audiences_disabled', 'post', '/api/v1/meta-agent/audiences/consents'],
      ['PTT_META_AGENT_BANDIT_ENABLED', 'gd3_bandit_disabled', 'post', '/api/v1/meta-agent/bandit/runs'],
      ['PTT_META_AGENT_BANDIT_ENABLED', 'gd3_bandit_disabled', 'get', `/api/v1/meta-agent/bandit/runs/${s.crs.hidden}`],
    ] as const;
    for (const [flag, code, method, url] of cases) {
      const off = { ...flagsOn };
      delete off[flag];
      setFlags(off);
      try {
        const res = await (request(server()) as unknown as Record<string, (p: string) => request.Test>)[method](url)
          .set(bearer('staff-admin-a'))
          .send(method === 'post' ? { client_id: s.client_a } : undefined);
        expect([url, res.status, res.body.error]).toEqual([url, 404, code]);
      } finally {
        setFlags(flagsOn);
      }
    }
    expect(growthCounts()).toEqual(before);
  });

  it('(j) D12 A/B: start locks the arms (CR on an arm REJECTED_BY_POLICY, E_EXPERIMENT_ACTIVE), stop unlocks', async () => {
    const created = await request(server()).post('/api/v1/meta-agent/experiments').set(bearer('staff-buyer-a')).send(experimentSpec());
    expect([created.status, created.body.status]).toEqual([200, 'DRAFT']);
    const id = String(created.body.experiment_id);
    const rid = `e2e-d12-start-${randomBytes(6).toString('hex')}`;
    const start = await request(server()).post(`/api/v1/meta-agent/experiments/${id}/start`)
      .set({ ...bearer('staff-approver-a'), 'X-Request-Id': rid }).send({});
    expect([start.status, start.body.status]).toEqual([200, 'RUNNING']);
    expect(draftSeed<{ rows: string[][] }>('audit', rid).rows).toContainEqual(['gd3_api.experiment.start', s.users.approver_a, s.tenant_a]);
    const locked = growthSeed<{ status: string; locked: boolean; reason_code: string | null }>('lock', g.account, g.adsets.arm_a, 'on');
    expect([locked.status, locked.locked, locked.reason_code]).toEqual(['REJECTED_BY_POLICY', true, 'E_EXPERIMENT_ACTIVE']);
    const noReason = await request(server()).post(`/api/v1/meta-agent/experiments/${id}/stop`).set(bearer('staff-approver-a')).send({});
    expect([noReason.status, noReason.body.error]).toEqual([400, 'reason_required']);
    const stop = await request(server()).post(`/api/v1/meta-agent/experiments/${id}/stop`).set(bearer('staff-approver-a'))
      .send({ reason: 'FAKE: dừng thử' });
    expect([stop.status, stop.body.status]).toEqual([200, 'ENDED']);
    const free = growthSeed<{ status: string; locked: boolean; fails: string[] }>('lock', g.account, g.adsets.arm_a, 'off');
    expect([free.locked, free.fails]).toEqual([false, []]);
    expect(free.status).not.toBe('REJECTED_BY_POLICY');
  });

  it('(n) AC-27 hotfix: a pause_ad CR on an arm ad without its parent campaign is locked from daily_performance; stop unlocks', async () => {
    type Lock = { status: string; locked: boolean; reason_code: string | null; fails: string[] };
    const created = await request(server()).post('/api/v1/meta-agent/experiments').set(bearer('staff-buyer-a')).send(experimentSpec());
    expect([created.status, created.body.status]).toEqual([200, 'DRAFT']);
    const id = String(created.body.experiment_id);
    const start = await request(server()).post(`/api/v1/meta-agent/experiments/${id}/start`).set(bearer('staff-approver-a')).send({});
    expect([start.status, start.body.status]).toEqual([200, 'RUNNING']);
    const locked = growthSeed<Lock>('lock', g.account, g.arm_ad, 'ac27-on', 'ad');
    expect([locked.status, locked.locked, locked.reason_code]).toEqual(['REJECTED_BY_POLICY', true, 'E_EXPERIMENT_ACTIVE']);
    const stop = await request(server()).post(`/api/v1/meta-agent/experiments/${id}/stop`).set(bearer('staff-approver-a'))
      .send({ reason: 'FAKE: dừng thử AC-27' });
    expect([stop.status, stop.body.status]).toEqual([200, 'ENDED']);
    const free = growthSeed<Lock>('lock', g.account, g.arm_ad, 'ac27-off', 'ad');
    expect([free.locked, free.fails]).toEqual([false, []]);
    expect(free.status).not.toBe('REJECTED_BY_POLICY');
  });

  it('(k) D12 CRM list: admin consent, R3 CR, two approvers, fake create, no raw or hashed PII anywhere', async () => {
    const amConsent = await request(server()).post('/api/v1/meta-agent/audiences/consents').set(bearer('staff-buyer-a'))
      .send({ client_id: s.client_a, ad_account_id: g.account, reference: 'HĐ-FAKE-E2E' });
    expect([amConsent.status, amConsent.body.error]).toEqual([403, 'role_forbidden']);
    const consent = await request(server()).post('/api/v1/meta-agent/audiences/consents').set(bearer('staff-admin-a'))
      .send({ client_id: s.client_a, ad_account_id: g.account, reference: 'HĐ-FAKE-E2E' });
    expect(consent.status).toBe(200);
    const created = await request(server()).post('/api/v1/meta-agent/audiences').set(bearer('staff-admin-a')).send({
      idempotency_key: `e2e-d12-crm-${randomBytes(4).toString('hex')}`, client_id: s.client_a, ad_account_id: g.account,
      type: 'crm_list', name: 'FAKE khách cũ', source_ref: g.list_file, consent_id: consent.body.consent_id,
    });
    expect([created.status, created.body.risk_level, created.body.action, created.body.row_count]).toEqual([200, 'R3', 'customer_list_upload', 2]);
    const cr = String(created.body.cr_id);
    let st = growthSeed<GrowthState>('state', cr);
    expect([st.status, st.change_type]).toEqual(['PENDING_APPROVAL', 'create_adset']);
    const first = await request(server()).post(`/api/v1/meta-agent/change-requests/${cr}/approve`).set(bearer('staff-buyer-a')).send({});
    expect(first.status).toBe(200);
    expect(growthSeed<GrowthState>('state', cr).status).toBe('PENDING_APPROVAL');
    const second = await request(server()).post(`/api/v1/meta-agent/change-requests/${cr}/approve`).set(bearer('staff-approver-a')).send({});
    expect(second.status).toBe(200);
    st = growthSeed<GrowthState>('state', cr);
    // Without a write gate in cr_api the quota step may hold the approved CR (as in (a)); the executor resumes it.
    expect([['SCHEDULED', 2], ['ON_HOLD', 2]]).toContainEqual([st.status, st.approvals]);
    const run = growthSeed<{ status: string; calls: number; rows: number[]; token_rows: number }>('execute_audience', cr, root);
    expect([run.status, run.calls, run.rows, run.token_rows]).toEqual(['SUCCESS', 1, [2], 0]);
    const detail = await request(server()).get(`/api/v1/meta-agent/audiences/${created.body.audience_id}`).set(bearer('staff-am-a'));
    expect([detail.status, detail.body.audience.list.row_count]).toEqual([200, 2]);
    const answers = JSON.stringify([created.body, detail.body, first.body, second.body]);
    const hashed = (await import('crypto')).createHash('sha256').update(CANARY_EMAIL.toLowerCase()).digest('hex');
    for (const canary of [CANARY_EMAIL, CANARY_EMAIL.toLowerCase(), CANARY_PHONE, '84900001299', CANARY_NAME, CANARY_NAME.toLowerCase(), hashed]) {
      expect(answers).not.toContain(canary);
    }
    expect(growthSeed<{ rows: number; tables: string[] }>('pii', CANARY_EMAIL, CANARY_EMAIL.toLowerCase(), CANARY_PHONE,
      '84900001299', CANARY_NAME, CANARY_NAME.toLowerCase(), hashed)).toEqual({ rows: 0, tables: [] });
  });

  it('(l) D12 bandit: LEARNING ad set skipped, the same seed gives the same draws, pauses are CRs people approve', async () => {
    const run = async (key: string, adset: string) => request(server()).post('/api/v1/meta-agent/bandit/runs').set(bearer('staff-buyer-a')).send({
      idempotency_key: `${key}-${randomBytes(4).toString('hex')}`, client_id: s.client_a, ad_account_id: g.account, seed: 2026,
      adsets: [{ adset_id: adset }, { adset_id: g.adsets.learn }],
    });
    const one = await run('e2e-d12-b1', g.adsets.ok);
    expect(one.status).toBe(200);
    const byId = (body: { decisions: { adset_id: string; skipped: string | null; prob_best?: Record<string, number> }[] }) =>
      Object.fromEntries(body.decisions.map((d) => [d.adset_id, d]));
    expect(byId(one.body)[g.adsets.learn].skipped).toBe('bandit_skip_learning');
    expect(byId(one.body)[g.adsets.ok].skipped).toBeNull();
    const two = await run('e2e-d12-b2', g.adsets.ok2);
    const draws = (body: typeof one.body, adset: string) => Object.values(byId(body)[adset].prob_best ?? {});
    expect(draws(two.body, g.adsets.ok2)).toEqual(draws(one.body, g.adsets.ok));
    expect(one.body.crs.length).toBe(1);
    const st = growthSeed<GrowthState>('state', String(one.body.crs[0].cr_id));
    expect([st.action, st.source, st.proposed_by]).toEqual(['pause_ad', 'human', 'creative_bandit']);
    expect(['PENDING_APPROVAL', 'REJECTED_BY_POLICY']).toContain(st.status);
    const view = await request(server()).get(`/api/v1/meta-agent/bandit/runs/${one.body.run_id}`).set(bearer('staff-am-a'));
    expect([view.status, view.body.run.seed]).toEqual([200, 2026]);
  });

  it('(m) D12: account manager 403, tenant B 404, forged keys 400, outside scope 403; nothing changes', async () => {
    const before = growthCounts();
    const am = await request(server()).post('/api/v1/meta-agent/experiments').set(bearer('staff-am-a')).send(experimentSpec());
    expect([am.status, am.body.error]).toEqual([403, 'role_forbidden']);
    const amBandit = await request(server()).post('/api/v1/meta-agent/bandit/runs').set(bearer('staff-am-a'))
      .send({ idempotency_key: 'x', client_id: s.client_a, ad_account_id: g.account, seed: 1, adsets: [{ adset_id: g.adsets.ok }] });
    expect([amBandit.status, amBandit.body.error]).toEqual([403, 'role_forbidden']);
    for (const field of ['actor', 'tenant_id', 'role', 'status', 'risk_level']) {
      const forged = await request(server()).post('/api/v1/meta-agent/experiments').set(bearer('staff-buyer-a')).send(experimentSpec({ [field]: 'x' }));
      expect([field, forged.status, forged.body.error]).toEqual([field, 400, 'unknown_fields']);
    }
    const outside = await request(server()).post('/api/v1/meta-agent/experiments').set(bearer('staff-buyer-a'))
      .send(experimentSpec({ client_id: s.client_c }));
    expect([outside.status, outside.body.error]).toEqual([403, 'client_scope_denied']);
    expect(growthCounts()).toEqual(before);
    const created = await request(server()).post('/api/v1/meta-agent/experiments').set(bearer('staff-buyer-a')).send(experimentSpec());
    const other = await request(server()).get(`/api/v1/meta-agent/experiments/${created.body.experiment_id}`).set(bearer('staff-approver-b'));
    expect(other.status).toBe(404);
    const list = await request(server()).get('/api/v1/meta-agent/experiments').set(bearer('staff-approver-b'));
    expect([list.status, list.body.items]).toEqual([200, []]);
  });

  /**
   * S2-1: a second ptt_meta.cr_api process with the runtime stub on (PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED=1 and
   * PTT_META_CAMPAIGN_WRITE_STUB=1: write gate on MetaWriteMock, reader of the stub writes). The first process keeps
   * the flag off, so the cases above still see main's behaviour. Recommendations run in their own Nest app.
   */
  describe('S2-1: runtime stub cr_api and the policy check of an accepted recommendation', () => {
    const REC_FLAG = 'PTT_META_AGENT_RECOMMENDATIONS_ENABLED';
    const savedS21: Record<string, string | undefined> = {};
    let stub: ChildProcess | undefined;
    let stubBase = '';
    let recApp: INestApplication | undefined;
    type RecState = { status: string; crs: [string, string][] };

    beforeAll(async () => {
      for (const name of [REC_FLAG, 'PTT_META_GD3_API_INTERNAL_URL']) savedS21[name] = process.env[name];
      const port = await freePort();
      stubBase = `http://127.0.0.1:${port}`;
      stub = spawn(PYTHON, ['-m', 'ptt_meta.cr_api'], {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH ?? '',
          ...flagsOn,
          PTT_META_CREATIVE_UPLOAD_ROOT: root,
          PTT_META_AUDIENCE_LIST_ROOT: root,
          PTT_META_GD3_API_TEST_MODE: '1',
          PTT_META_TENANT_TEST_DATABASE_URL: s.app_url,
          DATABASE_URL: s.app_url,
          PTT_META_GD3_API_SIGNING_KEY: process.env.PTT_META_GD3_API_SIGNING_KEY ?? '',
          PTT_META_GD3_API_HOST: '127.0.0.1',
          PTT_META_GD3_API_PORT: String(port),
          PTT_META_CAMPAIGN_WRITE_STUB: '1',
          PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED: '1',
        },
        stdio: 'ignore',
      });
      let up = false;
      for (let i = 0; i < 150 && !up; i += 1) {
        up = await fetch(`${stubBase}/health`).then((res) => res.ok).catch(() => false);
        if (!up) await new Promise((done) => setTimeout(done, 100));
      }
      if (!up) throw new Error('the runtime stub ptt_meta.cr_api did not start');
      const sessions: Record<string, string> = { 'staff-approver-a': s.users.approver_a, 'staff-admin-a': s.users.admin_a };
      const moduleRef = await Test.createTestingModule({
        controllers: [RecommendationsController],
        providers: [
          RecommendationsService,
          MetaPrincipalService,
          StaffOnlyGuard,
          Gd3InternalClient,
          {
            provide: StaffAuthService,
            useValue: {
              verifyAccessToken: jest.fn(async (token: string) => {
                if (sessions[token]) return staffJwt(sessions[token]);
                throw new UnauthorizedException({ error: 'Unauthorized' });
              }),
            },
          },
          { provide: AppConfigService, useValue: { databaseUrl: DB, internalKey: 'k', authDisabled: false } },
        ],
      }).compile();
      recApp = moduleRef.createNestApplication();
      await recApp.init();
      process.env[REC_FLAG] = '1';
    }, 60_000);

    afterAll(async () => {
      await recApp?.close().catch(() => undefined);
      if (stub && stub.exitCode === null) {
        const exited = new Promise((done) => stub?.once('exit', done));
        stub.kill('SIGTERM');
        await Promise.race([exited, new Promise((done) => setTimeout(done, 5000))]);
        if (stub.exitCode === null) stub.kill('SIGKILL');
      }
      for (const [name, value] of Object.entries(savedS21)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }, 30_000);

    const via = async <T>(url: string, run: () => Promise<T>): Promise<T> => {
      process.env.PTT_META_GD3_API_INTERNAL_URL = url;
      try {
        return await run();
      } finally {
        process.env.PTT_META_GD3_API_INTERNAL_URL = base;
      }
    };
    const accept = (rec: string) =>
      request(recApp!.getHttpServer()).post(`/api/v1/meta-agent/recommendations/${rec}/feedback`).set(bearer('staff-admin-a'))
        .send({ decision: 'accept' });

    it('(s1) accepting a recommendation drafts the CR and the policy check moves it DRAFT -> PENDING_APPROVAL', async () => {
      const { recommendation_id: rec } = seed<{ recommendation_id: string }>('recommendation', s.account);
      const res = await via(stubBase, () => accept(rec));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ ok: true, status: 'accepted_manual', created: true, change_request_status: 'PENDING_APPROVAL' });
      expect(res.body).not.toHaveProperty('change_request_policy');
      const after = seed<RecState>('rec_state', rec);
      expect(after).toEqual({ status: 'accepted_manual', crs: [[res.body.change_request_id, 'PENDING_APPROVAL']] });
      const st = state(res.body.change_request_id);
      expect(st.evaluations.map((e) => e[0])).toEqual(['create']);
      expect(st.audit.map((a) => a[0])).toContain('gd3_api.cr.policy_check');
    });

    it('(s1b) a budget recommendation on an ad account with no row: no currency anywhere, DENY(CURRENCY) (fail closed)', async () => {
      const { recommendation_id: rec } = seed<{ recommendation_id: string }>('recommendation', s.account, 'decrease_budget');
      const res = await via(stubBase, () => accept(rec));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ ok: true, status: 'accepted_manual', created: true, change_request_status: 'REJECTED_BY_POLICY' });
      expect(state(res.body.change_request_id).evaluations).toEqual([['create', 'DENY(CURRENCY)']]);
      expect(seed('cr_locale', res.body.change_request_id)).toEqual({ currency: null, account_timezone: null });
    });

    it('(s1b-2) a budget recommendation on an ad account with currency + timezone_name: PENDING_APPROVAL, both stored', async () => {
      const account = `${s.account}_s1b2`;
      const { recommendation_id: rec } = seed<{ recommendation_id: string }>('recommendation', account, 'decrease_budget', 'locale');
      const res = await via(stubBase, () => accept(rec));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ ok: true, status: 'accepted_manual', created: true, change_request_status: 'PENDING_APPROVAL' });
      const cr = res.body.change_request_id as string;
      expect(seed<RecState>('rec_state', rec)).toEqual({ status: 'accepted_manual', crs: [[cr, 'PENDING_APPROVAL']] });
      expect(seed('cr_locale', cr)).toEqual({ currency: 'VND', account_timezone: 'Asia/Ho_Chi_Minh' });
      expect(state(cr).evaluations.map((e) => e[0])).toEqual(['create']);
    });

    it('(s2) approving it through Nest on the runtime stub: no ON_HOLD [WRITE_QUOTA] for a missing gate', async () => {
      const { recommendation_id: rec } = seed<{ recommendation_id: string }>('recommendation', s.account);
      const accepted = await via(stubBase, () => accept(rec));
      const cr = accepted.body.change_request_id as string;
      expect(state(cr).status).toBe('PENDING_APPROVAL');
      const approve = await via(stubBase, () =>
        request(server()).post(`/api/v1/meta-agent/change-requests/${cr}/approve`).set(bearer('staff-approver-a')).send({}));
      expect(approve.status).toBe(200);
      const st = state(cr);
      expect(st.holds.flat()).not.toContain('WRITE_QUOTA');
      expect([approve.body.states, approve.body.on_hold, st.status]).toEqual([['APPROVED', 'SCHEDULED'], false, 'SCHEDULED']);
    });

    it('(s3) rollback of a seeded MONITORING stub CR: 503 on the flag-off process, a rollback CR on the runtime stub', async () => {
      const { cr_id: cr } = seed<{ cr_id: string }>('monitoring_stub');
      const off = await request(server()).post(`/api/v1/meta-agent/change-requests/${cr}/rollback`).set(bearer('staff-admin-a')).send({});
      expect([off.status, off.body.error]).toEqual([503, 'reader_unavailable']);
      expect(state(cr).status).toBe('MONITORING');
      const on = await via(stubBase, () =>
        request(server()).post(`/api/v1/meta-agent/change-requests/${cr}/rollback`).set(bearer('staff-admin-a')).send({}));
      expect([on.status, on.body.outcome]).toEqual([200, 'created']);
      expect(on.body.rollback_cr_id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('(s4) cr_api down when the recommendation is accepted: still accepted, the CR stays DRAFT, policy pending', async () => {
      const { recommendation_id: rec } = seed<{ recommendation_id: string }>('recommendation', s.account);
      const dead = `http://127.0.0.1:${await freePort()}`;
      const res = await via(dead, () => accept(rec));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ ok: true, status: 'accepted_manual', created: true, change_request_policy: 'pending' });
      expect(res.body).not.toHaveProperty('change_request_status');
      expect(seed<RecState>('rec_state', rec)).toEqual({ status: 'accepted_manual', crs: [[res.body.change_request_id, 'DRAFT']] });
    });
  });
});
