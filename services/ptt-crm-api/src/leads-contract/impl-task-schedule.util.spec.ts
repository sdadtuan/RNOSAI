import {
  bookedHoursOnWorkingDays,
  DUE_EARLY_WARNING,
  earliestFreeWorkingInstant,
  placeTaskQueue,
  scheduleFromStart,
  upcomingWorkingYmds,
} from './impl-task-schedule.util';
import {
  buildBusinessCalendar,
  businessCalendar,
  businessDayHours,
  ictDate,
  resetBusinessCalendars,
} from '../leads-funnel/business-hours.util';

function at(year: number, month: number, day: number, hour: number, minute: number): Date {
  return ictDate(year, month - 1, day, hour * 60 + minute);
}

describe('marketing business calendar reused by task scheduling', () => {
  afterEach(() => resetBusinessCalendars());

  it('uses Asia/Saigon Mon–Fri 08:30–18:30 and a 10 hour day', () => {
    const cal = businessCalendar('marketing');
    expect(cal.startMin).toBe(8 * 60 + 30);
    expect(cal.endMin).toBe(18 * 60 + 30);
    expect([...cal.days]).toEqual([1, 2, 3, 4, 5]);
    expect(businessDayHours(cal)).toBe(10);
    expect(cal.holidays).toEqual([]);
  });
});

describe('scheduleFromStart', () => {
  const cal = businessCalendar('marketing');

  it('fits 1.5h today after 17:00 and finishes the rest at 11:00 next workday', () => {
    const placed = scheduleFromStart(at(2026, 11, 23, 17, 0), 4, cal);
    expect(placed.start.toISOString()).toBe(at(2026, 11, 23, 17, 0).toISOString());
    expect(placed.due.toISOString()).toBe(at(2026, 11, 24, 11, 0).toISOString());
  });

  it('uses a zero-duration slot when planned hours are missing or 0', () => {
    const start = at(2026, 11, 23, 9, 0);
    expect(scheduleFromStart(start, 0, cal).due.toISOString()).toBe(scheduleFromStart(start, 0, cal).start.toISOString());
    expect(scheduleFromStart(start, null, cal).due.toISOString()).toBe(at(2026, 11, 23, 9, 0).toISOString());
  });
});

describe('earliest free working instant', () => {
  const cal = businessCalendar('marketing');

  it('starts the next workday at 08:30 when today is already a full 10h', () => {
    const booked = [{ start: at(2026, 11, 23, 8, 30), end: at(2026, 11, 23, 18, 30) }];
    const free = earliestFreeWorkingInstant(at(2026, 11, 23, 8, 0), booked, cal);
    expect(free.toISOString()).toBe(at(2026, 11, 24, 8, 30).toISOString());
  });

  it('skips a weekend to Monday 08:30', () => {
    const free = earliestFreeWorkingInstant(at(2026, 11, 28, 10, 0), [], cal);
    expect(free.toISOString()).toBe(at(2026, 11, 30, 8, 30).toISOString());
  });

  it('skips a holiday to the next working morning', () => {
    const holiday = buildBusinessCalendar({
      days: [1, 2, 3, 4, 5],
      start: '08:30',
      end: '18:30',
      holidays: ['2026-11-24'],
    });
    const free = earliestFreeWorkingInstant(at(2026, 11, 24, 9, 0), [], holiday);
    expect(free.toISOString()).toBe(at(2026, 11, 25, 8, 30).toISOString());
  });
});

describe('placeTaskQueue', () => {
  const cal = businessCalendar('marketing');

  it('starts the second 6h task when the first is scheduled to finish', () => {
    const placed = placeTaskQueue(
      at(2026, 11, 23, 8, 0),
      new Map(),
      [
        { id: 'b', assigneeId: 7, plannedHours: 6, sortOrder: 2 },
        { id: 'a', assigneeId: 7, plannedHours: 6, sortOrder: 1 },
      ],
      cal,
    );
    const first = placed.find((row) => row.id === 'a');
    const second = placed.find((row) => row.id === 'b');
    expect(first?.start.toISOString()).toBe(at(2026, 11, 23, 8, 30).toISOString());
    expect(first?.due.toISOString()).toBe(at(2026, 11, 23, 14, 30).toISOString());
    expect(second?.start.toISOString()).toBe(first?.due.toISOString());
    expect(second?.due.toISOString()).toBe(at(2026, 11, 24, 10, 30).toISOString());
  });

  it('keeps a leader due that is earlier than the calendar finish and warns', () => {
    const early = at(2026, 11, 23, 10, 0);
    const placed = placeTaskQueue(
      at(2026, 11, 23, 8, 0),
      new Map(),
      [{ id: 'a', assigneeId: 7, plannedHours: 6, sortOrder: 1, overrideDue: early }],
      cal,
    );
    expect(placed[0].due.toISOString()).toBe(early.toISOString());
    expect(placed[0].overridden).toBe(true);
    expect(placed[0].warning).toBe(DUE_EARLY_WARNING);
    expect(placed[0].start.toISOString()).toBe(at(2026, 11, 23, 8, 30).toISOString());
  });

  it('does not start before notBefore when a predecessor pin is later than the queue', () => {
    const pin = at(2026, 11, 24, 9, 0);
    const placed = placeTaskQueue(
      at(2026, 11, 23, 8, 30),
      new Map(),
      [{ id: 'a', assigneeId: 7, plannedHours: 1, sortOrder: 1, notBefore: pin }],
      cal,
    );
    expect(placed[0].start.toISOString()).toBe(pin.toISOString());
    expect(placed[0].due.toISOString()).toBe(at(2026, 11, 24, 10, 0).toISOString());
  });

  it('rolls a holiday between the leftover hours', () => {
    const holiday = buildBusinessCalendar({
      days: [1, 2, 3, 4, 5],
      start: '08:30',
      end: '18:30',
      holidays: ['2026-11-24'],
    });
    const placed = scheduleFromStart(at(2026, 11, 23, 17, 0), 4, holiday);
    expect(placed.due.toISOString()).toBe(at(2026, 11, 25, 11, 0).toISOString());
  });
});

describe('working-day load', () => {
  const cal = businessCalendar('marketing');

  it('counts 6h on the start day against a 10h capacity', () => {
    const days = bookedHoursOnWorkingDays(
      at(2026, 11, 23, 8, 0),
      [{ start: at(2026, 11, 23, 8, 30), end: at(2026, 11, 23, 14, 30) }],
      2,
      cal,
    );
    expect(days[0]).toEqual({ date: '2026-11-23', booked_hours: 6, capacity_hours: 10 });
    expect(days[1].date).toBe('2026-11-24');
    expect(days[1].booked_hours).toBe(0);
    expect(upcomingWorkingYmds(at(2026, 11, 28, 12, 0), 1, cal)).toEqual(['2026-11-30']);
  });
});
