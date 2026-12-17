import {
  ensureWorkPlanItemUids,
  isMpWorkPlanSourceKey,
  normalizeWorkPlanItems,
  workPlanTaskSourceKey,
} from './marketing-plan-impl-tasks.util';

describe('marketing-plan-impl-tasks.util', () => {
  const staff = [
    { id: 11, name: 'An Nguyễn' },
    { id: 22, name: 'Bình Lê' },
  ];

  it('builds a stable source key namespaced away from impl-plan keys', () => {
    expect(workPlanTaskSourceKey(71, 'wp-1-des-01')).toBe('MP|71|wp-1-des-01');
    expect(isMpWorkPlanSourceKey('MP|71|wp-1-des-01', 71)).toBe(true);
    expect(isMpWorkPlanSourceKey('MP|71|wp-1-des-01', 8)).toBe(false);
    expect(isMpWorkPlanSourceKey('ADS|ADS-01-01|3')).toBe(false);
  });

  it('drops empty rows, resolves assignee by id or exact name, and assigns uids', () => {
    const items = normalizeWorkPlanItems(
      [
        { item_code: 'DES-01', title: 'Thiết kế', assignee_staff_id: 11, planned_hours: 4, deadline: '2026-12-01' },
        { title: 'Viết content', assignee_name: 'Bình Lê', qty: 2, est_hours: 3 },
        { title: '  ' },
        { uid: 'keep-me', title: 'Custom', assignee_name: 'Không có' },
      ],
      staff,
    );
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      uid: 'wp-1-des-01',
      item_code: 'DES-01',
      assignee_staff_id: 11,
      assignee_name: 'An Nguyễn',
      planned_hours: 4,
      deadline: '2026-12-01',
    });
    expect(items[1]).toMatchObject({ assignee_staff_id: 22, qty: 2, planned_hours: 3 });
    expect(items[2]).toMatchObject({ uid: 'keep-me', assignee_staff_id: null, assignee_name: 'Không có' });
  });

  it('is idempotent: the same items keep the same source keys after uid backfill', () => {
    const first = [{ title: 'Thiết kế landing', item_code: 'DES-01' }];
    const withUid = ensureWorkPlanItemUids(first);
    const again = ensureWorkPlanItemUids(withUid);
    expect(again[0].uid).toBe(withUid[0].uid);
    expect(workPlanTaskSourceKey(9, String(again[0].uid))).toBe(workPlanTaskSourceKey(9, String(withUid[0].uid)));
  });
});