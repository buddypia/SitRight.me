/**
 * Step warnings for `check`: what the journey derives, turned into issues.
 *
 * Why warnings, never errors: the journey is a judgment over files the builder may legitimately leave
 * partial (an override, a feature built before the evidence existed). check fails only on drift and
 * vocabulary errors (DESIGN §6.1); this tells the builder the order was broken.
 *
 * A Done feature raises nothing: Done is the builder's final word, and "evidence missing" on every
 * finished feature was noise. Its unrecorded steps are shown on the page as information only.
 * Boundary-uniform: node built-ins and relative imports only.
 */

import { stepById } from './steps.mjs';

/**
 * @param {{ steps: object[] }} journey deriveJourney result
 * @returns {{ severity: 'warning', code: string, featureId: string|null, path: string, message: string }[]}
 */
export function stepWarnings(journey) {
  return journey.steps
    .filter((s) => s.orderViolation)
    .map((step) => ({
      severity: 'warning',
      code: 'JOURNEY_ORDER_VIOLATION',
      featureId: null,
      path: 'journey',
      message: `${step.id} (${stepById(step.id)?.title ?? step.id}) 가 ${journey.currentId} 보다 먼저 진행되었습니다`,
    }));
}
