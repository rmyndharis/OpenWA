/**
 * Guided first-setup (onboarding) view logic, shared by the wizard page, the dashboard
 * checklist card, and the first-login redirect. The backend owns the truth (stored marks
 * merged with live state); these helpers only decide what the UI does with a progress view.
 */
export type OnboardingStepKey = 'session' | 'email' | 'knowledge' | 'test-message';
export type OnboardingStepStatus = 'pending' | 'done' | 'skipped';

export interface OnboardingStepView {
  key: OnboardingStepKey;
  status: OnboardingStepStatus;
}

export interface OnboardingLiveState {
  hasReadySession: boolean;
  emailConfigured: boolean;
  knowledgeCount: number;
}

export interface OnboardingProgress {
  ownerId: string;
  steps: OnboardingStepView[];
  completed: boolean;
  dismissed: boolean;
  completedAt: string | null;
  percent: number;
  live: OnboardingLiveState;
  updatedAt: string;
}

export interface OnboardingUpdate {
  step?: OnboardingStepKey;
  stepStatus?: OnboardingStepStatus;
  dismissed?: boolean;
  reset?: boolean;
}

/** Steps in wizard order — mirrors the backend ONBOARDING_STEPS contract. */
export const ONBOARDING_STEP_ORDER: readonly OnboardingStepKey[] = ['session', 'email', 'knowledge', 'test-message'];

/** The first step still needing attention, or null when everything is settled. */
export function nextPendingStep(progress: OnboardingProgress | undefined): OnboardingStepKey | null {
  if (!progress) return null;
  return progress.steps.find(step => step.status === 'pending')?.key ?? null;
}

/** Settled share recomputed client-side (the server percent is authoritative; this guards stale caches). */
export function settledPercent(progress: OnboardingProgress | undefined): number {
  if (!progress || progress.steps.length === 0) return 0;
  const settled = progress.steps.filter(step => step.status !== 'pending').length;
  return Math.round((settled / progress.steps.length) * 100);
}

/**
 * Whether dashboard prompts (checklist card / banner) should show for this progress.
 * When the admin closes the onboarding menu in module visibility, the prompts go
 * with it — hiding the Setup guide must not leave its checklist behind.
 */
export function shouldShowOnboardingPrompts(progress: OnboardingProgress | undefined, moduleEnabled = true): boolean {
  return moduleEnabled && !!progress && !progress.completed && !progress.dismissed;
}

/**
 * The gentle first-login redirect: only for a user who has settled NOTHING yet (a genuinely
 * fresh account), never for someone mid-wizard who chose to look around, never after a
 * dismissal, and never when the admin closed the onboarding menu. The caller additionally
 * gates on a once-per-browser-session flag.
 */
export function shouldRedirectToOnboarding(progress: OnboardingProgress | undefined, moduleEnabled = true): boolean {
  if (!shouldShowOnboardingPrompts(progress, moduleEnabled)) return false;
  return progress!.steps.every(step => step.status === 'pending');
}

/** Session-storage flag so the first-login redirect fires at most once per browser session. */
export const ONBOARDING_REDIRECT_FLAG = 'openwa:onboarding-redirected';
