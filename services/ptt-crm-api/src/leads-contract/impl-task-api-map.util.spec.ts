import { mapImplTaskActivationContext } from './impl-task-api-map.util';

describe('mapImplTaskActivationContext', () => {
  it('maps JS Date inputs to ISO (not Date.toString) for project + activation_sla', () => {
    const due = new Date('2026-11-23T11:18:19.000Z');
    const approved = new Date('2026-11-20T02:00:00.000Z');
    const now = new Date('2026-11-23T10:00:00.000Z');

    const out = mapImplTaskActivationContext(now, {
      activation_due_at: due,
      tasks_activated_at: null,
      baselineReviewedAt: approved,
      effectiveReviewedAt: approved,
      effectiveStatus: 'approved',
    });

    expect(out.activation_due_at).toBe('2026-11-23T11:18:19.000Z');
    expect(out.activation_sla.due_at).toBe('2026-11-23T11:18:19.000Z');
    expect(out.activation_sla.due_at).not.toMatch(/GMT|Indochina/);
    expect(out.tasks_activated_at).toBeNull();
  });
});