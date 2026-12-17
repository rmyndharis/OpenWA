import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextPendingStep,
  settledPercent,
  shouldRedirectToOnboarding,
  shouldShowOnboardingPrompts,
  type OnboardingProgress,
  type OnboardingStepStatus,
} from './onboarding.ts';

function progress(statuses: OnboardingStepStatus[], overrides: Partial<OnboardingProgress> = {}): OnboardingProgress {
  const keys = ['session', 'email', 'knowledge', 'test-message'] as const;
  return {
    ownerId: 'user-1',
    steps: statuses.map((status, i) => ({ key: keys[i], status })),
    completed: statuses.every(s => s !== 'pending'),
    dismissed: false,
    completedAt: null,
    percent: 0,
    live: { hasReadySession: false, emailConfigured: false, knowledgeCount: 0 },
    updatedAt: '2026-12-10T03:00:00.000Z',
    ...overrides,
  };
}

test('nextPendingStep walks the wizard order', () => {
  assert.equal(nextPendingStep(progress(['pending', 'pending', 'pending', 'pending'])), 'session');
  assert.equal(nextPendingStep(progress(['done', 'pending', 'skipped', 'pending'])), 'email');
  assert.equal(nextPendingStep(progress(['done', 'done', 'done', 'done'])), null);
  assert.equal(nextPendingStep(undefined), null);
});

test('settledPercent counts done and skipped alike', () => {
  assert.equal(settledPercent(progress(['pending', 'pending', 'pending', 'pending'])), 0);
  assert.equal(settledPercent(progress(['done', 'skipped', 'pending', 'pending'])), 50);
  assert.equal(settledPercent(progress(['done', 'done', 'done', 'skipped'])), 100);
  assert.equal(settledPercent(undefined), 0);
});

test('prompts hide once completed or dismissed', () => {
  assert.equal(shouldShowOnboardingPrompts(progress(['done', 'pending', 'pending', 'pending'])), true);
  assert.equal(shouldShowOnboardingPrompts(progress(['done', 'done', 'done', 'done'])), false);
  assert.equal(
    shouldShowOnboardingPrompts(progress(['pending', 'pending', 'pending', 'pending'], { dismissed: true })),
    false,
  );
  assert.equal(shouldShowOnboardingPrompts(undefined), false);
});

test('closing the onboarding menu hides prompts and stops the redirect', () => {
  const fresh = progress(['pending', 'pending', 'pending', 'pending']);
  // Menu closed by the admin (module visibility): no checklist card, no redirect.
  assert.equal(shouldShowOnboardingPrompts(fresh, false), false);
  assert.equal(shouldRedirectToOnboarding(fresh, false), false);
  // Menu open: both behave as before.
  assert.equal(shouldShowOnboardingPrompts(fresh, true), true);
  assert.equal(shouldRedirectToOnboarding(fresh, true), true);
});

test('first-login redirect only fires for a fully fresh account', () => {
  assert.equal(shouldRedirectToOnboarding(progress(['pending', 'pending', 'pending', 'pending'])), true);
  // Mid-wizard users who wandered off are not yanked back.
  assert.equal(shouldRedirectToOnboarding(progress(['done', 'pending', 'pending', 'pending'])), false);
  assert.equal(shouldRedirectToOnboarding(progress(['skipped', 'pending', 'pending', 'pending'])), false);
  assert.equal(
    shouldRedirectToOnboarding(progress(['pending', 'pending', 'pending', 'pending'], { dismissed: true })),
    false,
  );
  assert.equal(shouldRedirectToOnboarding(progress(['done', 'done', 'done', 'done'])), false);
});
