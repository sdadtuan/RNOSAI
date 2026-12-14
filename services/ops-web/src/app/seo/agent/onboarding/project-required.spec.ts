import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ONBOARDING_PROJECT_REQUIRED, onboardingProjectMessage, onboardingSubmitBlocked } from './project-required';

describe('onboarding project field', () => {
  it('blocks submit and shows the required message when the project is empty', () => {
    expect(onboardingSubmitBlocked('', '')).toBe(true);
    expect(onboardingSubmitBlocked('   ', '')).toBe(true);
    expect(onboardingProjectMessage('', '')).toBe(ONBOARDING_PROJECT_REQUIRED);
    expect(onboardingProjectMessage('   ', '  ')).toBe('Chọn hoặc nhập tên dự án.');
  });

  it('allows submit when a name is typed or an existing project is picked', () => {
    expect(onboardingSubmitBlocked('Spa Hà Nội', '')).toBe(false);
    expect(onboardingProjectMessage('Spa Hà Nội', '')).toBeNull();
    expect(onboardingSubmitBlocked('', '15')).toBe(false);
    expect(onboardingProjectMessage('', '15')).toBeNull();
  });

  it('marks Dự án required and wires the block into the page', () => {
    const page = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
    expect(page).toContain('<span className="req">*</span>');
    expect(page).toContain('onboardingProjectMessage');
    expect(page).toContain('if (projectError) return;');
    expect(page).not.toContain('projectName || domain');
    expect(page).toContain('projectName.trim()');
  });
});
