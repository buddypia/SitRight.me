/**
 * Guide: the one "what to do now" queue. It merges the next-step signals that today live in five
 * places (the current journey step, the pending decision, validation actions, beginner guidance,
 * correction triggers, the feature lanes and the AI's next actions) into one ordered list
 * (DESIGN builder-step-map §5.4).
 *
 * Why one queue: a builder who does not know the business vocabulary cannot be asked to read five
 * files to find the next move. Each item says who acts (human or AI), why, how, and what evidence
 * closes it, with the file it came from, so nothing in the queue is a claim without a source.
 *
 * Strings stay raw: escaping is the view's job, and a CLI consumer must see the original text.
 * Boundary-uniform: node built-ins and relative imports only.
 */

import { featureSteps } from './feature-steps.mjs';
import { stepById } from './steps.mjs';
import { originalLanguageOf } from '../text-language.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);
const SEVERITY_RANK = { block: 0, act: 1, info: 2 };
const LAYER_RANK = { journey: 0, feature: 1 };
const DASHBOARD = 'docs/brief2dev/decision-dashboard.json';
const BRIEF = 'project-brief.json';

function item(fields) {
  return {
    step: null,
    owner: 'human',
    why: null,
    how: null,
    evidenceNeeded: null,
    timebox: null,
    copyInstruction: null,
    source: null,
    featureId: null,
    badge: null,
    ...fields,
  };
}

/** Dashboard copy first: it is regenerated after scaffold, the brief copy is a snapshot. */
function guidanceOf(sources) {
  if (isObject(sources.dashboard?.beginner_guidance))
    return { guidance: sources.dashboard.beginner_guidance, file: DASHBOARD };
  if (isObject(sources.brief?.beginner_guidance)) return { guidance: sources.brief.beginner_guidance, file: BRIEF };
  return null;
}

const t1Count = (sources) =>
  Number(sources.dashboard?.evidence?.counts?.T1 ?? sources.brief?.answer_grounding?.evidence?.counts?.T1 ?? 0);
const businessDecision = (sources) =>
  sources.dashboard?.decision_state?.business_decision ?? sources.brief?.answer_grounding?.decision?.business_decision;

/**
 * correction_triggers[].blocked_until is free text. Two shapes are written by the generator and
 * are evaluated; anything else cannot be checked, so it is shown as info rather than a false block.
 * @returns {'open'|'closed'|'unknown'}
 */
function triggerState(blockedUntil, sources) {
  const text = typeof blockedUntil === 'string' ? blockedUntil : '';
  const gate = /gates\.([A-Za-z_]+) is true/.exec(text);
  if (gate) return sources.dashboard?.gates?.[gate[1]] === true ? 'closed' : 'open';
  if (/T1\s*>\s*0/.test(text) && /\bGO\b/.test(text)) {
    return t1Count(sources) > 0 && businessDecision(sources) === 'GO' ? 'closed' : 'open';
  }
  return 'unknown';
}

function generatorItem(journey, commands) {
  return item({
    id: 'status',
    layer: 'journey',
    step: journey.currentId,
    owner: 'ai',
    severity: 'info',
    title: journey.currentId ? `다음은 파이프라인 단계 ${journey.currentId}` : '파이프라인 실행이 끝났습니다',
    why: '이 저장소는 생성기 자체라서 파이프라인 단계가 곧 여정입니다.',
    copyInstruction: commands?.status
      ? `\`${commands.status}\` 를 실행하고 다음 할 일을 보여 줘.`
      : '파이프라인 상태와 다음 할 일을 보여 줘.',
    source: '.brief2dev/run/active.json',
  });
}

function currentStepItem(journey, step) {
  return item({
    id: `journey:${step.id}`,
    layer: 'journey',
    step: step.id,
    owner: step.human ? 'human' : 'ai',
    severity: 'act',
    title: step.title,
    why: step.goal,
    how: step.how,
    evidenceNeeded: step.evidence,
    copyInstruction: `여정 STEP ${step.id} 는 ${step.skill} 스킬로 진행해 줘.`,
    source: 'journey',
    badge: journey.steps.some((s) => s.override) ? 'override' : null,
  });
}

function decisionItems(decision, stepId) {
  if (!isObject(decision) || !decision.id) return [];
  const options = Array.isArray(decision.options) ? decision.options.join(' / ') : null;
  const recommended = decision.recommended_option ? ` (추천: ${decision.recommended_option})` : '';
  return [
    item({
      id: `decision:${decision.id}`,
      layer: 'journey',
      step: stepId,
      severity: 'act',
      title: decision.question ?? decision.id,
      how: options ? `하나를 고르세요: ${options}${recommended}` : null,
      copyInstruction: `결정 ${decision.id} 에 대한 내 답을 기록해 줘.`,
      source: `${DASHBOARD}#next_required_decision`,
    }),
  ];
}

function validationItems(actions, stepId) {
  return actions
    .filter((a) => a.status === 'pending' && a.id)
    .map((action) =>
      item({
        id: `va:${action.id}`,
        layer: 'journey',
        step: stepId,
        severity: 'act',
        title: action.action ?? action.id,
        evidenceNeeded: action.validation_metric ?? null,
        timebox: action.timebox ?? null,
        copyInstruction: `검증 행동 ${action.id} 의 결과를 출처와 함께 기록해 줘.`,
        source: `${DASHBOARD}#validation_actions`,
      }),
    );
}

function nextStepItem(next, file, stepId, stale) {
  return item({
    id: `nextstep:${next.priority}`,
    layer: 'journey',
    step: stepId,
    severity: 'act',
    title: next.action ?? `다음 단계 ${next.priority}`,
    why: next.why ?? null,
    how: next.how ?? null,
    evidenceNeeded: next.evidence_needed ?? null,
    timebox: next.timebox ?? null,
    copyInstruction: next.owner_or_skill ? `${next.owner_or_skill} 로 진행해 줘: ${next.action}` : null,
    source: `${file}#beginner_guidance.next_steps`,
    badge: stale ? 'stale_snapshot' : null,
  });
}

function triggerItem(trigger, index, state, file, stepId) {
  return item({
    id: `trigger:${trigger.id ?? index}`,
    layer: 'journey',
    step: stepId,
    severity: state === 'open' ? 'block' : 'info',
    title: trigger.trigger ?? trigger.id,
    why: trigger.why ?? null,
    how: trigger.redirect ?? null,
    evidenceNeeded: trigger.required_evidence ?? trigger.blocked_until ?? null,
    source: `${file}#beginner_guidance.correction_triggers`,
  });
}

function guidanceItems(sources, actions, stepId) {
  const found = guidanceOf(sources);
  if (!found) return [];
  // A recorded action means the scaffold-time guidance may already be out of date.
  const stale = actions.some((a) => a.status && a.status !== 'pending');
  const items = list(found.guidance.next_steps).map((next) => nextStepItem(next, found.file, stepId, stale));
  list(found.guidance.correction_triggers).forEach((trigger, index) => {
    const state = triggerState(trigger.blocked_until, sources);
    if (state !== 'closed') items.push(triggerItem(trigger, index, state, found.file, stepId));
  });
  return items;
}

function journeyItems({ journey, sources, commands }) {
  if (journey.kind === 'generator') return [generatorItem(journey, commands)];
  if (journey.kind !== 'product' || !journey.currentId) return [];
  const step = stepById(journey.currentId);
  const actions = list(sources.dashboard?.validation_actions);
  return [
    currentStepItem(journey, step),
    ...decisionItems(sources.dashboard?.next_required_decision, step.id),
    ...validationItems(actions, step.id),
    ...guidanceItems(sources, actions, step.id),
  ];
}

/** An unreadable source turns its journey STEPs unknown; the fix is the file, so it leads the queue. */
function sourceItems(sources) {
  return list(sources.issues).map((issue) =>
    item({
      id: `source:${issue.path}`,
      layer: 'journey',
      step: null,
      owner: 'ai',
      severity: 'block',
      title: `${issue.path} 복구`,
      why: issue.message,
      copyInstruction: `지도가 다시 읽을 수 있게 ${issue.path} 를 복구해 줘 (${issue.message}).`,
      source: issue.path,
    }),
  );
}

function lastEntry(history, state) {
  const times = (history ?? []).filter((h) => h.to === state).map((h) => Date.parse(h.at)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

const STUCK_STATES = new Set(['Blocked', 'AwaitingUser', 'Failed']);
const STATE_KO = { Blocked: '차단', AwaitingUser: '사용자 대기', Failed: '실패' };

/** The one lane item a feature's state asks for, or null when its state needs nothing from anyone. */
function laneItem(feature, base, currentId) {
  const ui = feature.uiApproval;
  if (STUCK_STATES.has(feature.state)) {
    return item({
      ...base,
      id: `blocked:${feature.id}`,
      step: currentId,
      severity: 'block',
      title: `${feature.title} 이(가) ${STATE_KO[feature.state] ?? feature.state} 상태`,
      why: feature.blockers?.length ? feature.blockers.join('; ') : '기록된 차단 사유가 없음',
      copyInstruction: `기능 ${feature.id} 의 막힘을 풀자: 내게서 필요한 것을 알려 줘.`,
    });
  }
  if (ui?.status === 'rejected') {
    return item({
      ...base,
      id: `verdict:${feature.id}`,
      step: 'F3',
      severity: 'act',
      title: `${feature.title} 화면 수정 필요`,
      why: ui.rejectedReason ?? null,
      copyInstruction: `기록된 판정에 맞춰 ${feature.id} 의 화면을 고치고 다시 물어봐 줘.`,
    });
  }
  if (feature.state !== 'UiApproval') return null;
  if (ui?.status === 'approved' || ui?.status === 'n/a') {
    // record writes the verdict but never moves the state (the pipeline owns transitions), so asking the
    // human again here would re-ask a question they already answered.
    return item({
      ...base,
      id: `advance:${feature.id}`,
      step: 'F3',
      owner: 'ai',
      severity: 'act',
      title: `${feature.title} 화면 승인 완료: 구현으로 넘기기`,
      copyInstruction: `${feature.id} 화면이 승인되었어. 구현 단계로 넘겨 줘.`,
    });
  }
  const step = stepById('F3');
  return item({
    ...base,
    id: `uiwait:${feature.id}`,
    step: 'F3',
    severity: 'act',
    title: `${feature.title} 화면 판정`,
    why: step.goal,
    how: step.how,
    evidenceNeeded: step.evidence,
  });
}

/** A SPEC update after the screens were approved means the approval may no longer describe the screens. */
function reapproveItem(feature, base) {
  const ui = feature.uiApproval;
  if (ui?.status !== 'approved') return null;
  const approved = Date.parse(ui.approvedAt);
  const updated = lastEntry(feature.history, 'SpecUpdating');
  if (!Number.isFinite(approved) || updated === null || updated <= approved) return null;
  return item({
    ...base,
    id: `reapprove:${feature.id}`,
    step: 'F3',
    severity: 'act',
    title: `${feature.title} 화면 재확인`,
    why: '화면을 승인한 뒤에 SPEC 이 수정되었습니다 (상태 이력으로 추정).',
    copyInstruction: `${feature.id} 화면이 승인 이후 무엇이 바뀌었는지 보여 줘.`,
  });
}

function featureItems(feature) {
  if (feature.state === 'Archived') return [];
  const base = {
    layer: 'feature',
    featureId: feature.id,
    rice: feature.rice ?? null,
    source: `docs/features/${feature.id}/CONTEXT.json`,
  };
  const { currentId } = featureSteps(feature);
  const next = (feature.nextActions ?? []).map((action, index) =>
    item({ ...base, id: `next:${feature.id}:${index}`, step: currentId, owner: 'ai', severity: 'info', title: action }),
  );
  return [laneItem(feature, base, currentId), reapproveItem(feature, base), ...next].filter(Boolean);
}

const riceKey = (i) => (typeof i.rice === 'number' ? -i.rice : Infinity);

/**
 * @param {{ journey: ReturnType<import('./journey.mjs').deriveJourney>, features: object[], sources: object, commands?: Record<string,string> }} input
 * @returns {object[]} GuideItem[] ordered by severity → layer → RICE (desc, unscored last) → emission order
 */
export function buildGuide({ journey, features, sources, commands }) {
  const raw = [
    ...sourceItems(sources ?? {}),
    ...journeyItems({ journey, sources: sources ?? {}, commands }),
    ...(features ?? []).flatMap(featureItems),
  ];
  const ordered = raw
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.entry.severity] - SEVERITY_RANK[b.entry.severity] ||
        LAYER_RANK[a.entry.layer] - LAYER_RANK[b.entry.layer] ||
        riceKey(a.entry) - riceKey(b.entry) ||
        a.index - b.index,
    );
  return ordered.map(({ entry }) => {
    const { rice, ...rest } = entry;
    // The one language detector (C-LANG): the viewer never detects language, it renders this flag.
    const originalLanguage = originalLanguageOf(rest.title, 'ko');
    return originalLanguage ? { ...rest, originalLanguage } : rest;
  });
}
