import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { SeoAgentController } from './seo-agent.controller';
import { SeoAgentService } from './seo-agent.service';

const SETTINGS = [{ section: 'crm_seo_aeo_settings', action: 'configure' }];
const RESTRICTED = { restricted: true, allowedClientIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] };
const OPEN = { restricted: false, allowedClientIds: [] as string[] };

function serviceFor(visible: string[]) {
  const searchCustomers = jest.fn(async (query: string, clientIds: string[] | null) => {
    if (clientIds == null) return visible.map((id) => ({ id, name: id }));
    return visible.filter((id) => id === query).map((id) => ({ id, name: id }));
  });
  const listCustomerProjects = jest.fn(async () => ({ available: true, projectCount: 0, tier: null, projects: [] as Array<{ id: string; name: string; status: string }> }));
  const insertCustomerProject = jest.fn(async (_id: string, name: string) => ({ id: '9', name }));
  const service = new SeoAgentService({ searchCustomers, listCustomerProjects, insertCustomerProject } as never);
  return { service, searchCustomers, listCustomerProjects, insertCustomerProject };
}

describe('customer project visibility matches onboarding permission', () => {
  it('lets a restricted user with SEO settings read and create a project before any site exists', async () => {
    const { service, searchCustomers, listCustomerProjects, insertCustomerProject } = serviceFor([]);
    const listed = await service.customerProjects('99', RESTRICTED, true);
    expect(listed?.available).toBe(true);
    const created = await service.createCustomerProject('99', 'Moi', RESTRICTED, true);
    expect(created).toEqual({ id: '9', name: 'Moi' });
    expect(searchCustomers).not.toHaveBeenCalled();
    expect(listCustomerProjects).toHaveBeenCalledWith('99');
    expect(insertCustomerProject).toHaveBeenCalledWith('99', 'Moi');
  });

  it('keeps a restricted user without SEO settings inside the client scope', async () => {
    const { service, searchCustomers } = serviceFor(['42']);
    await expect(service.customerProjects('99', RESTRICTED, false)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.createCustomerProject('99', 'Moi', RESTRICTED, false)).rejects.toMatchObject({ status: 403 });
    const listed = await service.customerProjects('42', RESTRICTED, false);
    expect(listed?.projects).toEqual([]);
    const created = await service.createCustomerProject('42', 'Trong pham vi', RESTRICTED, false);
    expect(created?.name).toBe('Trong pham vi');
    expect(searchCustomers).toHaveBeenCalledWith('99', RESTRICTED.allowedClientIds);
    expect(searchCustomers).toHaveBeenCalledWith('42', RESTRICTED.allowedClientIds);
  });

  it('leaves an unrestricted caller unchanged and still rejects a bad id', async () => {
    const { service, searchCustomers } = serviceFor(['42']);
    await service.customerProjects('42', OPEN, false);
    await service.createCustomerProject('42', 'Mo', OPEN, false);
    expect(searchCustomers).not.toHaveBeenCalled();
    await expect(service.customerProjects('0', OPEN, true)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.customerProjects('abc', RESTRICTED, true)).rejects.toMatchObject({ response: { error: 'invalid_customer_id' } });
    await expect(service.createCustomerProject('', 'Moi', RESTRICTED, true)).rejects.toMatchObject({ status: 400 });
  });
});

describe('customer project routes pass the onboarding flag once', () => {
  function controller(caps: Array<{ section: string; action: string }>) {
    const customerProjects = jest.fn(async () => ({ available: true, projectCount: 0, tier: null, projects: [] }));
    const createCustomerProject = jest.fn(async () => ({ id: '9', name: 'Moi' }));
    const searchCustomers = jest.fn(async () => []);
    const ctrl = new SeoAgentController(
      { customerProjects, createCustomerProject, searchCustomers } as never,
      { resolveForRequest: async () => RESTRICTED } as never,
      { me: async () => ({ caps, email: 'sales@example.test', position_code: 'sales' }) } as never,
      {} as never,
    );
    const req = { staffUser: { sub: '1', email: 'sales@example.test' } };
    return { ctrl, req, customerProjects, createCustomerProject, searchCustomers };
  }

  it('passes canOnboard from SEO settings, not from the position code', async () => {
    const allowed = controller(SETTINGS);
    await allowed.ctrl.customerProjects(allowed.req as never, '99');
    await allowed.ctrl.createProject(allowed.req as never, '99', { name: 'Moi' });
    expect(allowed.customerProjects).toHaveBeenCalledWith('99', RESTRICTED, true);
    expect(allowed.createCustomerProject).toHaveBeenCalledWith('99', 'Moi', RESTRICTED, true);
    await allowed.ctrl.customers(allowed.req as never, '');
    expect(allowed.searchCustomers).toHaveBeenCalledWith('', RESTRICTED, true);

    const denied = controller([]);
    await denied.ctrl.customerProjects(denied.req as never, '99');
    await denied.ctrl.createProject(denied.req as never, '99', { name: 'Moi' });
    expect(denied.customerProjects).toHaveBeenCalledWith('99', RESTRICTED, false);
    expect(denied.createCustomerProject).toHaveBeenCalledWith('99', 'Moi', RESTRICTED, false);
  });
});
