import { diffInheritedSeed } from './marketing-execution.seed';
import { hoursPatchError } from './marketing-execution.actuals';
import { workPlanTaskSourceKey } from '../marketing-plans/marketing-plan-impl-tasks.util';
import {
  ITEM_ASSIGNEE_PATCH_ERROR,
  applyItemStaffing,
  assigneeForNewItem,
  itemAssigneePatchError,
  itemDuePatchError,
  resolveItemStaffing,
  taskPlanPatchError,
  teamStaffIds,
  workPlanSeedIsPending,
  type StaffItemRef,
  type StaffTaskRef,
} from './marketing-execution.staffing';

function task(partial: Partial<StaffTaskRef> & Pick<StaffTaskRef, 'id' | 'group_code' | 'assignee_staff_id'>): StaffTaskRef {
  return {
    item_code: partial.item_code ?? '',
    title: partial.title ?? '',
    assignee_name: partial.assignee_name ?? `NV ${partial.assignee_staff_id}`,
    deadline: partial.deadline ?? null,
    group_name: partial.group_name ?? '',
    ...partial,
  };
}

function item(partial: Partial<StaffItemRef> & Pick<StaffItemRef, 'kind' | 'code' | 'title'>): StaffItemRef {
  return { group_code: null, task_id: null, ...partial };
}

describe('marketing-execution staffing', () => {
  const plan72 = [
    task({ id: 1, group_code: 'ADS', item_code: 'ADS-01-01', title: 'Tiếp nhận mục tiêu', assignee_staff_id: 113, assignee_name: 'Đức', deadline: '2026-12-05' }),
    task({ id: 2, group_code: 'ADS', item_code: 'ADS-02-03', title: 'Phân tích đối thủ', assignee_staff_id: 113, assignee_name: 'Đức', deadline: '2026-12-14' }),
    task({ id: 3, group_code: 'CRM', item_code: 'CRM-01-01', title: 'Tiếp nhận yêu cầu CRM', assignee_staff_id: 119, assignee_name: 'Huy', deadline: '2026-12-06' }),
    task({ id: 4, group_code: 'CS', item_code: 'CS-01-01', title: 'Tiếp nhận nội dung', assignee_staff_id: 118, assignee_name: 'Châu', deadline: '2026-12-03' }),
    task({ id: 5, group_code: 'CS', item_code: 'CS-03-02', title: 'Chiến lược nội dung', assignee_staff_id: 125, assignee_name: 'Khôi', deadline: '2026-12-15' }),
  ];

  const adsItems = [
    item({ kind: 'ads', code: 'ADS-001', title: 'Facebook — Nhận diện' }),
    item({ kind: 'ads', code: 'ADS-002', title: 'TikTok — Lượt xem video' }),
  ];

  it('inherits one group assignee onto every ads row', () => {
    for (const row of adsItems) {
      const hit = resolveItemStaffing(row, plan72);
      expect(hit).toMatchObject({
        assignee_staff_id: 113,
        assignee_name: 'Đức',
        source_kind: 'group',
        source_label: 'Từ Marketing Plan',
        fallback: false,
        task_id: null,
      });
    }
  });

  it('inherits the single CRM task assignee onto CRM rows', () => {
    const rows = [
      item({ kind: 'crm', code: 'CRM-001', title: 'Lead hợp lệ' }),
      item({ kind: 'crm', code: 'CRM-002', title: 'Lịch hẹn / tư vấn' }),
    ];
    for (const row of rows) {
      expect(resolveItemStaffing(row, plan72)).toMatchObject({
        assignee_staff_id: 119,
        assignee_name: 'Huy',
        source_kind: 'group',
        source_label: 'Từ Marketing Plan',
        fallback: false,
        task_id: 3,
      });
    }
  });

  it('does not guess a person when the content group has two assignees', () => {
    const rows = [
      item({ kind: 'content', code: 'CNT-001', title: 'Giới thiệu linh vật' }),
      item({ kind: 'content', code: 'CNT-002', title: 'Top 5 vị trà' }),
    ];
    for (const row of rows) {
      const hit = resolveItemStaffing(row, plan72);
      expect(hit.assignee_staff_id).toBeNull();
      expect(hit.fallback).toBe(true);
      expect(hit.assignee_staff_id).not.toBe(118);
      expect(hit.assignee_staff_id).not.toBe(125);
      expect(hit.group_people).toEqual([
        { staff_id: 118, name: 'Châu' },
        { staff_id: 125, name: 'Khôi' },
      ]);
      expect(hit.source_label).toBe('Nhóm phụ trách: Châu, Khôi — Từ Marketing Plan');
    }
  });

  it('does not inherit BI staff or a leftover typed assignee when the plan has only BI tasks', () => {
    const biOnly = [
      task({ id: 10, group_code: 'BI', item_code: 'BI-01-01', title: 'Logo', assignee_staff_id: 2, assignee_name: 'Khoa' }),
      task({ id: 11, group_code: 'BI', item_code: 'BI-01-02', title: 'Brand', assignee_staff_id: 4, assignee_name: 'Khánh' }),
      task({ id: 12, group_code: 'BI', item_code: 'BI-01-03', title: 'Guide', assignee_staff_id: 5, assignee_name: 'My' }),
    ];
    const leftover = {
      ...item({ kind: 'ads', code: 'ADS-001', title: '123123123', group_code: 'ADS' }),
      assignee_staff_id: 120,
      assignee_name: 'Bùi Thị Mai',
    };
    const ads = applyItemStaffing(leftover, biOnly);
    expect(ads.assignee_staff_id).toBeNull();
    expect(ads.assignee_name).toBe('');
    expect(ads.staffing).toMatchObject({ source_kind: 'none', source_label: '', fallback: true, assignee_staff_id: null });
    expect(ads.staffing.source_label).not.toBe('Từ Marketing Plan');

    const content = resolveItemStaffing(item({ kind: 'content', code: 'CNT-001', title: '123123' }), biOnly);
    const crm = resolveItemStaffing(item({ kind: 'crm', code: 'CRM-001', title: 'Lead hợp lệ' }), biOnly);
    expect(content.assignee_staff_id).toBeNull();
    expect(crm.assignee_staff_id).toBeNull();
    expect(content.fallback).toBe(true);
    expect(crm.fallback).toBe(true);
  });

  it('rejects item assignee writes and task assignee or deadline writes, and still allows status and hours', () => {
    expect(itemAssigneePatchError({ assignee_staff_id: 120 })).toBe(ITEM_ASSIGNEE_PATCH_ERROR);
    expect(itemAssigneePatchError({ assignee_staff_id: null })).toMatch(/Giao nhân sự trong Marketing Plan hoặc gửi đề xuất thay đổi/);
    expect(itemAssigneePatchError({ title: 'Bài mới' })).toBeNull();
    expect(itemDuePatchError(true)).toMatch(/Marketing Plan/);
    expect(itemDuePatchError(false)).toBeNull();
    expect(assigneeForNewItem({ assignee_staff_id: 120 })).toBeNull();

    expect(taskPlanPatchError({ assignee_staff_id: 113 })).toBeTruthy();
    expect(taskPlanPatchError({ deadline: '2026-12-20' })).toBeTruthy();
    expect(taskPlanPatchError({ status: 'DANG_THUC_HIEN' })).toBeNull();
    expect(taskPlanPatchError({ actual_hours: 2 })).toBeNull();
    expect(taskPlanPatchError({ blocker: '' })).toBeNull();
    expect(hoursPatchError(false)).toBeNull();
    expect(hoursPatchError(true)).toMatch(/nhật ký/);
  });

  it('builds the team from plan task staff and inherited item staff, not a leftover typed assignee', () => {
    const biOnly = [
      task({ id: 10, group_code: 'BI', item_code: 'BI-001', title: 'Logo', assignee_staff_id: 2, assignee_name: 'Khoa' }),
      task({ id: 11, group_code: 'BI', item_code: 'BI-002', title: 'Brand', assignee_staff_id: 4, assignee_name: 'Khánh' }),
      task({ id: 12, group_code: 'BI', item_code: 'BI-003', title: 'Guide', assignee_staff_id: 5, assignee_name: 'My' }),
    ];
    const shaped = [
      applyItemStaffing({ ...item({ kind: 'ads', code: 'ADS-001', title: '123123123' }), assignee_staff_id: 120 }, biOnly),
      applyItemStaffing(item({ kind: 'content', code: 'CNT-001', title: '123123' }), biOnly),
      applyItemStaffing(item({ kind: 'crm', code: 'CRM-001', title: 'Lead hợp lệ' }), biOnly),
    ];
    expect(teamStaffIds(biOnly, shaped)).toEqual([2, 4, 5]);
    expect(teamStaffIds(biOnly, shaped)).not.toContain(120);

    const inherited = [
      applyItemStaffing(adsItems[0], plan72),
      applyItemStaffing(item({ kind: 'crm', code: 'CRM-001', title: 'Lead hợp lệ' }), plan72),
      applyItemStaffing(item({ kind: 'content', code: 'CNT-001', title: 'Giới thiệu linh vật' }), plan72),
    ];
    const team = teamStaffIds(plan72, inherited);
    expect(team).toEqual(expect.arrayContaining([113, 119, 118, 125]));
    expect(team).not.toContain(120);
  });

  it('still inserts nothing on a 108-shaped reopen when every work-plan task already exists', () => {
    const sections = {
      content: { content: { topics: [{ id: 'x', name: '123123', channel: '12312' }] } },
      media: { content: { monthly_budget_rows: [{ channel: '123123123' }] } },
      crm_conversion: { content: { funnel: { valid_leads: 1, bookings: 1, visits: 1, used: 1 } } },
      kpi: { content: { kpis: [{ name: '1', target: '123' }] } },
      work_plan: { content: { items: [{ uid: 'bi-1', title: 'Logo', group_code: 'BI', item_code: 'BI-001' }] } },
      brief: { content: {} },
    };
    const diff = diffInheritedSeed({
      sections,
      existingItems: [
        { kind: 'ads', code: 'ADS-001', channel: '123123123', title: '123123123', data: { source: 'mp05', budget_vnd: 123120, spend_vnd: 31223123 } },
        { kind: 'content', code: 'CNT-001', channel: '12312', title: '123123', data: { source: 'mp04', topic_id: 'x' } },
        { kind: 'crm', code: 'CRM-001', title: 'Lead hợp lệ', data: { source: 'mp06', funnel_key: 'valid_leads', target: 1 } },
        { kind: 'crm', code: 'CRM-002', title: 'Lịch hẹn / tư vấn', data: { funnel_key: 'bookings' } },
        { kind: 'crm', code: 'CRM-003', title: 'Gặp / tham quan', data: { funnel_key: 'visits' } },
        { kind: 'crm', code: 'CRM-004', title: 'Chuyển đổi (mua / sử dụng)', data: { funnel_key: 'used' } },
      ],
      existingKpis: [{ source: 'mp', name: '1' }],
    });
    expect(diff.items).toEqual([]);
    expect(diff.kpis).toEqual([]);

    const uids = Array.from({ length: 44 }, (_, i) => `bi-${i + 1}`);
    const existing = new Set(uids.map((uid) => workPlanTaskSourceKey(73, uid)));
    const pending = uids.filter((uid) => workPlanSeedIsPending(73, { uid }, existing));
    expect(pending).toEqual([]);
  });

  it('prefers a direct task link, then item code, and keeps media on the video group', () => {
    const tasks = [
      task({ id: 8, group_code: 'VID', item_code: 'VID-01', title: 'Quay TVC', assignee_staff_id: 40, assignee_name: 'Lan', deadline: '2026-12-01' }),
      task({ id: 9, group_code: 'ADS', item_code: 'ADS-001', title: 'Facebook', assignee_staff_id: 50, assignee_name: 'Nam' }),
    ];
    expect(resolveItemStaffing(item({ kind: 'media', code: 'VID-009', title: 'Khác', task_id: 8 }), tasks)).toMatchObject({
      assignee_staff_id: 40,
      source_kind: 'task',
      fallback: false,
      task_id: 8,
      deadline: '2026-12-01',
    });
    expect(resolveItemStaffing(item({ kind: 'ads', code: 'ADS-001', title: 'Tên khác' }), tasks)).toMatchObject({
      assignee_staff_id: 50,
      source_kind: 'item_code',
      task_id: 9,
    });
    expect(resolveItemStaffing(item({ kind: 'media', code: 'VID-002', title: 'Video khác' }), tasks)).toMatchObject({
      assignee_staff_id: 40,
      source_kind: 'group',
      task_id: 8,
    });
  });

  it('names every person in a multi-person group without picking one, in stable id order', () => {
    const tasks = [
      task({ id: 3, group_code: 'CS', item_code: 'CS-09', title: 'Bài C', assignee_staff_id: 125, assignee_name: 'Khôi' }),
      task({ id: 1, group_code: 'CS', item_code: 'CS-01', title: 'Bài A', assignee_staff_id: 118, assignee_name: 'Châu' }),
      task({ id: 2, group_code: 'CS', item_code: 'CS-02', title: 'Bài B', assignee_staff_id: 118, assignee_name: 'Châu' }),
      task({ id: 4, group_code: 'CS', item_code: 'CS-03', title: 'Chưa giao', assignee_staff_id: null, assignee_name: '' }),
    ];
    const hit = resolveItemStaffing(item({ kind: 'content', code: 'CNT-009', title: 'Bài mới' }), tasks);
    expect(hit.assignee_staff_id).toBeNull();
    expect(hit.assignee_name).toBe('');
    expect(hit.fallback).toBe(true);
    expect(hit.task_id).toBeNull();
    expect(hit.group_people).toEqual([
      { staff_id: 118, name: 'Châu' },
      { staff_id: 125, name: 'Khôi' },
    ]);
    expect(hit.source_label).toBe('Nhóm phụ trách: Châu, Khôi — Từ Marketing Plan');
    const shaped = applyItemStaffing(item({ kind: 'content', code: 'CNT-009', title: 'Bài mới' }), tasks);
    expect(shaped.assignee_staff_id).toBeNull();
    expect(shaped.assignee_name).toBe('');
  });

  it('keeps Chưa giao when the service group has no assigned person', () => {
    const tasks = [
      task({ id: 1, group_code: 'ADS', item_code: 'ADS-01', title: 'A', assignee_staff_id: null, assignee_name: '' }),
      task({ id: 2, group_code: 'ADS', item_code: 'ADS-02', title: 'B', assignee_staff_id: null, assignee_name: '' }),
    ];
    const hit = resolveItemStaffing(item({ kind: 'ads', code: 'ADS-009', title: 'Khác' }), tasks);
    expect(hit).toMatchObject({ assignee_staff_id: null, source_kind: 'none', source_label: '', fallback: true, group_people: [] });
  });

  it('does not turn two different people on the same item code into one assignee', () => {
    const tasks = [
      task({ id: 1, group_code: 'ADS', item_code: 'ADS-001', title: 'A', assignee_staff_id: 11, assignee_name: 'Bình' }),
      task({ id: 2, group_code: 'ADS', item_code: 'ADS-001', title: 'B', assignee_staff_id: 10, assignee_name: 'An' }),
    ];
    const hit = resolveItemStaffing(item({ kind: 'ads', code: 'ADS-001', title: 'Khác' }), tasks);
    expect(hit.assignee_staff_id).toBeNull();
    expect(hit.fallback).toBe(true);
    expect(hit.group_people).toEqual([
      { staff_id: 10, name: 'An' },
      { staff_id: 11, name: 'Bình' },
    ]);
    expect(hit.source_label).toBe('Nhóm phụ trách: An, Bình — Từ Marketing Plan');
  });
});
