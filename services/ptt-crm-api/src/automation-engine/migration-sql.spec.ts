import { readFileSync } from 'fs';
import { join } from 'path';

describe('automation engine migration', () => {
  const sql = readFileSync(join(__dirname, '../../../../deploy/sql/automation-engine-w1.sql'), 'utf8').toLowerCase();

  it('does not change existing workflow rows', () => {
    expect(sql).not.toContain('update automation_workflows');
    expect(sql).not.toContain('delete from automation_workflows');
    expect(sql).not.toContain("status = 'active'");
  });

  it('leaves project_id without a foreign key and documents the pgboss schema', () => {
    expect(sql).toContain('project_id uuid');
    expect(sql).not.toMatch(/references\s+seo_/);
    expect(sql).toContain('schema `pgboss`');
  });
});
