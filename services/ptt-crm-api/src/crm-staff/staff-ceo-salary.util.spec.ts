import { stripMonthlySalaryFromStaffRow } from './staff-ceo-salary.util';

describe('stripMonthlySalaryFromStaffRow', () => {
  it('removes monthly_salary_vnd', () => {
    const out = stripMonthlySalaryFromStaffRow({ id: 1, monthly_salary_vnd: 10_000_000 });
    expect(out).toEqual({ id: 1 });
  });
});