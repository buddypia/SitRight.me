/**
 * Work order: the instruction text the builder copies from the viewer basket into a CLI session
 * (DESIGN builder-step-map §5.6, ported from learn_korean's buildWorkOrder with a brief2dev tail).
 *
 * Why the function is self-contained: view-html injects `buildWorkOrder.toString()` into the page
 * under a hashed CSP, so the body may not reach any module-level name; every label lives inside.
 * The tail names only skills that the step catalog names (feature-pilot) and commands the project
 * declares (project-config.json#commands); a missing command drops its line rather than invent one.
 *
 * Korean only, like the rest of the viewer.
 * Boundary-uniform: no imports at all.
 */

/**
 * @param {{
 *   type: 'new'|'modify'|'bug'|'ui'|'experiment'|'docs',
 *   note: string,
 *   targets: ({ kind: 'feature', id: string, title: string, domain: string|null, stateLabel: string, pct: number,
 *               docs: string[], frs: { id: string, name?: string, status: string, file?: string }[],
 *               step: { id: string, title: string, human?: string|null }|null }
 *            | { kind: 'journey', step: string, title: string, sources: string[] }
 *            | { kind: 'fr', id: string, featureId?: string, featureTitle?: string, name?: string, status?: string, summary?: string, files?: string[] }
 *            | { kind: 'file', path: string, featureId?: string, layer?: string })[],
 *   commands: Record<string, string|null>|null,
 * }} input
 * @returns {string}
 */
export function buildWorkOrder({ type, note, targets, commands }) {
  const L = {
    head: '작업 지시',
    target: '대상',
    domain: '도메인',
    read: '먼저 읽기',
    reqs: '요구사항',
    files: '관련 파일',
    fileTarget: '파일',
    frTarget: '요구사항',
    layer: '계층',
    feature: '기능',
    step: '지금 STEP',
    human: '사람 몫',
    journey: '여정 STEP',
    sources: '근거',
    how: '진행 방식',
    placeholder: '(하고 싶은 일을 한 줄로 적으세요)',
    pilot: '기능 작업은 feature-pilot 스킬로 시작한다(대상 프로젝트에 없으면 이 지시를 그대로 따른다).',
    record: '검증 실험 결과는 출처와 함께 decision_record 로 기록한다',
    quality: '품질 확인',
    types: { new: '새 기능', modify: '기능 수정', bug: '버그 수정', ui: '화면 수정', experiment: '검증 실험', docs: '문서 정리' },
  };
  const cmds = commands && typeof commands === 'object' ? commands : {};
  const list = Array.isArray(targets) ? targets : [];
  const text = typeof note === 'string' && note.trim() ? note.trim() : L.placeholder;
  const out = [`## ${L.head} — ${L.types[type] ?? type}`, text];

  // Helpers stay inside: the page receives this function's source alone (see the file header).
  const journeyLines = (t, n) => [
    `## ${L.target} ${n} — ${L.journey} ${t.step} ${t.title}`,
    ...(t.sources?.length ? [`${L.sources}: ${t.sources.join(' · ')}`] : []),
  ];
  const frLine = (fr) => {
    const label = [fr.id, fr.name, fr.status].filter(Boolean).join(' ');
    const files = Array.isArray(fr.files) && fr.files.length ? ` (${fr.files.join(', ')})` : fr.file ? ` (${fr.file})` : '';
    return `- ${label}${files}`;
  };
  const stepLine = (step) => `${L.step}: ${step.id} ${step.title}${step.human ? ` — ${L.human}: ${step.human}` : ''}`;
  const featureLines = (t, n) => {
    const meta = [t.title, t.domain ? `${L.domain} ${t.domain}` : null, `${t.stateLabel} ${t.pct}%`].filter(Boolean);
    return [
      `## ${L.target} ${n} — \`${t.id}\` ${meta.join(' · ')}`,
      ...(t.docs?.length ? [`${L.read}: ${t.docs.join(' · ')}`] : []),
      ...(t.frs?.length ? [`${L.reqs}:`, ...t.frs.map(frLine)] : []),
      ...(t.files?.length ? [`${L.files}:`, ...t.files.map((p) => `- \`${p}\``)] : []),
      ...(t.step ? [stepLine(t.step)] : []),
    ];
  };
  const frTargetLines = (t, n) => {
    const head = [t.id, t.name, t.status].filter(Boolean).join(' · ');
    const where = t.featureId ? `${L.feature}: \`${t.featureId}\`${t.featureTitle ? ` ${t.featureTitle}` : ''}` : null;
    return [
      `## ${L.target} ${n} — ${L.frTarget} ${head}`,
      ...(where ? [where] : []),
      ...(t.summary ? [t.summary] : []),
      ...(t.files?.length ? [`${L.files}:`, ...t.files.map((p) => `- \`${p}\``)] : []),
    ];
  };
  const fileTargetLines = (t, n) => [
    `## ${L.target} ${n} — ${L.fileTarget} \`${t.path}\``,
    ...(t.featureId ? [`${L.feature}: \`${t.featureId}\``] : []),
    ...(t.layer ? [`${L.layer}: ${t.layer}`] : []),
  ];

  list.forEach((t, index) => {
    if (t.kind === 'journey') out.push('', ...journeyLines(t, index + 1));
    else if (t.kind === 'fr') out.push('', ...frTargetLines(t, index + 1));
    else if (t.kind === 'file') out.push('', ...fileTargetLines(t, index + 1));
    else out.push('', ...featureLines(t, index + 1));
  });

  const tailLines = () => {
    const hasFeature = list.some((t) => t.kind !== 'journey');
    const hasJourney = type === 'experiment' || list.some((t) => t.kind === 'journey');
    const gate = cmds.quality_gate ?? cmds.quality_check;
    return [
      ...(hasFeature || !list.length ? [`- ${L.pilot}`] : []),
      ...(hasJourney ? [`- ${L.record}${cmds.decision_record ? `: \`${cmds.decision_record}\`` : ''}.`] : []),
      ...(gate ? [`- ${L.quality}: \`${gate}\``] : []),
    ];
  };
  const tail = tailLines();
  if (tail.length) out.push('', `## ${L.how}`, ...tail);
  return `${out.join('\n')}\n`;
}
