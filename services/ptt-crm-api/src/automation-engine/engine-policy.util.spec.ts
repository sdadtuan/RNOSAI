import {
  concurrencyBlocked,
  eventMatchesWorkflow,
  executionIdempotencyKey,
  isLeadUpdateField,
  queueStartAfterSeconds,
  retryDelayMs,
  workflowInClientScope,
} from './engine-policy.util';

describe('automation engine policy', () => {
  it('keeps the same idempotency key for the same event and backs off retries', () => {
    const key = executionIdempotencyKey({
      workflowId: 'wf',
      trigger: 'lead.created',
      entityType: 'lead',
      entityId: '9',
    });
    expect(key).toBe('wf:lead.created:lead:9:');
    expect(executionIdempotencyKey({
      workflowId: 'wf',
      trigger: 'lead.created',
      entityType: 'lead',
      entityId: '9',
    })).toBe(key);
    expect(retryDelayMs(1, 1000)).toBe(1000);
    expect(retryDelayMs(2, 1000)).toBe(2000);
    expect(retryDelayMs(3, 1000)).toBe(4000);
    expect(queueStartAfterSeconds(172800)).toBe(172800);
    expect(queueStartAfterSeconds(-5)).toBe(0);
  });

  it('matches lead.created and lead.status_changed only on active event workflows', () => {
    const workflow = {
      status: 'active',
      trigger_type: 'event',
      definition_json: { trigger_event: 'lead.created' },
      client_id: 'client-a',
    };
    expect(eventMatchesWorkflow(workflow, 'lead.created')).toBe(true);
    expect(eventMatchesWorkflow({ ...workflow, status: 'draft' }, 'lead.created')).toBe(false);
    expect(
      eventMatchesWorkflow(
        { ...workflow, definition_json: { trigger_event: 'lead.status_changed' } },
        'lead.status_changed',
      ),
    ).toBe(true);
    expect(eventMatchesWorkflow(workflow, 'lead.status_changed')).toBe(false);
    expect(workflowInClientScope(workflow, ['client-a'])).toBe(true);
    expect(workflowInClientScope(workflow, ['client-b'])).toBe(false);
    expect(workflowInClientScope({ client_id: null }, ['client-a'])).toBe(false);
    expect(workflowInClientScope(workflow, undefined)).toBe(true);
  });

  it('filters list and run with staff-client-scope', () => {
    expect(workflowInClientScope({ client_id: 'client-a' }, ['client-a'])).toBe(true);
    expect(workflowInClientScope({ client_id: 'client-a' }, ['client-b'])).toBe(false);
    expect(workflowInClientScope({ client_id: null }, ['client-a'])).toBe(false);
  });

  it('whitelists lead fields and counts concurrency', () => {
    expect(isLeadUpdateField('source')).toBe(true);
    expect(isLeadUpdateField('status')).toBe(false);
    expect(concurrencyBlocked(1, 1)).toBe(true);
    expect(concurrencyBlocked(0, 1)).toBe(false);
  });
});
