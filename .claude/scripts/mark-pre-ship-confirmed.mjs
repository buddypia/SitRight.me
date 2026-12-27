#!/usr/bin/env node

/**
 * mark-pre-ship-confirmed.mjs — Pre-Ship Review Panel confirmation marker creation CLI
 *
 * Why (R-CM-029 Rule 3.1 Proposal-stage obligation):
 *   (a) Threat: When pre-ship-review-guard deny message presents absolute path substring
 *       `mkdir -p /abs/main/.tmp && touch /abs/main/.tmp/pre-ship-review-confirmed-<key>`,
 *       AI operating in worktree cwd risks (1) path truncation or (2) unintentional relative
 *       path shortening, creating marker in wrong `.tmp/` (worktree-local), leading to
 *       recurrent deny loop.
 *   (b) Previous gap: Deny message only provided cwd-agnostic absolute path substring without safety net.
 *   (c) Simpler alternative: Single-line CLI guarantees identical result regardless of invocation cwd.
 *
 * Usage:
 *   node .claude/scripts/mark-pre-ship-confirmed.mjs <branch-or-worktree-path>
 *   node /abs/path/.claude/scripts/mark-pre-ship-confirmed.mjs feature/foo
 *   node /abs/path/.claude/scripts/mark-pre-ship-confirmed.mjs .worktrees/fix__bar
 *
 * Behavior:
 *   - Automatically resolves main project root as parent of the git common dir.
 *   - Creates marker `<main>/.tmp/pre-ship-review-confirmed-<safeBranchKey>` (mkdir -p + touch).
 *   - safeBranchKey / inferBranchFromWorktreePath via worktree-plan-path.mjs SSOT.
 *   - Outputs resulting path to stdout.
 *
 * Exit codes:
 *   0 — Marker creation succeeded
 *   1 — Missing arguments / git common-dir resolve failure / mkdir/touch failure
 *
 * Boundary (R-CM-028): Perspective 1 (brief2dev repo itself) only.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  inferBranchFromWorktreePath,
  preShipMarkerPath,
  resolveWorktreePlanPath,
  safeBranchKey,
} from '../../.cli/lib/worktree-plan-path.mjs';
import {
  LEGACY_QUALITY_LABELS,
  TRIVIAL_SKIP_LIMITS,
  VALID_QUALITY_LABELS,
  checkLabelEvidence,
  checkTrivialClaim,
  checkVerificationObligations,
  formatReviewRemedy,
  namesChangedPath,
} from '../../.cli/lib/quality-gate-labels.mjs';
import { listShipChangedFiles, measureShipScale } from '../../.cli/lib/ship-scale.mjs';
import { findGitDirs, linkedWorktrees } from '../../.cli/lib/git-dirs.mjs';
import { resolveMainRepoRoot } from '../../.cli/lib/worktree-path.mjs';
import { parseUncheckedPlanItems } from '../../.cli/lib/worktree-plan-status.mjs';
import {
  readQualityGateRecord,
  checkQualityGateStaleness,
  persistQualityLabel,
} from './lib/worktree-quality-gate.mjs';
import { evaluateSteps, resolveReviewDiffId } from './lib/pre-ship-steps.mjs';
import { resolveShipBaseBranch } from '../../.cli/lib/ship-base-branch.mjs';
import { readCurrentTaskPassport, resolveAcceptanceContract } from './lib/task-passport.mjs';
import { evaluateAcceptance, formatAcceptanceReport } from './lib/task-acceptance.mjs';
import { checkRedOnBase } from './lib/red-on-base.mjs';
import { findPassingReceipt, readReceipts, treeFingerprint } from './lib/gate-receipt.mjs';
import { isDirectInvocation } from './lib/direct-invocation.mjs';

/**
 * Resolves main project root as parent of git common-dir, from disk: no git call, so a loaded machine
 * cannot make a repository look like none.
 *
 * @param {string} cwd
 * @returns {string|null} Absolute path, or null outside a git repository
 * @throws {Error} When a `.git` file on the way points nowhere
 */
export function resolveMainRoot(cwd = process.cwd()) {
  const commonDir = findGitDirs(cwd)?.commonDir;
  if (!commonDir) return null;
  return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir; // a bare repository is its own root
}

/**
 * Repo whose `.tmp/` receives the marker. An absolute worktree path names its own repo; using the
 * cwd repo instead writes the marker where the target's ship guard never looks.
 *
 * @param {string} arg
 * @param {() => string|null} [cwdRootFn]
 * @returns {string|null}
 */
export function resolveMarkerRoot(arg, cwdRootFn = resolveMainRoot) {
  return (isAbsolute(arg) && resolveMainRepoRoot(arg)) || cwdRootFn();
}

/**
 * Extracts branch name from argument (worktree path or branch name). An absolute path is a worktree wherever
 * it is, and gives the key `ops.mjs#shipReviewMarkerKey` and the ship guard look for.
 *
 * @param {string} arg
 * @returns {string|null}
 */
export function resolveBranch(arg) {
  if (!arg) return null;
  if (isAbsolute(arg) || arg.includes('.worktrees/') || arg.includes('.worktrees\\')) {
    return inferBranchFromWorktreePath(resolve(arg));
  }
  return arg;
}

/**
 * Resolves existing worktree absolute directory from branch name: under `.worktrees/`, else wherever git
 * has it on record. Every check here goes through this, and one that finds no worktree is skipped.
 *
 * @param {string} mainRoot
 * @param {string|null} branch
 * @returns {string|null}
 */
export function resolveWorktreeDir(mainRoot, branch) {
  // join() throws on null, which crashed buildMarkerPayload.
  if (!branch) return null;
  const candidates = [
    join(mainRoot, '.worktrees', branch),
    join(mainRoot, '.worktrees', safeBranchKey(branch)),
  ];
  return (
    candidates.find((c) => existsSync(c)) ??
    linkedWorktrees(mainRoot).find((dir) => inferBranchFromWorktreePath(dir) === branch) ??
    null
  );
}

/**
 * Computes marker file path — SSOT: worktree-plan-path.mjs#preShipMarkerPath.
 */
export const markerPath = preShipMarkerPath;

/**
 * Validates and normalizes --quality argument.
 *
 * @param {string|null|undefined} raw
 * @returns {string|null} Valid label or null
 */
export function parseQualityLabel(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return VALID_QUALITY_LABELS.has(trimmed) ? trimmed : null;
}

/**
 * Creates marker file (mkdir -p + write/touch).
 *
 * @param {string} path
 * @param {string} content
 */
/**
 * Marker contents.
 *
 * `review_diff_id` stamps what the human approved so ship can re-check it after its own base merge.
 * Without it the approval was verified once, here, and never again — and ship then merges
 * `origin/<base>`, whose conflict resolution can rewrite the branch's own files. Reader:
 * `ops.mjs#assertApprovalFreshAfterBaseMerge`. Null when no base ref resolves (fail-open, matching
 * the fallback in `pre-ship-steps`).
 *
 * The base comes from `resolveShipBaseBranch` — the same config `ops.mjs` reads — because the reader
 * compares against *its* base. This was hardcoded `'main'`, so on a project shipping onto another
 * branch the stamp and the comparison measured different diffs and every ship reported a stale
 * approval that was not stale. See `.cli/lib/ship-base-branch.mjs`.
 */
export function buildMarkerPayload(mainRoot, branch, quality, acceptance = null, approval = null, verification = null) {
  const wtDir = resolveWorktreeDir(mainRoot, branch);
  return {
    quality_gate: quality,
    confirmed_at: new Date().toISOString(),
    // The checks read this folder. Reader: worktree-plan-path.mjs#otherMarkerWorktree.
    worktree: wtDir ? realpathSync(wtDir) : null,
    review_diff_id: wtDir ? resolveReviewDiffId(wtDir, resolveShipBaseBranch(mainRoot)) : null,
    // DEFECT 2 visibility: a 0-criteria (or never-recorded) acceptance contract is fail-open by
    // design (ADR contract-reconciliation-harness) — but that must not mean invisible. Persisting
    // the status here means a human re-opening the marker later can see "acceptance: 0 criteria"
    // without re-deriving it from stderr, which is the panel's only other surface for it.
    acceptance_status: summarizeAcceptanceStatus(acceptance),
    // Read by ops.mjs into the ledger row, where approval-trust.mjs finds auto-approved ships.
    // Only an evaluated approval step says who approved; --force and the skips record nobody.
    approval_mode: approval?.mode ?? null,
    risk_tier: approval?.tier ?? null,
    // What the gate itself re-ran for `verified` — the label's evidence, not the author's record of it.
    verification:
      verification && !verification.skipped
        ? {
            empirical: verification.empirical,
            formal: verification.formal,
            rerun_ok: verification.ok,
            // verified | skipped:<why it could not run> — recorded, never silent.
            red_on_base: verification.redOnBase
              ? verification.redOnBase.reason
                ? `${verification.redOnBase.status}:${verification.redOnBase.reason}`
                : verification.redOnBase.status
              : null,
          }
        : null,
  };
}

/** Reduces a checkAcceptance() result to the small shape recorded on the marker (DEFECT 2). */
function summarizeAcceptanceStatus(acceptance) {
  if (!acceptance) return { recorded: false, criteria_count: 0, skipped: 'not_evaluated' };
  const criteriaCount = acceptance.report?.total ?? 0;
  return {
    recorded: criteriaCount > 0,
    criteria_count: criteriaCount,
    ok: acceptance.ok,
    skipped: acceptance.skipped ?? null,
    source: acceptance.source ?? null,
    recorded_at: acceptance.recordedAt ?? null,
  };
}

export function createMarker(path, content = '') {
  mkdirSync(dirname(path), { recursive: true });
  if (content === '' && existsSync(path)) {
    const now = new Date();
    utimesSync(path, now, now);
  } else {
    writeFileSync(path, content);
  }
}

/**
 * Pre-checks PLAN.md for incomplete checkboxes.
 *
 * @param {string} mainRoot
 * @param {string|null} branch
 * @param {boolean} force
 * @returns {{ok: boolean, skipped?: string, unchecked?: string[], planPath?: string}}
 */
export function checkPlanCheckboxes(mainRoot, branch, force) {
  if (!branch) return { ok: true, skipped: 'staged_mode' };
  if (force) return { ok: true, skipped: 'force_flag' };

  const wtPath = resolveWorktreeDir(mainRoot, branch);
  if (!wtPath) return { ok: true, skipped: 'worktree_absent' };

  const planPath = resolveWorktreePlanPath(wtPath);
  if (!existsSync(planPath)) return { ok: true, skipped: 'plan_absent' };

  let content;
  try {
    content = readFileSync(planPath, 'utf-8');
  } catch {
    return { ok: true, skipped: 'plan_unreadable' };
  }
  const unchecked = parseUncheckedPlanItems(content);
  if (unchecked.length === 0) return { ok: true };
  return { ok: false, unchecked, planPath };
}

/**
 * Re-runs the task contract's executable acceptance[] (R-CM-038 Rule 6 / R-CM-010) against the
 * worktree before the marker is created. This is the only place the AI's own definition of done is
 * machine-checked after the work — the Stop-time guard it replaces could only see "a verification
 * command ran". Fail-open when there is no applicable contract or no acceptance recorded (the
 * contract is optional); fail-closed when a recorded criterion fails. Freshness is advisory only —
 * every new prompt rotates the objective sha, so requiring it would make the check dead at ship time.
 *
 * DEFECT 1 root-cause fix: the contract is resolved **by branch** via `resolveAcceptanceContract`
 * (durable branch-keyed store first, session passport only as a fallback that must itself declare
 * the same branch) — never by blindly trusting whichever session happens to be calling this. A
 * contract recorded for a different branch (or a passport that never declared this branch) can no
 * longer satisfy this gate; see `task-passport.mjs#resolveAcceptanceContract` for the precedence.
 *
 * @param {string} mainRoot
 * @param {string|null} branch
 * @param {boolean} force
 * @param {{readPassport?: (root: string) => object|null, exec?: (command: string, cwd: string) => void}} [deps]
 * @returns {{ok: boolean, skipped?: string, stale?: boolean, report?: object, root?: string, source?: string, recordedAt?: string|null}}
 */
export function checkAcceptance(mainRoot, branch, force, deps = {}) {
  if (!branch) return { ok: true, skipped: 'staged_mode' };
  if (force) return { ok: true, skipped: 'force_flag' };
  const { interp, source, passport } = resolveAcceptanceContract(mainRoot, branch, {
    readPassport: deps.readPassport ?? readCurrentTaskPassport,
  });
  if (!interp) {
    // No contract applies to THIS branch — either nothing was ever recorded (no_passport), or a
    // passport/contract exists but belongs to a different branch, which must be indistinguishable
    // from "nothing recorded for this branch" (no_acceptance) so it cannot silently satisfy the gate.
    return { ok: true, skipped: passport === null ? 'no_passport' : 'no_acceptance' };
  }
  const acceptance = Array.isArray(interp.acceptance) ? interp.acceptance : [];
  if (acceptance.length === 0) return { ok: true, skipped: 'no_acceptance' };
  const root = resolveWorktreeDir(mainRoot, branch);
  if (!root || !existsSync(root)) return { ok: true, skipped: 'worktree_absent' };
  // Staleness diffs against "current active objective" — meaningful only for a session passport
  // (there is a live session to compare against); a durable branch contract has no such reference
  // point, so recorded_at is surfaced instead (see summarizeAcceptanceStatus / buildMarkerPayload).
  const stale = source === 'session_passport'
    ? interp.objective_sha256 !== passport?.active_objective?.sha256
    : false;
  const report = evaluateAcceptance(acceptance, { root, exec: deps.exec });
  return { ok: report.ok, stale, report, root, source, recordedAt: interp.recorded_at ?? null };
}

/**
 * Checks mailbox quality-gate.json PROOF verdict.
 *
 * @param {string} mainRoot
 * @param {string|null} branch
 * @param {boolean} force
 * @param {string|null} [cliLabel]
 * @param {(worktreePath: string) => string} [execFn] — Test-injectable HEAD resolver
 * @returns {{ok: boolean, skipped?: string, reason?: string, verdict?: string, proofLabel?: string, evidenceMarkers?: string[], proofPath?: string, warning?: string, recordedSha?: string, currentSha?: string, stalenessChecked?: boolean, stalenessSkipped?: 'head_sha_absent'|'head_sha_unresolvable'}}
 */
/**
 * Staleness-related denial reasons (stale HEAD, or an unresolved timeout on the staleness check).
 * @returns {object|null} a denial result, or null if staleness does not block the marker.
 */
function checkQualityGateStalenessVerdict(record, path, staleness) {
  if (staleness.checked && staleness.stale) {
    return {
      ok: false,
      reason: 'stale',
      verdict: record.verdict,
      proofPath: path,
      recordedSha: staleness.recordedSha,
      currentSha: staleness.currentSha,
    };
  }
  // Previously a stderr warning that still issued the marker. A timeout means the tree may have
  // moved while we were unable to look, and the ship-side check shares this same resolver — so
  // warning here left both defences down at once. R-CM-008 Rule 6 already settled the direction
  // for this exact shape: unresolved → deny, never passthrough.
  if (staleness.unresolved === 'timeout') {
    return {
      ok: false,
      reason: 'staleness_unresolved',
      verdict: record.verdict,
      proofPath: path,
      recordedSha: staleness.recordedSha,
    };
  }
  return null;
}

/**
 * Label-related denial reasons (CLI/PROOF label mismatch, or a claimed label lacking gates[] evidence).
 * @returns {object|null} a denial result, or null if the label checks out.
 */
function checkQualityGateLabelVerdict(record, path, cliLabel) {
  if (record.quality_label && cliLabel && record.quality_label !== cliLabel) {
    return {
      ok: false,
      reason: 'label_mismatch',
      verdict: record.verdict,
      proofLabel: record.quality_label,
      proofPath: path,
    };
  }
  const claimedLabel = record.quality_label || cliLabel;
  const evidence = checkLabelEvidence(claimedLabel, record.gates);
  if (evidence.required && !evidence.satisfied) {
    return {
      ok: false,
      reason: evidence.legacy ? 'legacy_label' : 'label_evidence_missing',
      verdict: record.verdict,
      proofLabel: claimedLabel,
      missingMethods: evidence.missing,
      evidenceProblems: evidence.problems,
      proofPath: path,
    };
  }
  return null;
}

/**
 * Re-runs the PROOF's verification obligations at the worktree — the step that makes `verified` a
 * measurement instead of a record. A PROOF `command` is text the author wrote; until this ran, no code
 * executed it, so a green PROOF said only that someone typed "pass".
 *
 * Every empirical and formal gate is proven at this worktree's exact content, one of two ways:
 *   1. a receipt from run-gate.mjs — the command ran WITHOUT a timeout, exited 0, and the tree content
 *      (git tree hash incl. untracked files) is identical to the tree now; or
 *   2. a re-run here (cwd = worktree, budget shared with task acceptance's evaluator).
 * A re-run that times out is INCONCLUSIVE (reason `rerun_inconclusive`) — never a pass; run it through
 * run-gate.mjs and retry: a full suite outlasts any fixed re-run timeout under load.
 * One failure rejects the marker. Each empirical command must also name a path the branch
 * changed — a green suite that never touches the change is not evidence about it. Fail-open only
 * where nothing can be measured (no worktree / no PROOF); `--force` bypasses like every check here.
 *
 * @param {{exec?: Function, changedFilesFn?: (wt: string) => string[]|null, readFn?: Function}} [deps]
 * @returns {{ok: boolean, skipped?: string, reason?: string, report?: object, unrelated?: string[], empirical?: number, formal?: number}}
 */
/**
 * Proves each command criterion by an exit-0 receipt on the current tree content when one exists,
 * and re-runs the rest. The merged report keeps the criteria's original order.
 *
 * @returns {ReturnType<typeof evaluateAcceptance>}
 */
export function proveGates(criteria, wtPath, branch, deps = {}) {
  let tree = null;
  try {
    tree = (deps.treeFn ?? treeFingerprint)(wtPath);
  } catch {
    tree = null; // unknown tree: nothing can be reused, every gate is re-run
  }
  const receipts = tree ? (deps.receiptsFn ?? readReceipts)(wtPath, branch) : [];
  const reused = new Map();
  criteria.forEach((c, i) => {
    const r = findPassingReceipt(receipts, c.target, tree);
    if (r) reused.set(i, r);
  });
  const pending = criteria.filter((_, i) => !reused.has(i));
  const ran = evaluateAcceptance(pending, { root: wtPath, exec: deps.exec });
  if (ran.invalid) return ran;
  const results = [];
  let next = 0;
  criteria.forEach((c, i) => {
    const r = reused.get(i);
    if (r) {
      results.push({
        index: i, kind: 'command', target: c.target, expect: 'pass', ok: true, status: 'pass',
        detail: `receipt: exit 0 on tree ${r.tree.slice(0, 12)} after ${Math.round(r.duration_ms / 1000)}s (${r.finished_at}) — not re-run`,
      });
    } else {
      results.push({ ...ran.results[next++], index: i });
    }
  });
  const failed = results.filter((r) => !r.ok).length;
  const inconclusive = results.filter((r) => r.status === 'inconclusive').length;
  return { ok: failed === 0, total: results.length, failed, inconclusive, results };
}

export function checkVerificationRerun(mainRoot, branch, force, quality, deps = {}) {
  if (quality !== 'verified') return { ok: true, skipped: 'not_verified_label' };
  if (!branch) return { ok: true, skipped: 'staged_mode' };
  // --force skips the re-run, so nothing was verified: the label would let the ledger and T1
  // auto-approval count an unverified ship as verified (code-reviewer hypothesis #7).
  if (force) return { ok: false, reason: 'force_cannot_verify' };
  const wtPath = resolveWorktreeDir(mainRoot, branch);
  if (!wtPath) return { ok: true, skipped: 'worktree_absent' };
  const { record } = (deps.readFn ?? readQualityGateRecord)(wtPath, branch);
  if (!record) return { ok: true, skipped: 'proof_absent' };
  const { empirical, formal, problems, satisfied } = checkVerificationObligations(record.gates);
  // Structure is checkQualityGateLabelVerdict's job; this only re-runs what it accepted.
  if (!satisfied) return { ok: true, skipped: 'obligations_unsatisfied' };
  const changed = (deps.changedFilesFn ?? listShipChangedFiles)(wtPath);
  const unrelated = empirical.filter((g) => !namesChangedPath(g.command, changed)).map((g) => g.command);
  if (unrelated.length === empirical.length) {
    // `problems` names every recorded gate the obligations check dropped (a command no runner starts, a
    // shell operator, a non-formal "formal" gate). Without it the operator sees only the survivors and
    // never learns that the gate they meant as the evidence was discarded before this comparison.
    return {
      ok: false, reason: 'empirical_unrelated', unrelated, dropped: problems,
      empirical: empirical.length, formal: formal.length,
    };
  }
  const criteria = [...empirical, ...formal].map((g) => ({ kind: 'command', target: g.command }));
  const report = proveGates(criteria, wtPath, branch, deps);
  const counts = { unrelated, empirical: empirical.length, formal: formal.length };
  if (!report.ok) {
    // Only "did not answer" is inconclusive; one real failure outranks it.
    const reason = report.failed === report.inconclusive ? 'rerun_inconclusive' : 'rerun_failed';
    return { ok: false, reason, report, ...counts };
  }
  // A test that also passes at the merge base says nothing about the change (ADR Known limits).
  const redOnBase = checkRedOnBase(wtPath, empirical, deps.redOnBase ?? {});
  if (redOnBase.status === 'failed') return { ok: false, reason: 'green_on_base', report, redOnBase, ...counts };
  return { ok: true, report, redOnBase, ...counts };
}

export function checkQualityGateVerdict(
  mainRoot,
  branch,
  force,
  cliLabel = null,
  execFn = undefined,
) {
  if (!branch) return { ok: true, skipped: 'staged_mode' };
  if (force) return { ok: true, skipped: 'force_flag' };

  const wtPath = resolveWorktreeDir(mainRoot, branch);
  if (!wtPath) return { ok: true, skipped: 'worktree_absent' };

  const { record, path, error } = readQualityGateRecord(wtPath, branch);
  if (error) return { ok: true, skipped: 'proof_invalid', warning: `${path} — ${error}` };
  if (!record) return { ok: true, skipped: 'proof_absent' };
  if (record.verdict === 'no_go') {
    return { ok: false, reason: 'no_go', verdict: record.verdict, proofPath: path };
  }
  const staleness = execFn
    ? checkQualityGateStaleness(record, wtPath, execFn)
    : checkQualityGateStaleness(record, wtPath);

  const stalenessVerdict = checkQualityGateStalenessVerdict(record, path, staleness);
  if (stalenessVerdict) return stalenessVerdict;

  const labelVerdict = checkQualityGateLabelVerdict(record, path, cliLabel);
  if (labelVerdict) return labelVerdict;

  const stalenessSkipped = staleness.checked
    ? null
    : staleness.recordedSha
      ? 'head_sha_unresolvable'
      : 'head_sha_absent';
  return {
    ok: true,
    verdict: record.verdict,
    proofPath: path,
    stalenessChecked: staleness.checked,
    ...(stalenessSkipped ? { stalenessSkipped } : {}),
  };
}

/**
 * Checks a `trivial_skip` claim against the measured `<base>...HEAD` diff.
 *
 * The label is a size claim (R-CM-030 Rule 10), so it is measured rather than trusted — unlike the
 * review labels, whose evidence is a record. Fail-open when there is no worktree or git cannot
 * measure (R-CM-006 Rule 2); `--force` bypasses like every other check here.
 *
 * @param {(worktreeAbs: string) => ({files: number, loc: number}|null)} [measureFn]
 * @returns {{ok: boolean, skipped?: string, files?: number, loc?: number}}
 */
export function checkTrivialScale(mainRoot, branch, quality, force, measureFn = measureShipScale) {
  if (quality !== 'trivial_skip') return { ok: true, skipped: 'not_trivial' };
  if (!branch) return { ok: true, skipped: 'staged_mode' };
  if (force) return { ok: true, skipped: 'force_flag' };
  const wtPath = resolveWorktreeDir(mainRoot, branch);
  if (!wtPath) return { ok: true, skipped: 'worktree_absent' };
  const measured = measureFn(wtPath);
  if (!measured) return { ok: true, skipped: 'unmeasurable' };
  return checkTrivialClaim(quality, measured);
}

/**
 * Backfills confirmed quality label to PROOF.
 *
 * @returns {string|null} Warning string for stderr (null if none)
 */
export function backfillProofLabel(mainRoot, branch, quality, force) {
  if (!branch || force) return null;
  const wtPath = resolveWorktreeDir(mainRoot, branch);
  if (!wtPath) return null;
  const persist = persistQualityLabel(wtPath, quality, branch);
  if (persist.persisted || persist.reason === 'already_set') return null;
  return (
    `[mark-pre-ship-confirmed] Warning: PROOF label recording skipped (${persist.reason}) — ` +
    `ship ledger will record this ship as 'review skipped'. PROOF: ${persist.path}\n`
  );
}

/**
 * Verifies that all pre-ship steps are completed.
 *
 * @returns {{ok: boolean, skipped?: string, next?: object, warning?: string}}
 */
/**
 * Turns a ready `evaluateSteps` state into the approval-mode result: a fresh human answer wins over
 * auto-approval in the step itself, so the step's own verdict (not `autoApproval.auto`) says who approved.
 */
function resolveApprovalMode(state) {
  const step = state.steps.find((s) => s.id === 'approval');
  const auto = /^Auto-approved/.test(step?.evidence ?? '');
  return { ok: true, approval: { mode: auto ? 'auto' : 'human', tier: state.autoApproval?.tier ?? null } };
}

export function checkPreShipSteps(mainRoot, branch, force, quality = undefined, evaluateFn = evaluateSteps) {
  if (force) return { ok: true, skipped: 'force' };
  // Mirrors the !branch skip in checkPlanCheckboxes / checkQualityGateVerdict.
  if (!branch) return { ok: true, skipped: 'staged_mode' };
  const worktreeAbs = resolveWorktreeDir(mainRoot, branch);
  if (!worktreeAbs || !existsSync(worktreeAbs)) return { ok: true, skipped: 'no_worktree' };
  try {
    // Same base as buildMarkerPayload stamps and as ops.mjs compares — the review_diff_id binding
    // depends on all three being one measurement.
    const state = evaluateFn({
      worktreeAbs,
      branch,
      projectDir: mainRoot,
      baseBranch: resolveShipBaseBranch(mainRoot),
      qualityLabel: quality,
    });
    if (!state.ready) return { ok: false, next: state.next };
    return resolveApprovalMode(state);
  } catch (e) {
    return { ok: true, warning: `Step evaluation failed: ${e?.message ?? e}` };
  }
}

export function validateUnknownFlags(args) {
  const KNOWN_FLAGS = new Set(['--force', '--quality']);
  const qualityIdx = args.indexOf('--quality');
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a !== 'string' || !a.startsWith('--')) continue;
    if (qualityIdx >= 0 && i === qualityIdx + 1) continue;
    if (!KNOWN_FLAGS.has(a)) return a;
  }
  return null;
}

/**
 * Converts checkQualityGateVerdict failure reason into human-readable message.
 *
 * @param {ReturnType<typeof checkQualityGateVerdict>} gate
 * @param {string} quality
 * @returns {string}
 */
function describeGateFailure(gate, quality) {
  return describeVerificationFailure(gate) ?? describeVerdictFailure(gate, quality);
}

/** Rejections owned by the verification obligation (ADR empirical-formal-verification); null otherwise. */
function describeVerificationFailure(gate) {
  if (gate.reason === 'legacy_label') {
    return (
      `${gate.proofLabel} is retired — its evidence was a reviewer's gate name, which no code re-ran.\n` +
      `  Resolution: ${formatReviewRemedy()}.\n` +
      `  Then re-record PROOF with quality_label "verified" (record-quality-gate.mjs) and pass --quality verified,\n` +
      `  or declare --quality self_review_pass with the reason in Panel Decisions.\n`
    );
  }
  if (gate.reason === 'label_evidence_missing') {
    return (
      `PROOF gates[] lacks verification obligations for ${gate.proofLabel} (missing: ${gate.missingMethods?.join(', ') || '-'}).\n` +
      (gate.evidenceProblems?.length ? gate.evidenceProblems.map((p) => `  - ${p}\n`).join('') : '') +
      `  verified resets the skip counter on ship-quality-ledger, so it must rest on what the gate can re-run.\n` +
      `  Resolution A: ${formatReviewRemedy()}\n` +
      `               (e.g. {"name":"unit","method":"empirical","status":"pass","command":"npx vitest run tests/unit/x.test.mjs"},\n` +
      `                     {"name":"types","method":"formal","status":"pass","command":"make q.typecheck"}).\n` +
      `  Resolution B: If not run, downgrade to --quality self_review_pass and document reason in Panel Decisions.\n`
    );
  }
  return null;
}

function describeVerdictFailure(gate, quality) {
  if (gate.reason === 'label_mismatch') {
    return (
      `PROOF quality_label=${gate.proofLabel} ≠ --quality ${quality} — preventing label inflation.\n` +
      `  Resolution: Match --quality to PROOF label, or re-record PROOF with record-quality-gate.mjs if verification level increased.\n`
    );
  }
  if (gate.reason === 'stale') {
    return (
      `PROOF is stale (recorded HEAD ${gate.recordedSha?.slice(0, 7) ?? '?'} ≠ current HEAD ${gate.currentSha?.slice(0, 7) ?? '?'}) — new commits occurred after recording so verdict does not cover current code.\n` +
      `  Procedure: Re-run verdict → re-record via node .claude/scripts/record-quality-gate.mjs → retry this CLI.\n`
    );
  }
  if (gate.reason === 'staleness_unresolved') {
    return (
      `PROOF records HEAD ${gate.recordedSha?.slice(0, 7) ?? '?'} but git HEAD lookup kept timing out, so staleness could not be evaluated.\n` +
      `  This is a machine-load symptom, not a defect in the change: the ship-side check uses the same resolver, so proceeding would leave both defences down at once.\n` +
      `  Procedure: wait for load to drop (uptime), then retry this CLI. No re-recording needed.\n`
    );
  }
  return (
    `verdict=no_go.\n` +
    `  Procedure: Fix findings → re-run verdict → re-record via node .claude/scripts/record-quality-gate.mjs → retry this CLI.\n`
  );
}

/** Splits argv into the flags this CLI knows and its single positional target. */
function parseCliArgs(args) {
  const qualityIdx = args.indexOf('--quality');
  const positional = args.filter(
    (a, i) =>
      a !== '--force' &&
      a !== '--quality' &&
      (qualityIdx < 0 || (i !== qualityIdx && i !== qualityIdx + 1)),
  );
  return {
    force: args.includes('--force'),
    qualityRaw: qualityIdx >= 0 ? args[qualityIdx + 1] : null,
    arg: positional[0],
  };
}

/** Writes the task-acceptance outcome to stderr. Returns false when the marker must be rejected. */
function reportAcceptance(acceptance) {
  if (acceptance.skipped === 'no_acceptance' || acceptance.skipped === 'no_passport') {
    process.stderr.write(
      `[mark-pre-ship-confirmed] Note: no executable acceptance[] bound to this branch (${acceptance.skipped}) — ` +
        'definition of done not machine-checked (fail-open, per ADR). ' +
        'Next time: task-interpretation.mjs record --acceptance --branch <this-branch>. ' +
        'See pre-ship-steps for the same status surfaced in the Panel.\n',
    );
  }
  if (acceptance.ok) return true;
  process.stderr.write(
    `[mark-pre-ship-confirmed] Marker creation rejected — task acceptance ${acceptance.report.failed}/${acceptance.report.total} failed` +
      `${acceptance.stale ? ' (interpretation STALE — objective changed since recording; re-record if the task changed)' : ''}:\n` +
      `${formatAcceptanceReport(acceptance.report)}\n` +
      `  Root: ${acceptance.root}\n` +
      '  Fix the work or re-record the contract: node .claude/scripts/task-interpretation.mjs record --acceptance ...\n' +
      '  Explicit user bypass: --force (mandatory reason in Panel Decisions section).\n',
  );
  return false;
}

/** Fail-open conditions of the PROOF check that deserve a line on stderr but never reject. */
function reportGateWarnings(gate) {
  if (gate.warning) {
    process.stderr.write(
      `[mark-pre-ship-confirmed] Warning: quality-gate.json invalid — proceeding fail-open (${gate.warning})\n`,
    );
  }
  if (gate.stalenessSkipped === 'head_sha_unresolvable') {
    process.stderr.write(
      `[mark-pre-ship-confirmed] Warning: PROOF has head_sha but worktree HEAD query failed — ` +
        `skipped staleness check (fail-open). Check git status.\n`,
    );
  }
}

/** Prints why the verification re-run failed; returns whether marker creation may continue. */
const VERIFICATION_FAILURE_DETAIL = {
  empirical_unrelated: (v) =>
    `  No empirical gate names a path this branch changed: ${v.unrelated.join(' | ')}\n` +
    (v.dropped?.length
      ? '  Recorded gates that were NOT counted as evidence (check these first — one may be the test you ran):\n' +
        v.dropped.map((p) => `    - ${p}\n`).join('')
      : '') +
    '  Run the code you changed (its test file, or the script with its path) and record that command.\n' +
    '  Explicit user bypass: --force with --quality self_review_pass (reason in Panel Decisions).\n',
  force_cannot_verify: () =>
    '  --force skips the re-run, so it cannot claim verified.\n' +
    '  Bypass with --force --quality self_review_pass (reason in Panel Decisions section).\n',
  green_on_base: (v) =>
    v.redOnBase.greenOnBase
      .map((t) => `  Passes at the merge base without the change: ${t.command} (new tests: ${t.files.join(', ')})\n`)
      .join('') +
    '  A new test that is also green on base is not evidence about this change — make it assert the new behavior.\n' +
    '  Explicit user bypass: --force with --quality self_review_pass (reason in Panel Decisions).\n',
  rerun_inconclusive: (v) =>
    `${formatAcceptanceReport(v.report)}\n` +
    `  Nothing failed, but ${v.report.inconclusive} gate(s) could not be proven: a timed-out re-run is not a pass.\n` +
    '  Prove each one without a timeout (it records a receipt bound to this exact tree), then retry this CLI:\n' +
    '    node .claude/scripts/run-gate.mjs <branch> -- <the gate command>\n' +
    '  Any edit after that invalidates the receipt — commit first if you still have changes to make.\n',
  rerun_failed: (v) =>
    `${formatAcceptanceReport(v.report)}\n` +
    '  Fix the change (or the PROOF command if it was recorded wrong), re-record PROOF, retry.\n' +
    '  Explicit user bypass: --force with --quality self_review_pass (reason in Panel Decisions).\n',
};

function reportVerification(verification) {
  if (verification.ok) return true;
  process.stderr.write(
    '[mark-pre-ship-confirmed] Marker creation rejected — verification obligations did not hold (re-run at HEAD, new tests red on base).\n' +
      VERIFICATION_FAILURE_DETAIL[verification.reason](verification),
  );
  return false;
}

/** Validates flags, target and --quality; exits with usage on any error. */
function parseInvocation(argv) {
  const args = argv.slice(2);

  const unknown = validateUnknownFlags(args);
  if (unknown) {
    process.stderr.write(
      `[mark-pre-ship-confirmed] unknown flag: ${unknown}\n` +
        '  known flags: --force / --quality <label>\n' +
        '  Usage: node mark-pre-ship-confirmed.mjs <branch | worktree-path> --quality <label> [--force]\n',
    );
    process.exit(1);
  }

  const { force, qualityRaw, arg } = parseCliArgs(args);

  if (!arg) {
    process.stderr.write(
      'Usage: node mark-pre-ship-confirmed.mjs <branch | worktree-path> --quality <label> [--force]\n',
    );
    process.exit(1);
  }

  const quality = parseQualityLabel(qualityRaw);
  if (!quality) {
    process.stderr.write(
      '[mark-pre-ship-confirmed] --quality <label> is required.\n' +
        '  Labels:\n' +
        '    verified          : empirical + formal gates in PROOF, re-run green by this CLI at HEAD\n' +
        '    self_review_pass  : No verification obligations recorded (reason must be specified in Panel Decisions)\n' +
        '    trivial_skip      : R-CM-030 Rule 10 trivial exemption (≤2 files + ≤20 LOC + non-substantive)\n' +
        `    (retired: ${[...LEGACY_QUALITY_LABELS].join(', ')} — evidence was a gate name nobody re-ran)\n` +
        '\n' +
        `  To earn verified: ${formatReviewRemedy()}\n`,
    );
    process.exit(1);
  }

  return { force, quality, arg };
}

/** Exits with the remaining step when the Pre-Ship step checks are incomplete. */
function requirePreShipSteps(steps, arg, branch) {
  if (steps.ok) return;
  const n = steps.next;
  process.stderr.write(
    '[mark-pre-ship-confirmed] Marker creation rejected — Pre-Ship step checks incomplete.\n' +
      `  Remaining step [${n.index}/${n.total}] ${n.title} (${n.status})\n` +
      `  Evidence: ${n.evidence}\n` +
      (n.remedy ? `  Remedy: ${n.remedy}\n` : '') +
      `  Proceed: node .claude/scripts/pre-ship-steps.mjs next --worktree ${isAbsolute(arg) ? arg : `.worktrees/${branch}`}\n` +
      '  Explicit user bypass: --force (mandatory reason in Panel Decisions section).\n',
  );
  process.exit(1);
}

/**
 * Exits when an absolute path is not the worktree the checks would read: a folder git has no worktree on
 * record for, or one whose key another worktree has. Its marker would vouch for something nobody checked.
 */
function requireCheckedWorktree(mainRoot, branch, arg) {
  if (!isAbsolute(arg)) return;
  const dir = resolveWorktreeDir(mainRoot, branch);
  if (dir && existsSync(arg) && realpathSync(dir) === realpathSync(arg)) return;
  process.stderr.write(
    `[mark-pre-ship-confirmed] Marker creation rejected — the checks for ${arg} (key ${safeBranchKey(branch)}) would read ${dir ?? 'no worktree'}.\n` +
      `  Pass a path \`git worktree list\` shows for ${mainRoot}. If another worktree has the same key, move one: git worktree move.\n`,
  );
  process.exit(1);
}

function main(argv) {
  const { force, quality, arg } = parseInvocation(argv);

  const mainRoot = resolveMarkerRoot(arg);
  if (!mainRoot) {
    process.stderr.write(
      '[mark-pre-ship-confirmed] git common-dir resolve failed (not a git repo?)\n',
    );
    process.exit(1);
  }
  const branch = resolveBranch(arg);
  requireCheckedWorktree(mainRoot, branch, arg);

  const check = checkPlanCheckboxes(mainRoot, branch, force);
  if (!check.ok) {
    process.stderr.write(
      `[mark-pre-ship-confirmed] PLAN.md incomplete checkboxes ${check.unchecked.length} item(s):\n` +
        check.unchecked.map((l) => `  ${l}`).join('\n') +
        `\n\nBypass: --force flag or add (cancelled) / (dropped) / (deferred) / ~~strikethrough~~ marker to item.\n` +
        `PLAN: ${check.planPath}\n`,
    );
    process.exit(1);
  }

  const trivial = checkTrivialScale(mainRoot, branch, quality, force);
  if (!trivial.ok) {
    process.stderr.write(
      `[mark-pre-ship-confirmed] Marker creation rejected — trivial_skip claims ≤${TRIVIAL_SKIP_LIMITS.files} files ` +
        `and ≤${TRIVIAL_SKIP_LIMITS.loc} LOC, but the diff is ${trivial.files} files / ${trivial.loc} LOC.\n` +
        `  Use the label that matches what happened: run ${formatReviewRemedy()},\n` +
        '  or declare --quality self_review_pass with the reason in Panel Decisions.\n' +
        '  A script that passes --quality trivial_skip unconditionally is the observed cause — fix it there.\n' +
        '  Explicit user bypass: --force (mandatory reason in Panel Decisions section).\n',
    );
    process.exit(1);
  }

  const gate = checkQualityGateVerdict(mainRoot, branch, force, quality);
  reportGateWarnings(gate);
  if (!gate.ok) {
    process.stderr.write(
      `[mark-pre-ship-confirmed] Pre-Ship Quality Gate marker creation rejected (R-CM-030 Rule 9): ${describeGateFailure(gate, quality)}` +
        `  PROOF: ${gate.proofPath}\n` +
        `  Explicit user bypass: --force (mandatory reason in Panel Decisions section).\n`,
    );
    process.exit(1);
  }

  // The step check is cheap and the gate commands below are not: reject before running any of them,
  // then check again because the diff may move while they run.
  requirePreShipSteps(checkPreShipSteps(mainRoot, branch, force, quality), arg, branch);

  const acceptance = checkAcceptance(mainRoot, branch, force);
  if (!reportAcceptance(acceptance)) process.exit(1);

  const verification = checkVerificationRerun(mainRoot, branch, force, quality);
  if (!reportVerification(verification)) process.exit(1);

  const steps = checkPreShipSteps(mainRoot, branch, force, quality);
  if (steps.warning) {
    process.stderr.write(`[mark-pre-ship-confirmed] Warning: ${steps.warning} — proceeding fail-open\n`);
  }
  requirePreShipSteps(steps, arg, branch);

  const backfillWarning = backfillProofLabel(mainRoot, branch, quality, force);
  if (backfillWarning) process.stderr.write(backfillWarning);

  const path = markerPath(mainRoot, branch);
  const payload = JSON.stringify(buildMarkerPayload(mainRoot, branch, quality, acceptance, steps.approval, verification));
  try {
    createMarker(path, payload);
  } catch (e) {
    process.stderr.write(`[mark-pre-ship-confirmed] Marker creation failed: ${e.message}\n`);
    process.exit(1);
  }
  process.stdout.write(`${path}\n`);
}

if (isDirectInvocation(import.meta.url)) {
  main(process.argv);
}
