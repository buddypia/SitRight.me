/**
 * Feature-map vocabulary: feature states, UI approval statuses and keys, next pipelines.
 *
 * Why a copy of the schema enums: this module ships alone in the transplant bundle, where neither
 * docs/_templates/context_schema.json nor a JSON-schema validator exists. P1's
 * tests/unit/feature-map-vocab.test.mjs pins these lists to the schema so the two copies cannot drift.
 * No aliases: a state outside FEATURE_STATES is an error, never normalized (DESIGN §6.2 — aliases
 * absorbed drift and hid it in the source project).
 *
 * Boundary-uniform: node built-ins and relative imports only.
 */

export const FEATURE_STATES = Object.freeze([
  'Idle',
  'Discovery',
  'Briefing',
  'SpecDrafting',
  'SpecUpdating',
  'UiApproval',
  'Implementing',
  'BugFixing',
  'SyncingStatus',
  'Reviewing',
  'Done',
  'Blocked',
  'AwaitingUser',
  'Failed',
  'SpecApproved',
  'Archived',
]);

/**
 * The lifecycle as a reviewer reads it, left to right. Every state sits in exactly one phase
 * (tests/unit/feature-map-view.test.mjs); `track: false` phases are stops beside the main line,
 * not steps on it.
 */
export const FLOW_PHASES = Object.freeze([
  { id: 'idle', label: '대기', states: ['Idle'], track: true },
  { id: 'discovery', label: '발견', states: ['Discovery', 'Briefing'], track: true },
  { id: 'spec', label: '스펙', states: ['SpecDrafting', 'SpecUpdating', 'SpecApproved'], track: true },
  { id: 'ui', label: '화면 승인', states: ['UiApproval'], track: true },
  { id: 'build', label: '구현', states: ['Implementing', 'BugFixing'], track: true },
  { id: 'review', label: '검증', states: ['SyncingStatus', 'Reviewing'], track: true },
  { id: 'done', label: '완료', states: ['Done'], track: true },
  { id: 'stopped', label: '멈춤', states: ['Blocked', 'AwaitingUser', 'Failed'], track: false },
  { id: 'archived', label: '보관', states: ['Archived'], track: false },
]);

/** What a builder reads for each raw state; the raw value stays in the data and in the files. */
export const STATE_LABELS = Object.freeze({
  Idle: '대기',
  Discovery: '탐색',
  Briefing: '브리핑',
  SpecDrafting: '스펙 작성',
  SpecUpdating: '스펙 수정',
  UiApproval: '화면 승인',
  Implementing: '구현 중',
  BugFixing: '버그 수정',
  SyncingStatus: '상태 동기화',
  Reviewing: '검토 중',
  Done: '완료',
  Blocked: '차단',
  AwaitingUser: '사용자 대기',
  Failed: '실패',
  SpecApproved: '스펙 승인됨',
  Archived: '보관',
});

export const UI_APPROVAL_LABELS = Object.freeze({
  approved: '승인',
  rejected: '요수정',
  in_review: '검토 중',
  pending: '대기',
  'n/a': '해당 없음',
});

export const PIPELINE_LABELS = Object.freeze({
  NEW_FEATURE: '새 기능',
  MODIFY_FEATURE: '기능 수정',
  RESEARCH: '조사',
  DOCS_ONLY: '문서만',
});

export const UI_APPROVAL_STATUSES = Object.freeze([
  'approved',
  'rejected',
  'in_review',
  'pending',
  'n/a',
]);

export const UI_APPROVAL_KEYS = Object.freeze([
  'status',
  'approved_ui_hash',
  'approved_screens',
  'approved_nav_hash',
  'approved_at',
  'rejected_reason',
  'revision_count',
  'last_updated_at',
  'evidence',
]);

export const PIPELINES = Object.freeze(['NEW_FEATURE', 'MODIFY_FEATURE', 'RESEARCH', 'DOCS_ONLY']);

/** Same rule as the source project's recommendPipeline: archived → docs, blocked → research, started → modify. */
export function recommendPipeline({ state, percentage }) {
  if (state === 'Archived') return 'DOCS_ONLY';
  if (state === 'Blocked') return 'RESEARCH';
  if (Number(percentage) > 0) return 'MODIFY_FEATURE';
  return 'NEW_FEATURE';
}

/** Code-point order. localeCompare depends on the ICU build, so outputs would differ per machine. */
export function compareCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
