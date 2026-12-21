import {
  implKpiAssigneeRollupParams,
  implKpiLeaderReviewParams,
  implKpiRevisionParams,
  IMPL_KPI_TZ,
} from './staff-impl-kpi.pg.util';

describe('impl KPI SQL builders', () => {
  it('revision params are typed and SQL uses explicit casts', () => {
    const { sql, params } = implKpiRevisionParams('2026-11');
    expect(params).toEqual([IMPL_KPI_TZ, 2026, 11]);
    expect(typeof params[0]).toBe('string');
    expect(typeof params[1]).toBe('number');
    expect(sql).toContain('$1::text');
    expect(sql).toContain('$2::int');
    expect(sql).toContain('$3::int');
    expect(sql).not.toMatch(/\$4/);
  });

  it('revision with staff_id adds bigint bind', () => {
    const { sql, params } = implKpiRevisionParams('2026-11', 2);
    expect(params).toEqual([IMPL_KPI_TZ, 2026, 11, 2]);
    expect(sql).toContain('$4::bigint');
  });

  it('leader review params are typed', () => {
    const { sql, params } = implKpiLeaderReviewParams('2026-11', null);
    expect(params).toEqual([IMPL_KPI_TZ, 2026, 11]);
    expect(sql).toContain('AT TIME ZONE $1::text');
  });

  it('assignee rollup uses month ints, tz text, optional staff bigint', () => {
    const noStaff = implKpiAssigneeRollupParams('2026-11');
    expect(noStaff.params).toEqual([2026, 11, IMPL_KPI_TZ, null, null]);
    expect(noStaff.sql).toContain('$1::int');
    expect(noStaff.sql).toContain('$3::text');
    expect(noStaff.sql).toContain('$4::bigint IS NULL');
    expect(noStaff.sql).toContain('$5::bigint IS NULL');

    const oneStaff = implKpiAssigneeRollupParams('2026-11', 7);
    expect(oneStaff.params).toEqual([2026, 11, IMPL_KPI_TZ, 7, 7]);
  });
});