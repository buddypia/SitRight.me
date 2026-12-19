/**
 * Journey: which product step (J1–J9) the builder is on, derived from the product sources, or the
 * saga stages when this is the generator repository (DESIGN builder-step-map §5.2, §7.5).
 *
 * Three rules a builder depends on:
 * - A step whose evidence file is absent is `unknown`, never `pending`: the map must not claim a
 *   step is undone when it simply cannot see it.
 * - The current step is the first step that is not done, in order. Work that is done or under way
 *   AFTER it (building features before any T1 evidence) is flagged `orderViolation`, because the
 *   cheapest mistake to prevent is building what nobody wants.
 * - Nothing here is stored: decidePhase is derived for `decide`, replacing lifecycle.current_phase.
 *
 * The decision fields are read the way the generated `make decision.check` reads them
 * (`decision_state` over `answer_grounding.decision`), so the map and the gate never disagree.
 * Boundary-uniform: node built-ins and relative imports only.
 */

import { JOURNEY_STEPS, GENERATOR_STAGE_LABELS } from './steps.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const DONE_STAGE = new Set(['completed', 'done', 'skipped']);
const RUNNING_STAGE = new Set(['running', 'in_progress']);
const BUILDING_STATES = new Set(['Implementing', 'BugFixing', 'SyncingStatus', 'Reviewing', 'Done']);

const done = (reason, extra = {}) => ({ status: 'done', reason, ...extra });
const notDone = (reason) => ({ status: 'pending', reason });
const unknown = (reason) => ({ status: 'unknown', reason });

function decisionOf(sources) {
  const fromBrief = sources.brief?.answer_grounding?.decision;
  const fromDashboard = sources.dashboard?.decision_state;
  if (!isObject(fromBrief) && !isObject(fromDashboard)) return null;
  return { ...(isObject(fromBrief) ? fromBrief : {}), ...(isObject(fromDashboard) ? fromDashboard : {}) };
}

function mvpFeatures(features) {
  const live = features.filter((f) => f.state !== 'Archived');
  const mvp = live.filter((f) => f.phase === 'mvp');
  return { live, mvp: mvp.length ? mvp : live };
}

/** @returns {Record<string, (ctx) => {status, reason, override?}>} J1–J9 */
const CHECKS = {
  J1: ({ sources }) => {
    const brief = sources.brief;
    if (!brief) return unknown('project-brief.json 이 없음');
    const persona = brief.target_users?.primary_persona ?? brief.answer_grounding?.primary_persona;
    return brief.problem || persona
      ? done('brief 에 고객과 문제가 적혀 있음')
      : notDone('brief 에 문제도 주 고객도 없음');
  },
  J2: ({ sources }) => {
    if (!sources.dashboard) return unknown('decision-dashboard.json 이 없음');
    const actions = Array.isArray(sources.dashboard.validation_actions) ? sources.dashboard.validation_actions : [];
    if (!sources.validationPlan) return notDone('docs/VALIDATION-PLAN.md 가 없음');
    return actions.length ? done(`검증 행동 ${actions.length}개가 계획됨`) : notDone('검증 행동이 하나도 없음');
  },
  J3: ({ sources }) => {
    const dashboard = sources.dashboard;
    if (!dashboard) return unknown('decision-dashboard.json 이 없음');
    const t1 = Number(dashboard.evidence?.counts?.T1 ?? sources.brief?.answer_grounding?.evidence?.counts?.T1 ?? 0);
    const actions = Array.isArray(dashboard.validation_actions) ? dashboard.validation_actions : [];
    const completed = actions.some((a) => isObject(a) && a.status === 'completed');
    if (t1 > 0 && completed) return done(`실제 고객 행동 근거 ${t1}건`);
    return notDone(t1 > 0 ? '완료된 검증 행동이 없음' : '아직 실제 고객 행동(돈을 냈다 등) 근거가 없음');
  },
  J4: ({ decision }) => {
    if (!decision) return unknown('기록된 결정이 없음');
    const { business_decision: business, product_build_decision: build } = decision;
    if ([business, build].some((v) => typeof v === 'string' && v.startsWith('BUILDER_OVERRIDE')))
      return done('빌더가 증거 관문을 직권으로 넘김', { override: true });
    if (business === 'GO' && build === 'BUILD_NOW') return done('GO 이고 BUILD_NOW');
    if (business === 'NO_GO') return { status: 'attention', reason: '결정이 NO_GO: 방향 전환 또는 중단' };
    return notDone(`결정이 ${business ?? '미정'} / ${build ?? '미정'}`);
  },
  J5: ({ features }) => {
    const { live, mvp } = mvpFeatures(features);
    if (!live.length) return notDone('아직 기능이 없음');
    const unscored = mvp.filter((f) => f.rice === null || f.rice === undefined).length;
    return unscored ? notDone(`MVP 기능 ${unscored}개에 RICE 우선순위가 없음`) : done('MVP 기능 전부에 우선순위가 있음');
  },
  J6: ({ features }) => {
    const { live, mvp } = mvpFeatures(features);
    if (!live.length) return notDone('아직 기능이 없음');
    const open = mvp.filter((f) => f.state !== 'Done').length;
    return open ? notDone(`MVP 기능 ${mvp.length}개 중 ${open}개가 아직 Done 이 아님`) : done('MVP 기능이 전부 Done');
  },
  J7: ({ sources }) => {
    if (!sources.lifecycle) return unknown('product-lifecycle.json 이 없음');
    if (!sources.lifecycle.launched_at) return notDone('출시일이 선언되지 않음');
    if (sources.dashboard?.gates?.launch_allowed !== true) return notDone('launch_allowed 가 true 가 아님');
    return done(`${sources.lifecycle.launched_at} 에 출시`);
  },
  J8: ({ sources }) => {
    if (!sources.lifecycle) return unknown('product-lifecycle.json 이 없음');
    const windows = new Set(sources.lifecycle.signal_reviews.map((r) => r.window));
    const missing = ['D7', 'D30'].filter((w) => !windows.has(w));
    return missing.length ? notDone(`${missing.join(' / ')} 확인 기록이 없음`) : done('D7 과 D30 을 확인함');
  },
  J9: ({ sources }) =>
    sources.postLaunchDecision ? done('post-launch-decision.json 이 있음') : notDone('아직 Day-90 판정이 없음'),
};

/** Later work that shows the order was skipped: a done step, or features already being built (J6). */
function hasProgress(step, features) {
  return step.status === 'done' || (step.id === 'J6' && features.some((f) => BUILDING_STATES.has(f.state)));
}

function productJourney(sources, features) {
  const ctx = { sources, features, decision: decisionOf(sources) };
  const steps = JOURNEY_STEPS.map((s) => ({ id: s.id, ...CHECKS[s.id](ctx) }));
  const currentIndex = steps.findIndex((s) => s.status !== 'done');
  if (currentIndex >= 0) {
    if (steps[currentIndex].status === 'pending') steps[currentIndex].status = 'current';
    // An unknown current step (missing or broken source) proves nothing about order: later progress may
    // well be legitimate, and flagging it would bury the real problem — the unreadable file — under warnings.
    if (steps[currentIndex].status !== 'unknown') {
      for (const step of steps.slice(currentIndex + 1)) if (hasProgress(step, features)) step.orderViolation = true;
    }
  }
  const current = currentIndex >= 0 ? JOURNEY_STEPS[currentIndex] : null;
  return {
    kind: 'product',
    steps,
    currentId: current?.id ?? null,
    decidePhase: current ? current.decidePhase : JOURNEY_STEPS.at(-1).decidePhase,
  };
}

function generatorJourney(active) {
  const steps = Object.entries(active.stages).map(([id, stage]) => {
    const raw = isObject(stage) ? stage.status : null;
    let status = 'pending';
    if (DONE_STAGE.has(raw)) status = 'done';
    else if (RUNNING_STAGE.has(raw)) status = 'current';
    else if (raw === 'failed') status = 'blocked';
    return { id, status, reason: `파이프라인 단계 ${GENERATOR_STAGE_LABELS[id] ?? id}: ${raw ?? '미정'}` };
  });
  return { kind: 'generator', steps, currentId: steps.find((s) => s.status !== 'done')?.id ?? null, decidePhase: null };
}

/**
 * @param {ReturnType<import('./sources.mjs').readProductSources>} sources
 * @param {object[]} features model features (model.mjs#loadProject)
 * @returns {{ kind: 'product'|'generator'|'none', steps: object[], currentId: string|null, decidePhase: string|null }}
 */
export function deriveJourney(sources, features) {
  if (sources.brief || sources.dashboard) return productJourney(sources, features);
  if (isObject(sources.active?.stages)) return generatorJourney(sources.active);
  return { kind: 'none', steps: [], currentId: null, decidePhase: null };
}
