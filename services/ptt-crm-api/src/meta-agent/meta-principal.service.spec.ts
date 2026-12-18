import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { MetaPrincipalService } from './meta-principal.service';
import { CLIENT_A1, CLIENT_A2, TENANT_A, TENANT_B, USER_A, fakePool, staffJwt, type Handler } from './meta-agent-testkit-spec';

function build(handler: Handler) {
  const { pool, calls } = fakePool(handler);
  const svc = new MetaPrincipalService({ databaseUrl: 'postgres://127.0.0.1/unused' } as never);
  (svc as unknown as { pool: unknown }).pool = pool;
  return { svc, calls };
}

function assignments(rows: Array<{ tenant_id: string; role_code: string }>, extra: Handler = () => undefined): Handler {
  return (text, values) => {
    if (text.includes('FROM tenant_role_assignments')) {
      expect(values).toEqual([USER_A]);
      return { rows };
    }
    if (text.includes('information_schema.columns')) return { rows: [] };
    return extra(text, values);
  };
}

describe('MetaPrincipalService', () => {
  it('staffUserInTenant: own tenant only when staff_users has tenant_id, never for a non-uuid', async () => {
    const { svc, calls } = build((text, values) => {
      if (text.includes('information_schema.columns')) return { rows: [{ '?column?': 1 }] };
      if (text.includes('FROM staff_users')) return { rows: values?.[1] === TENANT_A ? [{ '?column?': 1 }] : [] };
      return undefined;
    });
    expect(await svc.staffUserInTenant(USER_A, TENANT_A)).toBe(true);
    expect(await svc.staffUserInTenant(USER_A, TENANT_B)).toBe(false);
    const before = calls.length;
    expect(await svc.staffUserInTenant('not-a-uuid', TENANT_A)).toBe(false);
    expect(calls.length).toBe(before);
  });

  it('rejects a missing, refresh or chat-scoped token before any query', async () => {
    const { svc, calls } = build(() => undefined);
    await expect(svc.resolve(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.resolve(staffJwt(USER_A, { token_type: 'refresh' }))).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.resolve(staffJwt(USER_A, { scope: 'chat' }))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(calls).toEqual([]);
  });

  it('denies a user who has no tenant assignment (fail-closed)', async () => {
    const { svc } = build(assignments([]));
    await expect(svc.resolve(staffJwt(USER_A))).rejects.toMatchObject({ response: { error: 'tenant_scope_denied' } });
  });

  it('denies a user assigned in two tenants: the browser cannot pick one', async () => {
    const { svc } = build(
      assignments([
        { tenant_id: TENANT_A, role_code: 'approver' },
        { tenant_id: TENANT_B, role_code: 'approver' },
      ]),
    );
    await expect(svc.resolve(staffJwt(USER_A))).rejects.toMatchObject({ response: { error: 'tenant_ambiguous' } });
  });

  it('admin_tenant is tenant-wide, has the recommendation caps and loads no client list', async () => {
    const { svc, calls } = build(assignments([{ tenant_id: TENANT_A, role_code: 'admin_tenant' }]));
    const principal = await svc.resolve(staffJwt(USER_A));
    expect(principal).toMatchObject({ tenantId: TENANT_A, userId: USER_A, tenantWide: true, clientIds: [] });
    expect(principal.caps.has('meta_agent_rec:view')).toBe(true);
    expect(principal.caps.has('meta_agent_rec:decide')).toBe(true);
    expect(calls.some((call) => call.text.includes('staff_user_clients'))).toBe(false);
  });

  it('approver gets only the clients assigned inside the session tenant (join clients.tenant_id)', async () => {
    const { svc, calls } = build(
      assignments([{ tenant_id: TENANT_A, role_code: 'approver' }], (text, values) => {
        if (text.includes('FROM staff_user_clients suc')) {
          expect(text).toContain('JOIN clients c ON c.id = suc.client_id');
          expect(text).toContain('c.tenant_id = $2::uuid');
          expect(values).toEqual([USER_A, TENANT_A]);
          return { rows: [{ client_id: CLIENT_A1 }] };
        }
        return undefined;
      }),
    );
    const principal = await svc.resolve(staffJwt(USER_A));
    expect(principal.tenantWide).toBe(false);
    expect(principal.clientIds).toEqual([CLIENT_A1]);
    expect(calls.filter((call) => call.text.includes('staff_user_clients'))).toHaveLength(1);
  });

  it('media_buyer and account_manager get no recommendation caps (one constant decides this)', async () => {
    for (const role of ['media_buyer', 'account_manager', 'client_viewer']) {
      const { svc } = build(assignments([{ tenant_id: TENANT_A, role_code: role }], () => ({ rows: [] })));
      const principal = await svc.resolve(staffJwt(USER_A));
      expect(principal.caps.has('meta_agent_rec:view')).toBe(false);
      expect(principal.caps.has('meta_agent_rec:decide')).toBe(false);
    }
  });

  it('ignores an assignment row with an unknown role code', async () => {
    const { svc } = build(assignments([{ tenant_id: TENANT_A, role_code: 'root_everything' }], () => ({ rows: [] })));
    const principal = await svc.resolve(staffJwt(USER_A));
    expect(principal.caps.size).toBe(0);
  });

  it('when staff_users has a tenant column the staff user must belong to the same tenant', async () => {
    const handler: Handler = (text, values) => {
      if (text.includes('FROM tenant_role_assignments')) return { rows: [{ tenant_id: TENANT_A, role_code: 'approver' }] };
      if (text.includes('information_schema.columns')) return { rows: [{ '?column?': 1 }] };
      if (text.includes('FROM staff_users WHERE id')) {
        expect(values).toEqual([USER_A, TENANT_A]);
        return { rows: [], rowCount: 0 };
      }
      return { rows: [] };
    };
    const { svc } = build(handler);
    await expect(svc.resolve(staffJwt(USER_A))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a user id that is not a uuid cannot own a client assignment', async () => {
    const { svc } = build(
      (text) => (text.includes('FROM tenant_role_assignments') ? { rows: [{ tenant_id: TENANT_A, role_code: 'approver' }] } : { rows: [] }),
    );
    await expect(svc.resolve(staffJwt('42'))).rejects.toMatchObject({ response: { error: 'tenant_scope_denied' } });
  });

  it('exposes CLIENT_A2 only when assigned', async () => {
    const { svc } = build(
      assignments([{ tenant_id: TENANT_A, role_code: 'approver' }], (text) =>
        text.includes('FROM staff_user_clients suc') ? { rows: [{ client_id: CLIENT_A2 }] } : undefined,
      ),
    );
    expect((await svc.resolve(staffJwt(USER_A))).clientIds).toEqual([CLIENT_A2]);
  });
});
