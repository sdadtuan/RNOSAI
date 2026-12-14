import { readFileSync } from 'fs';
import { join } from 'path';
import {
  automationApproverSql,
  isAutomationApprover,
  isCeoAutomationPosition,
  isMklAutomationPosition,
} from './automation-approver.util';

describe('isAutomationApprover', () => {
  it('accepts ceo, ceo-* , ceo_* and mkl', () => {
    expect(isAutomationApprover({ position_code: 'ceo' })).toBe(true);
    expect(isAutomationApprover({ position_code: 'CEO' })).toBe(true);
    expect(isAutomationApprover('ceo-x')).toBe(true);
    expect(isAutomationApprover('ceo-2')).toBe(true);
    expect(isAutomationApprover('ceo_x')).toBe(true);
    expect(isAutomationApprover('ceo_north')).toBe(true);
    expect(isMklAutomationPosition('mkl')).toBe(true);
    expect(isAutomationApprover({ position_code: ' MKL ' })).toBe(true);
  });

  it('rejects admin, super-admin, and unconfirmed marketing codes', () => {
    for (const code of ['admin', 'super-admin', 'super_admin', 'mkt-01', 'mkt01', 'gdkd-01', '']) {
      expect(isAutomationApprover({ position_code: code })).toBe(false);
      expect(isCeoAutomationPosition(code)).toBe(false);
    }
    expect(isMklAutomationPosition('mkt-01')).toBe(false);
    expect(isMklAutomationPosition('mkt01')).toBe(false);
  });

  it('uses the same position rule in SQL as isAutomationApprover', () => {
    const sql = automationApproverSql('p.code');
    const source = readFileSync(join(__dirname, 'automation-engine.repository.ts'), 'utf8');
    expect(source).toContain("automationApproverSql('p.code')");
    const samples = ['ceo', 'CEO', 'ceo-x', 'ceo_x', 'mkl', ' MKL ', 'admin', 'super-admin', 'mkt-01', 'mkt01', 'ceox'];
    for (const code of samples) {
      const normalized = code.toLowerCase().replace(/ /g, '');
      const sqlMatch = normalized === 'ceo' || normalized.startsWith('ceo-') || normalized.startsWith('ceo_') || normalized === 'mkl';
      expect(isAutomationApprover(code)).toBe(sqlMatch);
    }
    expect(sql).toContain("= 'ceo'");
    expect(sql).toContain("LIKE 'ceo-%'");
    expect(sql).toContain("LIKE 'ceo_%'");
    expect(sql).toContain("= 'mkl'");
  });
});
