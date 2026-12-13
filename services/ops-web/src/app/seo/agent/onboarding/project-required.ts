export const ONBOARDING_PROJECT_REQUIRED = 'Chọn hoặc nhập tên dự án.';

/** Empty when the user has neither typed a name nor picked an existing project. Submit stays blocked. */
export function onboardingProjectMessage(projectName: string, projectPick: string): string | null {
  if (projectName.trim() || projectPick.trim()) return null;
  return ONBOARDING_PROJECT_REQUIRED;
}

export function onboardingSubmitBlocked(projectName: string, projectPick: string): boolean {
  return onboardingProjectMessage(projectName, projectPick) != null;
}
