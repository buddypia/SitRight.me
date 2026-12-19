/**
 * Feature steps: where one feature stands on F1–F7, derived from the artifacts its CONTEXT names.
 *
 * Why derived: quick_resume.current_state says what the AI is doing, not what has been proven. A
 * feature can be Done without approved screens or a review, and the builder must see that gap
 * (DESIGN builder-step-map §5.2, §7.5). F6 is read only from the state history (Reviewing → Done):
 * no separate human verdict is recorded for it.
 *
 * Boundary-uniform: node built-ins and relative imports only.
 */

import { FEATURE_STEPS } from './steps.mjs';

const BLOCKED_STATES = new Set(['Blocked', 'AwaitingUser', 'Failed']);
const VERIFIED_STATES = ['SyncingStatus', 'Reviewing', 'Done'];
const UI_DONE = new Set(['approved', 'n/a']);

/**
 * Whether the feature has screens at all. A feature with no screen document, no screen artifact, no
 * UI approval record and no UiApproval state in its history has nothing to approve, so F3 does not
 * apply to it (a backend or tooling feature must not wait for a screen verdict that cannot exist).
 */
export function hasScreens(f) {
  const status = f.uiApproval?.status ?? null;
  if (status === 'n/a') return false;
  return Boolean(
    status ||
      f.artifactsScreens?.length ||
      f.docs?.screens?.length ||
      f.state === 'UiApproval' ||
      f.reachedStates?.includes('UiApproval'),
  );
}

/** @returns {{ done: boolean, attention?: boolean, reason: string }} per step, F1–F6 */
const CHECKS = {
  F1: (f) =>
    f.docs?.brief || f.why
      ? { done: true, reason: f.docs?.brief ? 'BRIEF.md 가 있음' : 'CONTEXT 에 why 가 적혀 있음' }
      : { done: false, reason: 'BRIEF.md 도 why 도 없음' },
  F2: (f) => {
    if (!f.docs?.specs?.length) return { done: false, reason: 'SPEC 문서가 없음' };
    if (f.specLockedAt) return { done: true, reason: `SPEC 이 ${f.specLockedAt} 에 잠김` };
    if (f.specValidation === 'Go') return { done: true, reason: 'SPEC 검증이 Go' };
    return { done: false, reason: 'SPEC 이 잠기지도 Go 로 검증되지도 않음' };
  },
  F3: (f) => {
    const status = f.uiApproval?.status ?? null;
    if (UI_DONE.has(status)) return { done: true, reason: `화면 승인 상태가 ${status}` };
    if (!hasScreens(f)) return { done: true, na: true, reason: '화면이 없는 기능이라 화면 승인이 필요 없음' };
    if (status === 'rejected')
      return { done: false, attention: true, reason: `화면이 반려됨: ${f.uiApproval.rejectedReason ?? '기록을 확인하세요'}` };
    return { done: false, reason: status ? `화면 승인 상태가 ${status}` : '화면 승인 기록이 없음' };
  },
  F4: (f) => {
    if (f.frs?.length) {
      const open = f.frs.filter((fr) => fr.status !== 'completed').length;
      return open === 0
        ? { done: true, reason: `요구사항 ${f.frs.length}개가 모두 완료` }
        : { done: false, reason: `요구사항 ${f.frs.length}개 중 ${open}개가 열려 있음` };
    }
    return f.percentage === 100
      ? { done: true, reason: '진행도 100%' }
      : { done: false, reason: `진행도 ${f.percentage ?? 0}%` };
  },
  F5: (f) => {
    if (f.completionVerdict === 'passed') return { done: true, reason: '완료 조건 판정이 passed' };
    if (f.completionVerdict === 'partial')
      return { done: false, attention: true, reason: '완료 조건 판정이 partial: 사람이 확인할 항목이 남음' };
    if (f.completionVerdict === 'failed') return { done: false, reason: '완료 조건 판정이 failed' };
    const reached = VERIFIED_STATES.find((s) => f.reachedStates?.includes(s));
    return reached
      ? { done: true, reason: `${reached} 에 도달함 (완료 조건 판정 기록 없음)` }
      : { done: false, reason: '아직 연결·검사 전' };
  },
  F6: (f) => {
    const reviewed =
      (f.reachedStates?.includes('Reviewing') && f.reachedStates?.includes('Done')) ||
      (f.history ?? []).some((h) => h.from === 'Reviewing' && h.to === 'Done');
    return reviewed ? { done: true, reason: 'Reviewing 을 거쳐 Done 이 됨' } : { done: false, reason: 'Reviewing → Done 전이 기록이 없음' };
  },
};

/**
 * @param {object} feature a model feature (model.mjs#loadFeature)
 * @returns {{ steps: { id: string, status: string, reason: string }[], currentId: string|null, unrecorded: string[] }}
 *   `unrecorded` lists the steps of a Done feature that have no evidence in its files. It is information, never a
 *   warning: Done is the builder's final word, so a finished feature must not ask for attention.
 */
export function featureSteps(feature) {
  if (feature.state === 'Archived') {
    return {
      steps: FEATURE_STEPS.map((s) => ({ id: s.id, status: 'pending', reason: '보관된 기능' })),
      currentId: null,
      unrecorded: [],
    };
  }

  const isDone = feature.state === 'Done';
  const results = FEATURE_STEPS.filter((s) => s.id !== 'F7').map((s) => ({ id: s.id, ...CHECKS[s.id](feature) }));
  const unrecorded = isDone ? results.filter((r) => !r.done).map((r) => r.id) : [];
  results.push(
    isDone
      ? {
          id: 'F7',
          done: true,
          reason: unrecorded.length ? `상태가 Done (${unrecorded.join(', ')} 증거는 기록에 없음)` : 'Done 이고 F1–F6 증거가 모두 있음',
        }
      : { id: 'F7', done: false, reason: `상태가 ${feature.state ?? '알 수 없음'}` },
  );

  const currentId = isDone ? null : (results.find((r) => !r.done)?.id ?? null);
  const steps = results.map(({ id, done, attention, reason }) => {
    let status = 'pending';
    if (done) status = 'done';
    else if (isDone) status = 'unknown'; // finished without recorded evidence: neutral, not a warning
    else if (id === currentId && BLOCKED_STATES.has(feature.state)) status = 'blocked';
    else if (attention) status = 'attention';
    else if (id === currentId) status = 'current';
    return { id, status, reason: isDone && !done ? `${reason} — 완료로 기록되어 확인하지 않음` : reason };
  });
  return { steps, currentId, unrecorded };
}
