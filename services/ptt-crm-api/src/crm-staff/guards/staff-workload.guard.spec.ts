import { StaffWorkloadViewGuard } from './staff-workload.guard';
import { workloadSalaryVisible } from './staff-workload.guard';

describe('staff workload guard helpers', () => {
  it('exports guard class', () => {
    expect(StaffWorkloadViewGuard).toBeDefined();
    expect(workloadSalaryVisible).toBeInstanceOf(Function);
  });
});