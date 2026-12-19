/**
 * The builder step catalog: the one definition of the product journey steps (J1–J9) and the
 * feature development steps (F1–F7).
 *
 * Why one file: this repo already has four stage lists that disagree (decide phases, saga stages,
 * journey docs, FLOW_PHASES). A builder who does not know the business vocabulary needs one
 * sequence with plain-language reasons, so the guide, the viewer and the skills name a step by id
 * and never copy its wording (DESIGN builder-step-map §5.2, Design Principle 13).
 *
 * Whether a step is done is NOT decided here: journey.mjs and feature-steps.mjs derive it from the
 * source files. This file only says what each step is, who does what, and what counts as evidence.
 *
 * The wording is Korean only: the builder reads the map in Korean and no language switch exists.
 * Boundary-uniform: node built-ins and relative imports only.
 */

function step(fields) {
  return Object.freeze({ human: null, skill: null, decidePhase: null, ...fields });
}

export const STEP_STATUSES = Object.freeze(['done', 'current', 'attention', 'blocked', 'pending', 'unknown']);

export const JOURNEY_STEPS = Object.freeze([
  step({
    id: 'J1',
    layer: 'journey',
    decidePhase: 'IDEATION',
    skill: 'business-analyzer',
    title: '아이디어를 문장으로 정리',
    goal: '누구의 어떤 문제를 푸는지 한 문장으로 말할 수 없으면, 이후의 모든 판단이 흔들립니다.',
    human: 'AI 가 정리한 고객과 문제가 내 생각과 맞는지 확인합니다.',
    ai: '요구사항을 고객·문제·대안으로 정리해 project-brief.json 에 남깁니다.',
    evidence: 'project-brief.json 에 주 고객과 문제가 적혀 있음',
    how: 'brief 의 고객(persona)과 문제 문장을 읽고, 틀린 곳을 AI 에게 고쳐 달라고 합니다.',
  }),
  step({
    id: 'J2',
    layer: 'journey',
    decidePhase: 'VALIDATION',
    skill: 'assumption-tester',
    title: '검증 계획 세우기',
    goal: '만들기 전에 "사람들이 정말 원하는가"를 싸게 확인할 실험을 정합니다. 만든 뒤에 알면 가장 비쌉니다.',
    human: '실험 하나를 고르고, 어떤 결과면 계속/중단할지 기준에 동의합니다.',
    ai: 'VALIDATION-PLAN 과 실행할 검증 행동(validation_actions) 초안을 만듭니다.',
    evidence: 'docs/VALIDATION-PLAN.md 가 있고 검증 행동이 1개 이상',
    how: 'VALIDATION-PLAN 의 중단 기준(kill condition)을 읽고, 첫 실험을 하나 고릅니다.',
  }),
  step({
    id: 'J3',
    layer: 'journey',
    decidePhase: 'VALIDATION',
    skill: 'assumption-tester',
    title: '진짜 고객 행동 증거 모으기',
    goal: '"좋아요"라는 말이 아니라 돈·시간·가입 같은 행동(T1)이 있어야 만들 가치가 증명됩니다.',
    human: '실험을 직접 실행합니다. 고객을 만나는 일은 AI 가 대신할 수 없습니다.',
    ai: '결과를 정리해 decision-dashboard 에 기록하고, 다음 선택지를 제시합니다.',
    evidence: 'decision-dashboard 의 T1 증거가 1건 이상이고 완료된 검증 행동이 있음',
    how: '실험 결과(출처 포함)를 AI 에게 주고 decision_record 로 기록하게 합니다.',
  }),
  step({
    id: 'J4',
    layer: 'journey',
    decidePhase: 'VALIDATION',
    skill: 'decide',
    title: '만들지 결정하기',
    goal: '증거를 보고 만들지, 방향을 바꿀지, 멈출지 정합니다. 이 결정은 빌더의 몫입니다.',
    human: 'GO / 방향 전환 / 중단 중 하나를 고릅니다.',
    ai: '증거와 선택지별 위험을 정리하고 추천을 근거와 함께 냅니다.',
    evidence: 'business_decision=GO 이고 product_build_decision=BUILD_NOW (또는 빌더 직권 결정)',
    how: 'dashboard 의 next_required_decision 질문에 답합니다.',
  }),
  step({
    id: 'J5',
    layer: 'journey',
    decidePhase: 'MVP_BUILD',
    skill: 'priority-analyzer',
    title: '첫 버전 범위와 만드는 순서',
    goal: '가장 중요한 가설을 확인하는 최소 기능만 고르고, 효과 대비 노력이 큰 순서로 만듭니다.',
    human: 'AI 가 매긴 우선순위(RICE)와 순서를 승인하거나 고칩니다.',
    ai: '기능마다 RICE 점수를 매기고 MVP 기능을 표시합니다.',
    evidence: '기능이 1개 이상 있고 MVP 기능 전부에 우선순위가 있음',
    how: '기능 목록을 우선순위 순으로 보고, 빼도 되는 기능이 없는지 묻습니다.',
  }),
  step({
    id: 'J6',
    layer: 'journey',
    decidePhase: 'MVP_BUILD',
    skill: 'feature-pilot',
    title: '기능 만들기',
    goal: '기능마다 왜 → 무엇 → 화면 → 구현 → 검사 순서를 지켜야 만든 것이 의도와 어긋나지 않습니다.',
    human: '화면 승인과 완성 판정을 합니다. 나머지는 AI 가 진행합니다.',
    ai: 'feature-pilot 으로 기능을 하나씩 BRIEF·SPEC·구현·검사까지 진행합니다.',
    evidence: 'MVP 기능이 전부 완료(Done)',
    how: '"지금 할 일"의 화면 승인·판정 항목부터 처리합니다.',
  }),
  step({
    id: 'J7',
    layer: 'journey',
    decidePhase: 'PRE_LAUNCH',
    skill: 'gtm-pilot',
    title: '출시하기',
    goal: '출시는 증거가 허락할 때만 합니다. 출시한 날을 기록해야 출시 후 신호를 날짜로 셀 수 있습니다.',
    human: '출시를 결정하고, 출시한 날을 선언합니다.',
    ai: '출시 체크리스트와 첫 고객 채널(GTM)을 준비합니다.',
    evidence: 'launch_allowed=true 이고 출시일(launched_at)이 기록됨',
    how: '체크리스트를 확인한 뒤 지도에서 "출시함"을 선언해 기록합니다.',
  }),
  step({
    id: 'J8',
    layer: 'journey',
    decidePhase: 'LAUNCHED',
    skill: 'decide',
    title: '출시 후 첫 신호 보기 (D7/D30)',
    goal: '7일·30일 뒤에 사람들이 남아 있는지가 제품이 맞는지 알려 주는 첫 신호입니다.',
    human: 'D7·D30 지표를 보고 느낀 점을 메모로 남깁니다.',
    ai: '잔존율과 핵심 지표를 정리하고 이상 신호를 짚습니다.',
    evidence: 'D7 과 D30 확인 기록이 모두 있음',
    how: '분석 도구의 수치를 확인하고 지도에서 "D7 확인"/"D30 확인"을 기록합니다.',
  }),
  step({
    id: 'J9',
    layer: 'journey',
    decidePhase: 'LAUNCHED',
    skill: 'decide',
    title: '90일 판정 (계속 / 방향 전환 / 중단)',
    goal: '90일이면 계속 키울지, 방향을 바꿀지, 멈출지 증거로 판단할 수 있습니다. 판단을 미루면 비용만 쌓입니다.',
    human: '계속 / 방향 전환 / 중단을 결정합니다.',
    ai: '6개 축의 근거를 모아 post-launch-decision 초안을 씁니다.',
    evidence: 'docs/analysis/post-launch-decision.json 이 있음',
    how: 'decide 스킬로 Day-90 판정을 요청합니다.',
  }),
]);

export const FEATURE_STEPS = Object.freeze([
  step({
    id: 'F1',
    layer: 'feature',
    skill: 'feature-pilot',
    title: '왜 만드는가 (BRIEF)',
    goal: '이 기능이 어떤 고객 문제를 푸는지 적어 두어야 나중에 "다 만들었나"를 판단할 수 있습니다.',
    ai: 'BRIEF.md 에 목적과 성공 기준을 씁니다.',
    evidence: 'BRIEF.md 또는 CONTEXT 의 why',
    how: 'BRIEF 의 성공 기준이 측정 가능한지 봅니다.',
  }),
  step({
    id: 'F2',
    layer: 'feature',
    skill: 'feature-pilot',
    title: '무엇을 만드는가 (SPEC)',
    goal: '요구사항(FR)을 계약처럼 적어야 AI 가 추측하지 않고 만듭니다.',
    ai: 'SPEC 을 쓰고 검증해 잠급니다.',
    evidence: 'SPEC 문서가 있고 잠김(spec_locked_at) 또는 검증 통과',
    how: 'FR 목록이 BRIEF 의 성공 기준을 모두 덮는지 봅니다.',
  }),
  step({
    id: 'F3',
    layer: 'feature',
    skill: 'ui-approval-gate',
    title: '화면 승인',
    goal: '코드를 쓰기 전에 화면을 보고 승인해야, 다 만든 뒤 갈아엎는 일이 없습니다.',
    human: '화면을 보고 OK / 요수정 / 보류 중 하나로 판정합니다.',
    ai: '화면 초안을 만들고, 판정을 기록하고, 요수정이면 고칩니다.',
    evidence: '화면 승인 상태가 approved (화면이 없는 기능은 n/a)',
    how: '지도의 판정 막대에서 1/2/3 으로 판정하고 판정 패킷을 AI 에게 줍니다.',
  }),
  step({
    id: 'F4',
    layer: 'feature',
    skill: 'feature-pilot',
    title: '만들기',
    goal: 'SPEC 의 요구사항을 하나씩 구현하고 테스트로 증명합니다.',
    ai: '요구사항마다 테스트를 먼저 쓰고 구현합니다.',
    evidence: '모든 요구사항(FR)이 완료',
    how: '요구사항 카드에서 남은 FR 을 확인합니다.',
  }),
  step({
    id: 'F5',
    layer: 'feature',
    skill: 'feature-pilot',
    title: '연결과 품질 검사',
    goal: '만든 코드가 앱에 연결되고 품질 검사를 통과해야 "동작한다"고 말할 수 있습니다.',
    ai: '연결(wiring)과 완료 조건(DoD) 검사를 실행합니다.',
    evidence: '완료 조건 판정(completion_contract)이 passed',
    how: '검사 결과에서 실패 항목이 없는지 봅니다.',
  }),
  step({
    id: 'F6',
    layer: 'feature',
    skill: 'feature-pilot',
    title: '검토',
    goal: '처음 의도(왜)와 결과를 비교해 정말 끝났는지 사람이 판단합니다.',
    human: '결과가 BRIEF 의 성공 기준을 만족하는지 판단합니다.',
    ai: '변경 요약과 근거를 정리하고 검토 단계를 진행합니다.',
    evidence: '검토(Reviewing)를 거쳐 완료(Done)로 전이한 기록',
    how: '기능 상세의 왜/성공 기준과 결과를 나란히 봅니다.',
  }),
  step({
    id: 'F7',
    layer: 'feature',
    skill: 'feature-pilot',
    title: '완료',
    goal: '앞 단계를 마치고 상태가 Done 이 되면 완료입니다. 증거 기록이 비어 있어도 완료한 기능에는 경고하지 않고 참고로만 보여 줍니다.',
    ai: '상태와 증거를 동기화합니다.',
    evidence: '상태가 Done',
    how: '증거가 비어 있다고 표시된 단계가 마음에 걸리면 그 기능을 다시 엽니다.',
  }),
]);

/** Plain labels for the generator saga (P1). Keys follow `.brief2dev/run/active.json#stages` order. A copy of `ko.stages.*.label` in data/registry/builder-labels.json (this module ships alone, so it cannot import it); stage-names-one-table.test.mjs fails when they differ. */
export const GENERATOR_STAGE_LABELS = Object.freeze({
  intake: '요구사항 정리',
  market_research: '시장조사',
  mvp_scoping: '첫 버전 범위',
  platform_decision: '만들 곳 정하기',
  stack_selection: '쓸 기술 고르기',
  infra_design: '서버·비용 계획',
  scaffolding: '프로젝트 생성',
  output_gate: '최종 점검',
});

const BY_ID = new Map([...JOURNEY_STEPS, ...FEATURE_STEPS].map((s) => [s.id, s]));

export function stepById(id) {
  return BY_ID.get(id);
}
