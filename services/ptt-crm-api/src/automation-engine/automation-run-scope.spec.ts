import { ForbiddenException } from '@nestjs/common';
import { AutomationEngineController } from './automation-engine.controller';

describe('runNow client scope', () => {
  const repo = { findWorkflow: jest.fn() };
  const clientScope = { resolveForRequest: jest.fn() };
  const controller = new AutomationEngineController(repo as never, {} as never, clientScope as never, {} as never);

  it('returns 403 when scoped staff run a workflow with no client', async () => {
    repo.findWorkflow.mockResolvedValue({
      id: 'wf-1',
      status: 'active',
      client_id: null,
      customer_id: null,
      project_id: null,
    });
    clientScope.resolveForRequest.mockResolvedValue({
      restricted: true,
      allowedClientIds: ['11111111-1111-4111-8111-111111111111'],
    });
    await expect(
      controller.runNow({ staffAuthVia: 'jwt', staffUser: { sub: 'u1' } } as never, 'wf-1', {}),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
