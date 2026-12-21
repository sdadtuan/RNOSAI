import { businessCalendar } from '../leads-funnel/business-hours.util';
import { ictDate } from '../leads-funnel/business-hours.util';
import {
  assertSubmitEvidence,
  hasDependencyCycle,
  ImplSubmitEvidenceError,
  placeTasksRespectingPredecessors,
  planRowsHaveDependencyCycle,
  shiftedStartAfterPredecessor,
  taskHasLateRisk,
  taskIsWaiting,
} from './impl-task-deps.util';

function at(year: number, month: number, day: number, hour: number, minute: number): Date {
  return ictDate(year, month - 1, day, hour * 60 + minute);
}

describe('submit evidence', () => {
  it('requires a description and a file or an http(s) link', () => {
    expect(() => assertSubmitEvidence({ evidence_note: '  ' })).toThrow(ImplSubmitEvidenceError);
    expect(() => assertSubmitEvidence({ evidence_note: '  ' })).toThrow('Vui lòng nhập mô tả.');
    expect(() => assertSubmitEvidence({ evidence_note: 'Đã xong', evidence_links: ['ftp://x'] })).toThrow(
      'Cần ít nhất 1 file hoặc 1 link.',
    );
    expect(assertSubmitEvidence({ evidence_note: ' Đã xong ', evidence_links: ['https://example.com/a'] }).note).toBe(
      'Đã xong',
    );
    expect(
      assertSubmitEvidence({
        evidence_note: 'Đã xong',
        attachments: [{ data_base64: 'YQ==' }],
      }).links,
    ).toEqual([]);
    expect(
      assertSubmitEvidence({
        evidence_note: 'Đã xong',
        evidence_links: ['http://files.local/1'],
      }).links,
    ).toEqual(['http://files.local/1']);
  });
});

describe('dependency cycles', () => {
  it('rejects self links and cycles', () => {
    expect(hasDependencyCycle([{ id: 'a', preds: ['a'] }])).toBe(true);
    expect(
      hasDependencyCycle([
        { id: 'a', preds: ['b'] },
        { id: 'b', preds: ['a'] },
      ]),
    ).toBe(true);
    expect(planRowsHaveDependencyCycle([{ predecessor_indexes: [1] }, { predecessor_indexes: [0] }])).toBe(true);
    expect(
      hasDependencyCycle([
        { id: 'a', preds: [] },
        { id: 'b', preds: ['a'] },
      ]),
    ).toBe(false);
    expect(planRowsHaveDependencyCycle([{ predecessor_indexes: [] }, { predecessor_indexes: [0] }])).toBe(false);
  });
});

describe('waiting and late risk', () => {
  const start = at(2026, 11, 24, 9, 0);
  const due = at(2026, 11, 24, 11, 0);

  it('waits only while a predecessor is not finished and the task is still CHO_NHAN', () => {
    expect(taskIsWaiting('CHO_NHAN', ['HOAN_THANH'])).toBe(false);
    expect(taskIsWaiting('CHO_NHAN', ['DANG_THUC_HIEN'])).toBe(true);
    expect(taskIsWaiting('CHO_NHAN', [])).toBe(false);
    expect(taskIsWaiting('DANG_THUC_HIEN', ['CHO_NHAN'])).toBe(false);
  });

  it('flags late risk when a predecessor is overdue or finishes after this start', () => {
    expect(
      taskHasLateRisk(at(2026, 11, 24, 12, 0), start, [
        { status: 'DANG_THUC_HIEN', dueAt: due, completedAt: null },
      ]),
    ).toBe(true);
    expect(
      taskHasLateRisk(at(2026, 11, 24, 8, 0), start, [
        { status: 'CHO_NHAN', dueAt: at(2026, 11, 24, 15, 0), completedAt: null },
      ]),
    ).toBe(true);
    expect(
      taskHasLateRisk(at(2026, 11, 24, 16, 0), start, [
        { status: 'HOAN_THANH', dueAt: due, completedAt: at(2026, 11, 24, 8, 0) },
      ]),
    ).toBe(false);
  });

  it('moves a not-yet-accepted start up to the predecessor finish and leaves a later start', () => {
    expect(shiftedStartAfterPredecessor(at(2026, 11, 24, 8, 30), at(2026, 11, 24, 11, 0))?.toISOString()).toBe(
      at(2026, 11, 24, 11, 0).toISOString(),
    );
    expect(shiftedStartAfterPredecessor(at(2026, 11, 24, 14, 0), at(2026, 11, 24, 11, 0))).toBeNull();
    expect(shiftedStartAfterPredecessor(null, at(2026, 11, 24, 11, 0))?.toISOString()).toBe(
      at(2026, 11, 24, 11, 0).toISOString(),
    );
  });
});

describe('scheduling respects predecessor finish', () => {
  it('starts the dependent after the predecessor due even on another assignee', () => {
    const cal = businessCalendar('marketing');
    const floor = at(2026, 11, 23, 8, 30);
    const placed = placeTasksRespectingPredecessors(
      floor,
      new Map(),
      [
        { id: 'b', assigneeId: 2, plannedHours: 1, sortOrder: 0, predecessorIds: ['a'] },
        { id: 'a', assigneeId: 1, plannedHours: 2, sortOrder: 1 },
      ],
      cal,
    );
    const a = placed.find((slot) => slot.id === 'a');
    const b = placed.find((slot) => slot.id === 'b');
    expect(a?.start.toISOString()).toBe(floor.toISOString());
    expect(a?.due.toISOString()).toBe(at(2026, 11, 23, 10, 30).toISOString());
    expect(b?.start.toISOString()).toBe(at(2026, 11, 23, 10, 30).toISOString());
  });

  it('uses a completed predecessor finish when it is later than the queue', () => {
    const cal = businessCalendar('marketing');
    const pin = at(2026, 11, 25, 14, 0);
    const placed = placeTasksRespectingPredecessors(
      at(2026, 11, 23, 8, 30),
      new Map(),
      [{ id: 'b', assigneeId: 2, plannedHours: 1, sortOrder: 0, notBefore: pin }],
      cal,
    );
    expect(placed[0].start.toISOString()).toBe(pin.toISOString());
  });
});
