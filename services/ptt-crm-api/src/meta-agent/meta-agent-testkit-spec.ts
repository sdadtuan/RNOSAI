import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import type { MetaPrincipal } from './meta-principal.service';

/** Shared fixtures for the recommendation specs. Fake ids only, no real people or tokens. */
export const TENANT_A = '00000000-0000-4000-8000-00000000000a';
export const TENANT_B = '00000000-0000-4000-8000-00000000000b';
export const CLIENT_A1 = 'a1c10000-0000-4000-8000-0000000000a1';
export const CLIENT_A2 = 'a2c20000-0000-4000-8000-0000000000a2';
export const CLIENT_B1 = 'b1d10000-0000-4000-8000-0000000000b1';
export const USER_A = '11111111-0000-4000-8000-00000000000a';
export const USER_B = '22222222-0000-4000-8000-00000000000b';
export const REC_ID = '00000000-0000-4000-8000-0000000000c1';

export const VIEW_DECIDE = ['meta_agent_rec:view', 'meta_agent_rec:decide'];

export function staffJwt(sub: string, extra: Partial<StaffJwtPayload> = {}): StaffJwtPayload {
  return {
    sub,
    email: '',
    display_name: 'Test',
    position_id: 1,
    token_type: 'access',
    iat: 1,
    exp: 9999999999,
    ...extra,
  };
}

export function principal(overrides: Partial<MetaPrincipal> = {}): MetaPrincipal {
  return {
    userId: USER_A,
    tenantId: TENANT_A,
    roles: ['approver'],
    caps: new Set(VIEW_DECIDE),
    tenantWide: false,
    clientIds: [CLIENT_A1],
    ...overrides,
  };
}

export type Call = { text: string; values?: unknown[]; via: 'pool' | 'client' };
export type Handler = (text: string, values: unknown[] | undefined) => { rows?: unknown[]; rowCount?: number } | undefined;

/** A pool that records every statement and answers through `handler`. */
export function fakePool(handler: Handler = () => undefined) {
  const calls: Call[] = [];
  const run = (via: Call['via']) => async (text: string, values?: unknown[]) => {
    calls.push({ text, values, via });
    const out = handler(text, values) ?? {};
    return { rows: out.rows ?? [], rowCount: out.rowCount ?? (out.rows ? out.rows.length : 0) };
  };
  const pool = {
    query: jest.fn(run('pool')),
    connect: jest.fn(async () => ({ query: jest.fn(run('client')), release: jest.fn() })),
    end: jest.fn(),
  };
  return { pool, calls };
}
