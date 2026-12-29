#!/usr/bin/env node

/**
 * ops.mjs — Unified execution engine for create-pr (3 commands, GitHub Flow, v2 response contract).
 *
 * Commands: verify-plan / ship-worktree / cleanup-worktree
 *
 * Output Contract (v2): stdout single-line JSON
 *   Success: { ok: true,  mode, command, ... }                   (exit 0)
 *   Failure: { ok: false, mode, command, error, hint?, details? } (exit 1)
 *
 *   sync_status values: synced | no_remote | fetch_failed | local_changes | ff_failed
 *
 * Config: .claude/skills/create-pr/config.json
 *   { github_account, base_branch, enforce_ssh_remote?, superset_check_local_branches?,
 *     merged_tree_gate?, card_prefix?, merge_notify? }
 *   (base_branch defaults to main; resolved by .cli/lib/ship-base-branch.mjs.
 *    superset_check_local_branches defaults to true; false skips the unpushed-local-branch warning.
 *    merged_tree_gate: gate command for a project without the CI mirror, see mergedTreeGate.
 *    card_prefix + merge_notify: board card key and notification program, see notifyMergedPr)
 *
 * Invariants: Unstaged/untracked files must remain untouched before and after execution.
 *   - Worktree isolation: Original HEAD invariant.
 *   - Dirty main sync abort: Halts sync without touching local modifications (no auto-stash).
 *
 * Security: All external commands use execFileSync argument arrays (no shell interpretation).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants, cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, realpathSync, rmSync, statSync, lstatSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inferBranchFromWorktreePath,
  otherMarkerWorktree,
  parseWorktreeList,
  resolveWorktreePlanPath,
  safeBranchKey,
} from '../../../.cli/lib/worktree-plan-path.mjs';
import { readQualityGateRecord, checkQualityGateStaleness } from '../lib/worktree-quality-gate.mjs';
import { recordQualityGate } from '../record-quality-gate.mjs';
import { runGate } from '../run-gate.mjs';
import { LEGACY_QUALITY_LABELS, VALID_QUALITY_LABELS } from '../../../.cli/lib/quality-gate-labels.mjs';
import { resolveReviewDiffId } from '../lib/pre-ship-steps.mjs';
import { hasMilestoneDeckTrace } from '../../../.cli/lib/ship-scale.mjs';
import { loadApprovalPolicy } from '../lib/approval-policy.mjs';
import { demotionsFor, loadTrust, saveTrustStore } from '../lib/approval-trust.mjs';
import {
  collectSupersetWarnings,
  detectExternalSupersetRisk,
  detectLocalBranchSupersetRisk,
  formatLocalSupersetWarning,
  formatSupersetWarning,
  localBranchSupersetCheckEnabled,
  resolveSupersetIgnoreDisjointPaths,
} from '../lib/superset-risk.mjs';
import { removeBranchTaskContract } from '../lib/task-passport.mjs';
// isAncestor: worktree-new.mjs 의 기존 export 재사용 (merge-base --is-ancestor boolean 화 SSOT)
import { isAncestor } from '../worktree-new.mjs';
import { classifyScale } from '../lib/ship-deck-core.mjs';
import { appendJsonlAtomicSync } from '../lib/atomic-fs.mjs';
import {
  assessTrunk,
  buildShipRecord,
  countCrossReviewSkipStreak,
  formatCurrentShipNote,
  formatStreakWarning,
  ledgerPath,
  readLedger,
  readTrunkLandings,
} from '../../../.cli/lib/ship-quality-ledger.mjs';
import { parseUncheckedPlanItems } from '../../../.cli/lib/worktree-plan-status.mjs';
import { shipTestLockFindings } from '../../../.cli/lib/test-lock.mjs';
import {
  canonicalizePath,
  INHERITED_REPOSITORY_POINTERS,
  safeGit,
  shellQuote,
  withoutInheritedRepository,
  isDirectInvocation,
} from '../../../.cli/lib/utils.mjs';
import { resolveCardPrefix, resolveShipBaseBranchStrict } from '../../../.cli/lib/ship-base-branch.mjs';
import { detectBarMove, formatBarMoveWarning } from '../../../.cli/lib/self-improving-loop.mjs';
import { liveRetirementTokens } from '../audit-self-improving-loop.mjs';
import {
  buildFileTree,
  buildPostApprovalCompletionReport,
  loadReviewPanelConfig,
} from '../../../.cli/lib/worktree-ship-report.mjs';
import {
  getActiveRunPath,
  getPipelineDataRoot,
  getRunsRoot,
  hasBrief2devMarker,
} from '../../../.cli/lib/layout-resolver.mjs';
import { resolveMainRepoRoot } from '../../../.cli/lib/worktree-path.mjs';
import { execTimeoutFloorMs } from '../../../.cli/lib/utils.mjs';

export {
  buildFileTree,
  collectSupersetWarnings,
  detectExternalSupersetRisk,
  detectLocalBranchSupersetRisk,
  formatLocalSupersetWarning,
  formatSupersetWarning,
  localBranchSupersetCheckEnabled,
};

// ═ Paths + Config ═
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Resolves the project root. Ensures recovery of main worktree root even when AI
 * invokes ops.mjs directly inside a secondary worktree.
 *
 * Priority:
 *   1. `process.env.CLAUDE_PROJECT_DIR` — explicit override (tests / user specified).
 *   2. Parent of `git rev-parse --git-common-dir` — all worktrees share the common root.
 *   3. `__dirname` based fallback — fallback for non-git environments.
 */
export function resolveProjectRoot(cwd = process.cwd()) {
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: withoutInheritedRepository(),
    }).trim();
    if (commonDir && commonDir !== '.' && commonDir !== '') {
      return dirname(resolve(cwd, commonDir));
    }
    process.stderr.write(
      `[ops.mjs] resolveProjectRoot: git common-dir empty (cwd=${cwd}), falling back to __dirname-based path.\n`,
    );
  } catch {
    // Non-git / git uninstalled — fallback to __dirname
  }
  return resolve(__dirname, '..', '..', '..');
}

const PROJECT_DIR = resolveProjectRoot();
const CONFIG_PATH = join(PROJECT_DIR, '.claude', 'skills', 'create-pr', 'config.json');

const CFG = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf-8')) : {};
// Resolved through the shared SSOT rather than re-derived here: `mark-pre-ship-confirmed` stamps
// review_diff_id against this same value, and a second local default is exactly how the two sides
// drifted apart (.cli/lib/ship-base-branch.mjs). Same file as CONFIG_PATH. Strict: ops *acts* on
// the base (PR target, fetch/checkout/ff-merge), so a configured-but-invalid value throws here
// instead of silently becoming 'main' — measurement consumers use the fail-open variant.
const BASE_BRANCH = resolveShipBaseBranchStrict(PROJECT_DIR);
const GH_ACCOUNT = CFG.github_account || null;
const ENFORCE_SSH = CFG.enforce_ssh_remote === true;
// Opt-out for the "other unpushed local branch touched the same files" ship warning. Default on;
// a target that judges the warning unactionable for the shipping session sets it to false.
const CHECK_LOCAL_BRANCH_SUPERSET = localBranchSupersetCheckEnabled(CFG);
const IGNORE_DISJOINT_SUPERSET_PATHS = resolveSupersetIgnoreDisjointPaths(CFG);
const CARD_PREFIX = resolveCardPrefix(PROJECT_DIR);

// Env override exists for tests: each poll spawns gh + sleep, and 60 polls on a saturated machine
// outlast vitest's 30s timeout (2026-12-20, load 107 on 16 cores) though the logic under test needs ~3.
const MERGEABLE_TIMEOUT_MS = Number(process.env.BRIEF2DEV_MERGEABLE_TIMEOUT_MS) > 0
  ? Number(process.env.BRIEF2DEV_MERGEABLE_TIMEOUT_MS)
  : 300_000;
const MERGEABLE_POLL_MS = 5_000;

// ═ Shell ═
// Transient network error patterns for gh/git retries
const TRANSIENT_ERROR_PATTERNS = [
  /ETIMEDOUT/i,
  /ECONNRESET/i,
  /ENETUNREACH/i,
  /EAI_AGAIN/i,
  /ENOTFOUND/i,
  /timed out/i,
  /Client\.Timeout exceeded/i,
  /TLS handshake/i,
  /connection reset/i,
  /reset by peer/i,
  /connection closed/i,
  /could not resolve host/i,
  /temporary failure in name resolution/i,
  /banner exchange/i,
  /kex_exchange_identification/i,
  /Could not read from remote repository/i,
  /Connection refused/i,
];

export function isTransient(err) {
  const msg = String(err && err.message ? err.message : err == null ? '' : err);
  return TRANSIENT_ERROR_PATTERNS.some((re) => re.test(msg));
}

function defaultSleepSeconds(sec) {
  if (!(sec > 0)) return;
  try {
    execFileSync('sleep', [String(sec)], { stdio: 'ignore' });
  } catch {
    /* Ignore sleep failure */
  }
}

export function retryTransient(fn, opts = {}) {
  const attempts = Number.isInteger(opts.attempts) && opts.attempts > 0 ? opts.attempts : 3;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleepSeconds;
  const baseDelaySec = Number.isFinite(opts.baseDelaySec) ? opts.baseDelaySec : 2;
  const transient = typeof opts.isTransient === 'function' ? opts.isTransient : isTransient;
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return fn();
    } catch (e) {
      lastErr = e;
      if (attempt >= attempts || !transient(e)) throw e;
      sleep(Math.min(baseDelaySec * attempt, 8));
    }
  }
  throw lastErr;
}

/**
 * Default budget for one local command. It only has to end a hang: at load 230 on 16 cores a `git diff` in a
 * three-file repository passed the former 30 s (2026-12-23). A `git merge` killed there leaves the files updated
 * and the branch where it was, because the reference-transaction hook (a node process) runs between the two.
 */
const COMMAND_TIMEOUT_MS = 300_000;
/** `git fetch origin <base>`: the same load, plus the network. */
const FETCH = { timeout: 120_000, retry: 3 };

/**
 * Environment for the commands ship runs. Every git here names its repository by `cwd`; an inherited
 * pointer would override it. LANGUAGE keeps git's messages in English, which `isTransient` and
 * `pushFailedOnNetwork` match: under a translated git a dropped connection read as a verdict and was
 * never retried (2026-12-22). It outranks LC_ALL for messages only, so the character encoding stays
 * the user's. Source: https://www.gnu.org/software/gettext/manual/html_node/The-LANGUAGE-variable.html
 */
const childEnv = (env = process.env) => ({ ...withoutInheritedRepository(env), LANGUAGE: 'en' });

function execOnce(cmd, opts = {}) {
  try {
    const r = execFileSync(cmd[0], cmd.slice(1), {
      cwd: opts.cwd || PROJECT_DIR,
      encoding: opts.raw ? 'buffer' : 'utf-8',
      timeout: opts.timeout ?? COMMAND_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv(opts.env),
      maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024,
    });
    return opts.raw ? r : (typeof r === 'string' ? r : r.toString('utf-8')).trim();
  } catch (e) {
    const stderr = (e.stderr || '').toString().trim();
    const err = new Error(`${cmd[0]} failed: ${stderr || e.message}`);
    // Gate runners print their step table to stdout; without this the caller only sees stderr and
    // cannot say *which* step failed.
    err.stdout = (e.stdout || '').toString();
    err.stderr = stderr;
    throw err;
  }
}

function exec(cmd, opts = {}) {
  if (opts.retry && opts.retry > 1) {
    return retryTransient(() => execOnce(cmd, opts), { attempts: opts.retry, sleep: opts.sleep });
  }
  return execOnce(cmd, opts);
}

const git = (args, opts = {}) => exec(['git', ...args], opts);

/**
 * `exec` that also returns stderr. `execFileSync` returns only stdout from a run that succeeded,
 * so a gate's output was lost exactly when the gate passed. Failures throw the same shape as
 * `execOnce`, so `retryTransient` and its callers read them unchanged.
 */
function execCapture(cmd, opts = {}) {
  const once = () => {
    const r = spawnSync(cmd[0], cmd.slice(1), {
      cwd: opts.cwd || PROJECT_DIR,
      encoding: 'utf-8',
      timeout: opts.timeout ?? COMMAND_TIMEOUT_MS,
      env: childEnv(opts.env),
      maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024,
    });
    const stdout = r.stdout || '';
    const stderr = (r.stderr || '').trim();
    if (r.error || r.status !== 0) {
      const err = new Error(
        `${cmd[0]} failed: ${stderr || r.error?.message || `Command failed: ${cmd.join(' ')}`}`,
      );
      err.stdout = stdout;
      err.stderr = stderr;
      throw err;
    }
    return { stdout: stdout.trim(), stderr };
  };
  return opts.retry > 1
    ? retryTransient(once, { attempts: opts.retry, sleep: opts.sleep, isTransient: opts.isTransient })
    : once();
}

/**
 * Observations a gate raised as workflow-command lines (`ci-local-status.mjs#gateNotices` writes
 * them), as `warnings[]` entries naming where they came from. A passing gate has no other way to
 * reach the person shipping: R-CM-041 Rule 5 keeps a finding the run could not judge as an
 * observation, and an observation nobody reads is a dropped finding.
 */
function gateNotices(text, source) {
  return [...text.matchAll(/^::(notice|warning)(?: [^\n]*?)?::(.*)$/gm)].map(
    ([, kind, message]) => `${source} ${kind}: ${message}`,
  );
}

// git, ssh and curl write their own failures at column 0 under these names. A pre-push gate that
// failed shares the stream, and its reasons ("Test timed out in 30000ms") read as network trouble:
// retrying them re-ran the whole suite for a verdict that could not change.
const GIT_OWN_FAILURE_LINE = /^(?:fatal|error|ssh|send-pack|kex_exchange_identification|packet_write_wait|banner exchange|Connection)\b/;

function pushFailedOnNetwork(err) {
  if (!err.stderr) return isTransient(err);
  return isTransient(err.stderr.split('\n').filter((l) => GIT_OWN_FAILURE_LINE.test(l)).join('\n'));
}

/**
 * `git push`, returning what its pre-push gate observed. git hands the hook its own stdout and
 * stderr (measured, git 2.56: hook stdout arrives on push stdout), so both are read.
 */
export function gitPush(args, opts) {
  const { stdout, stderr } = execCapture(['git', 'push', ...args], {
    ...opts,
    isTransient: pushFailedOnNetwork,
  });
  return gateNotices(`${stdout}\n${stderr}`, 'pre-push');
}

/**
 * Builds the gh auth token command for the configured account, or null when none is configured.
 * Without an account ops injects no GH_TOKEN and `gh` picks the account itself (its active login,
 * or a wrapper that routes by directory). Injecting a bare `gh auth token` would pin the active
 * login and override that choice — PRs then go out under the wrong account.
 */
export function buildGhTokenCommand(ghAccount) {
  return ghAccount ? ['gh', 'auth', 'token', '-u', ghAccount] : null;
}

let cachedToken = null;
function ghToken() {
  if (cachedToken) return cachedToken;
  const tokenCmd = buildGhTokenCommand(GH_ACCOUNT);
  if (!tokenCmd) return null;
  try {
    cachedToken = retryTransient(() => exec(tokenCmd), { attempts: 3 });
  } catch (e) {
    const err = new Error(`Failed to retrieve gh auth token (account: ${GH_ACCOUNT}): ${e.message}`);
    err.details = { hint: `Check that gh is logged in as ${GH_ACCOUNT} (gh auth status), or fix config.github_account: ${CONFIG_PATH}` };
    throw err;
  }
  return cachedToken;
}

/**
 * Dedicated timeout for `git push` (40 minutes).
 *
 * The pre-push hook runs the whole CI mirror inside this push, so this budget must contain the
 * *entire* gate, not one step. Measured 2026-08-24: a full 31-step run took 884.8s against the
 * old 900_000 — a 15-second margin, and `retry: 3` on that push would have silently re-run the
 * 15-minute gate three more times. It must exceed the longest step plus its rerun and the queue wait
 * (`vitest-full` 1800s + 300s + `GATE_SLOT_WAIT_MS` 240s, `ci-local-status.mjs`), so raise them together.
 */
export const PUSH_TIMEOUT_MS = 2_400_000;

const gh = (args, opts = {}) => {
  const token = ghToken();
  return exec(['gh', ...args], {
    timeout: 60_000,
    retry: 3,
    ...opts,
    env: { ...process.env, ...(token && { GH_TOKEN: token }), GH_HOST: 'github.com' },
  });
};

function resolveRepo() {
  const url = git(['remote', 'get-url', 'origin']);
  const m = url.match(/[:/]([^:/]+\/[^/]+?)(?:\.git)?$/);
  if (!m) throw new Error(`Failed to parse origin URL: ${url}`);
  return m[1];
}

/**
 * Normalizes `--worktree <p>` argument to an absolute path relative to PROJECT_DIR. Resolved, not joined:
 * `../wt` and `wt/.` must give the marker key the other ship steps derive from the same worktree.
 */
export function resolveWorktreeAbsPath(wtPath) {
  if (!wtPath) return wtPath;
  return resolve(PROJECT_DIR, wtPath);
}

/**
 * Extracts worktree absolute paths from `git worktree list --porcelain`.
 */
const WORKTREE_LINE_RE = /^worktree (.+)$/;

export function parseWorktreePaths(porcelainOutput) {
  if (!porcelainOutput) return [];
  const paths = [];
  for (const line of porcelainOutput.split(/\r?\n/)) {
    const match = WORKTREE_LINE_RE.exec(line);
    if (match) {
      const path = match[1].trim();
      if (path) paths.push(path);
    }
  }
  return paths;
}

/**
 * Classifies `git status --porcelain` output as clean or dirty.
 */
export function parsePorcelainStatus(porcelain) {
  if (!porcelain || !porcelain.trim()) return { status: 'clean' };
  const dirty_paths = porcelain
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith('??'))
    .map((line) => {
      const rest = line.slice(3).trim();
      const arrow = rest.indexOf(' -> ');
      return arrow >= 0 ? rest.slice(arrow + 4).trim() : rest;
    })
    .filter(Boolean);
  return dirty_paths.length > 0 ? { status: 'dirty', dirty_paths } : { status: 'clean' };
}

/**
 * Detects whether main repo working tree has uncommitted modifications post-merge.
 */
export function detectPostMergeMainStatus(cwd = PROJECT_DIR) {
  try {
    const status = git(['status', '--porcelain'], { cwd, timeout: 5_000 });
    return parsePorcelainStatus(status);
  } catch {
    return { status: 'unknown' };
  }
}

// ═ Pure helpers ═

/**
 * Collects the full changed-file list for a just-merged PR.
 *
 * Root-cause fix (A1, observed on PR #1280): `gh pr view --json files` silently caps at 100
 * entries — PR #1280 had 107 files, and the completion report omitted the 7 beyond the cap with
 * no error, no warning, nothing. A capped source must never be used silently.
 *
 * Primary path reuses `myChangedFiles()` — the `git diff --name-only origin/<base>...<tip>` source
 * the bar-move/superset detectors already trust with `HEAD` as the tip (R-CM-008 Rule 9 "same
 * source" contract). It is uncapped by construction and available whenever the local worktree
 * checkout still exists (true for both `createAndMergePr()` call sites at merge time, before
 * worktree cleanup runs). Here the tip is `mergedHead`: the worktree may have moved past the
 * merged commit while ship waited, or back from it, and the list must name what merged.
 *
 * Fallback (`gh api --paginate .../pulls/{n}/files --jq '.[].filename'`) covers the case where no
 * local worktree/base is available — `--paginate` walks every page instead of truncating, unlike
 * `gh pr view --json files`.
 *
 * @param {number} prNumber
 * @param {string} repo `owner/repo`
 * @param {{worktreeDir?: string|null, baseBranch?: string|null, mergedHead?: string, gitFn?: Function, ghFn?: Function}} [opts]
 * @returns {string[]}
 */
export function collectChangedFilesViaPr(prNumber, repo, { worktreeDir = null, baseBranch = null, mergedHead = 'HEAD', gitFn = git, ghFn = gh } = {}) {
  if (worktreeDir && baseBranch) {
    try {
      return myChangedFiles(worktreeDir, baseBranch, gitFn, mergedHead);
    } catch {
      // Local checkout unusable (e.g. already removed) — fall through to gh api below.
    }
  }
  try {
    const out = ghFn(['api', '--paginate', `repos/${repo}/pulls/${String(prNumber)}/files`, '--jq', '.[].filename']);
    return splitNonEmptyLines(out);
  } catch {
    return []; // fail-open (R-CM-006 Rule 2) — a missing changed_files list must not block a merge already done.
  }
}

/**
 * The tracker argv for ship's debt registration, built from the body ship sent and the PR URL it
 * got back. Given only `--pr N`, the tracker fetched both over `gh` — `gh pr view` for the body,
 * `gh repo view` for the URL — one after the other, with no token or retry, inside the runner's
 * 10 s timeout. That time is network wait, and it varies: each call measured 1.7–3.2 s alone, while
 * the hand re-run of #1344's register took 11.02 s wall against 0.21 s CPU — that ship had timed
 * out and registered nothing. With both passed, the register makes no network call.
 *
 * An empty body is still passed: the tracker reads an explicit `--from-text ""` as an empty body,
 * where leaving the flag out sends it back to `gh`. The body goes last so that no body text can
 * shadow a flag the tracker looks up by `indexOf`.
 *
 * @param {number} prNumber
 * @param {{ body?: string, prUrl?: string }} [source]
 * @returns {string[]}
 */
function followupDebtRegisterArgs(prNumber, { body, prUrl } = {}) {
  const args = ['register', '--pr', String(prNumber), '--json'];
  if (prUrl) args.push('--source-url', prUrl);
  if (typeof body === 'string') args.push('--from-text', body);
  return args;
}

/**
 * Ceiling for one tracker run. ETIMEDOUT drops the debt silently — ship has already merged and
 * nothing retries — and the child makes no network call (`followupDebtRegisterArgs`), so its ~0.5 s
 * only passes 10 s when the machine is starved: a ship reported `ETIMEDOUT` for a body with zero
 * items to register. Floored by `execTimeoutFloorMs`, as `safeExec` is.
 */
export const FOLLOWUP_DEBT_REGISTER_TIMEOUT_MS = 30_000;
export const followupDebtRegisterTimeoutMs = () =>
  Math.max(FOLLOWUP_DEBT_REGISTER_TIMEOUT_MS, execTimeoutFloorMs());

/**
 * Runs the tracker with `args` and returns its raw stdout, or `null` when the tracker is not
 * installed. Split out as the injection seam for `registerFollowupDebtFromPr` — the script must
 * exist under `treeDir`, which a unit test's sandbox does not have, so tests inject a runner
 * that runs the real tracker with the argv ship built. Locating the script belongs here rather
 * than in the caller: it is this runner's own precondition, and keeping it here leaves the caller
 * with one sentinel (`null`) and one failure path — anything else that prevents stdout arrives as
 * a thrown error.
 *
 * `treeDir` picks the tracker, and only the tracker: the child keeps ship's env and the cwd
 * `PROJECT_DIR`, and the ledger resolves from those alone (`layout-resolver.mjs#resolveSystemFile`
 * never reads the script's own location), so choosing another tracker never moves the ledger.
 *
 * Not installed is not a failure: R-CM-033 is Perspective 1 only
 * (`deployed-assets.json#rules.never_deploy`) while this script ships to scaffolds, so a scaffold
 * never has the tracker, and a warning for that would reach every ship's completion report, which
 * floors warnings at MEDIUM (R-CM-030 Rule 14). Perspective 1 losing it is caught at pre-push —
 * `tests/unit/followup-debt-tracker.test.mjs` imports it.
 *
 * @param {string[]} args
 * @param {string | null} [treeDir] — the checkout whose tracker runs; `PROJECT_DIR` when absent
 */
function runFollowupDebtRegister(args, treeDir) {
  const scriptPath = join(treeDir ?? PROJECT_DIR, '.claude', 'scripts', 'followup-debt-tracker.mjs');
  if (!existsSync(scriptPath)) return null;
  return execFileSync(process.execPath, [scriptPath, ...args], {
    cwd: PROJECT_DIR,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: followupDebtRegisterTimeoutMs(),
    env: withoutInheritedRepository(),
  });
}

/**
 * Why the tracker child failed, without echoing its argv, which carries the whole PR body.
 * `execFileSync` puts the argv in `e.message` as "Command failed: <argv>" for a child that ran and
 * failed, and quotes a refused argument (a NUL byte) in an `ERR_INVALID_ARG_VALUE` message. So a
 * coded error reports its code, a child that ran reports its signal or exit status — or neither,
 * for a signal Node has no name for — and only the runner's own error reports its message.
 */
function childFailure(e) {
  const stderr = (e.stderr || '').toString().trim();
  const stdout = (e.stdout || '').toString().trim();
  if (stderr || stdout) return stderr || stdout;
  if (e.code) return e.code;
  if (e.signal) return `killed by ${e.signal}`;
  if (e.status) return `exit ${e.status}`;
  // Past the code check, only a child that ran carries `status`; the runner's own Error does not.
  return 'status' in e ? 'killed by a signal Node has no name for' : e.message;
}

/**
 * Registers follow-up debt from the PR description ship sent — the merged description, unless a
 * reused PR's `pr edit` failed (`getOrCreatePr` swallows it) and the PR kept its older one.
 *
 * Returns everything the caller must show the human as one `warnings` array — skip reasons and the
 * tracker's own warnings alike. They were two fields once, and the caller read only `error`: the
 * tracker's malformed-marker warning went to the child's stderr, which this function pipes and
 * reads **only when the child fails**, so on the success path it was dropped. DEBT-326 was
 * registered that way on 2026-09-05 with nothing printed anywhere. One array cannot be half-read.
 *
 * A runner that returns `null` means the tracker is not installed — a scaffold, which never gets
 * it (`runFollowupDebtRegister`). Nothing was skipped there, so it yields no warning.
 *
 * The tracker that parses the body is the one in `source.landedTree`, the tree that just merged.
 * Main's checkout fast-forwards only after the cleanup (`syncMainAfterCleanup`), so its tracker is
 * still the one from before the PR, and a PR that changed the parser had its own follow-ups parsed
 * by the parser it replaced: #1466's three were stored as "(P2) : …", and #1265's three kept their
 * `[MEDIUM]`/`[LOW]` in the description and lost the grade — one MEDIUM became LOW. A merged tree
 * without the tracker does not fall back to main's: once the PR lands, main has none either.
 * Limit: the squash merges onto the base as it stands at merge time, so a tracker change another
 * PR landed after this branch last synced is in the merge but not in this tree.
 *
 * @param {number} prNumber
 * @param {{ body?: string, prUrl?: string, landedTree?: string | null }} [source] — the body ship
 *   sent, the PR URL it got back, and the checkout of the commit that merged
 * @param {(args: string[], treeDir?: string | null) => string | null} [runFn] — Test-injectable
 *   child runner for the tracker argv; returns its stdout, or `null` when the tracker is not
 *   installed
 * @returns {{ warnings: string[], count: number, items: object[] }}
 */
function runWorkBoardPostShip(args, treeDir) {
  const scriptPath = join(treeDir ?? PROJECT_DIR, '.claude', 'scripts', 'work-board.mjs');
  if (!existsSync(scriptPath)) return null;
  return execFileSync(process.execPath, [scriptPath, ...args], {
    cwd: PROJECT_DIR,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
    env: withoutInheritedRepository(),
  });
}

function buildPostShipArgs(prNumber, { branch, body, prUrl, followupItems }) {
  const args = ['post-ship', '--pr', String(prNumber), '--json'];
  if (branch) args.push('--branch', branch);
  if (prUrl) args.push('--pr-url', prUrl);
  let tmpDir = null;
  if (body) {
    tmpDir = mkdtempSync(join(tmpdir(), 'wb-ship-'));
    const bodyPath = join(tmpDir, 'pr-body.md');
    writeFileSync(bodyPath, body, 'utf-8');
    args.push('--body-file', bodyPath);
  }
  if (Array.isArray(followupItems) && followupItems.length > 0) {
    args.push('--debt-json', JSON.stringify(followupItems));
  }
  return { args, tmpDir };
}

function parsePostShipOutput(stdout) {
  const parsed = JSON.parse(String(stdout || '').trim());
  const list = (v) => (Array.isArray(v) ? v : []);
  return { closed: list(parsed.closed), created: list(parsed.created), warnings: list(parsed.warnings) };
}

export function syncWorkBoardAfterShip(
  prNumber,
  { branch = null, body = '', prUrl = null, followupItems = [], landedTree = null } = {},
  runFn = runWorkBoardPostShip,
) {
  const empty = { closed: [], created: [], warnings: [] };
  if (!Number.isInteger(prNumber) || prNumber < 1) return empty;
  let tmpDir = null;
  try {
    const built = buildPostShipArgs(prNumber, { branch, body, prUrl, followupItems });
    tmpDir = built.tmpDir;
    const stdout = runFn(built.args, landedTree);
    return stdout === null ? empty : parsePostShipOutput(stdout);
  } catch (e) {
    return { closed: [], created: [], warnings: [`work-board post-ship skipped: ${childFailure(e)}`] };
  } finally {
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

export function registerFollowupDebtFromPr(prNumber, source = {}, runFn = runFollowupDebtRegister) {
  const skipped = (reason) => ({ warnings: [reason], count: 0, items: [] });
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    return skipped(`followup-debt registration skipped: invalid PR number (${prNumber})`);
  }

  let stdout;
  try {
    stdout = runFn(followupDebtRegisterArgs(prNumber, source), source.landedTree);
  } catch (e) {
    return skipped(`followup-debt registration skipped: ${childFailure(e)}`);
  }
  if (stdout === null) return { warnings: [], count: 0, items: [] };

  try {
    const parsed = JSON.parse((stdout || '').trim());
    return {
      warnings: Array.isArray(parsed.warnings)
        ? parsed.warnings.map((w) => `followup-debt: ${w}`)
        : [],
      count: typeof parsed.registered === 'number' ? parsed.registered : 0,
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch (e) {
    return skipped(`followup-debt stdout parse failed: ${e.message}`);
  }
}

export const MERGE_NOTIFY_TIMEOUT_MS = 10_000;

/** Path of the configured `merge_notify` program: `~/` is the home directory, a relative path starts at the project root. */
export function resolveMergeNotifyScript(configured = CFG.merge_notify) {
  if (typeof configured !== 'string' || !configured.trim()) return null;
  return resolve(PROJECT_DIR, configured.trim().replace(/^~(?=\/)/, homedir()));
}

function isExecutableFile(p) {
  try { return statSync(p).isFile() && (accessSync(p, fsConstants.X_OK), true); } catch { return false; }
}

/** The first `<prefix>-<n>` in the branch name, PR title, PR body or PLAN.md, in that order. */
export function extractCard({ branch, title, body, planText, planPath } = {}, prefix = CARD_PREFIX) {
  if (!prefix) return null;
  const card = new RegExp(`(?<![a-z0-9])${prefix}-(\\d+)(?![a-z0-9])`, 'i');
  const readPlan = () => {
    if (planText !== undefined || typeof planPath !== 'string' || !planPath.trim()) return null;
    try { return readFileSync(planPath, 'utf-8'); } catch { return null; }
  };
  for (const src of [branch, title, body, planText, readPlan]) {
    const val = typeof src === 'function' ? src() : src;
    const match = typeof val === 'string' && card.exec(val);
    if (match) return `${prefix}-${match[1]}`;
  }
  return null;
}

/** Runs the program. A failure names its error code, signal or exit status, never what it printed. */
function runMergeNotify(scriptPath, args, { timeout }) {
  const r = spawnSync(scriptPath, args, { timeout, stdio: 'ignore' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Object.assign(new Error('merge notify failed'), { code: r.signal ? `signal ${r.signal}` : `exit ${r.status}` });
}

/**
 * Tells the project's `merge_notify` program that a card's PR merged: argv is `merged <card> <title> <PR URL>`.
 * Does nothing without the setting, or where the program is not installed. It never changes the ship result:
 * a missing card and a failing program are warnings.
 */
export function notifyMergedPr(info, deps = {}) {
  const { scriptPath, cardPrefix, execNotifyFn, warnFn, timeoutMs } = {
    scriptPath: resolveMergeNotifyScript(), cardPrefix: CARD_PREFIX, execNotifyFn: runMergeNotify,
    warnFn: (msg) => process.stderr.write(`${msg}\n`), timeoutMs: MERGE_NOTIFY_TIMEOUT_MS, ...deps,
  };
  const skip = (reason, warning = null) => {
    if (warning) warnFn(warning);
    return { notified: false, skipped: true, reason, warning };
  };
  if (info.merged !== true) return skip('not_merged');
  if (!scriptPath || !isExecutableFile(scriptPath)) return skip('script_unavailable');
  const card = extractCard(info, cardPrefix);
  if (!card) {
    const why = cardPrefix ? `${cardPrefix}-<n> card not found` : 'card_prefix is not configured';
    return skip('card_not_found', `[ship-worktree] merge notify skipped: ${why}`);
  }
  const title = String(info.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const args = ['merged', card, title || 'merged', info.prUrl || `#${info.prNumber}`];
  try {
    execNotifyFn(scriptPath, args, { timeout: timeoutMs });
    return { notified: true, skipped: false, reason: null, warning: null, args };
  } catch (e) {
    const warning = `[ship-worktree] merge notify failed (${e.code ?? 'execution error'}); merge result unchanged`;
    warnFn(warning);
    return { notified: false, skipped: false, reason: 'notify_failed', warning };
  }
}

function deleteBranchAndStashes(branch) {
  if (!branch) return;
  try {
    const list = git(['stash', 'list']).split('\n').filter(Boolean);
    const toDrop = [];
    list.forEach((line, idx) => {
      const match = line.match(/^(?:stash@\{\d+\}:\s+)?(?:On|WIP on)\s+([^\s:]+):\s*auto-checkpoint/);
      if (match && match[1] === branch) toDrop.push(idx);
    });
    toDrop.reverse().forEach(idx => {
      try { git(['stash', 'drop', `stash@{${idx}}`]); } catch {}
    });
  } catch {}
  try { git(['branch', '-D', branch]); } catch {}
}

export const parseUnchecked = parseUncheckedPlanItems;

const WORKTREE_CMDS = new Set(['verify-plan', 'ship-worktree', 'cleanup-worktree']);
function inferMode(command) {
  if (WORKTREE_CMDS.has(command)) return 'worktree';
  return null;
}

// ═ Args ═
function parseArgs(tokens) {
  const opts = {};
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i].startsWith('--')) continue;
    const key = tokens[i].slice(2);
    opts[key] = (tokens[i + 1] && !tokens[i + 1].startsWith('--')) ? tokens[++i] : true;
  }
  return opts;
}
function requireArg(args, key, { type = 'string' } = {}) {
  const v = args[key];
  if (v === undefined) throw new Error(`--${key} is required`);
  if (type === 'string' && typeof v !== 'string') {
    throw new Error(`--${key} requires a value (got: ${v}). Usage: --${key} <value>`);
  }
  return v;
}

/**
 * Resolves a PR body from `--body` (inline) or `--body-file` (path).
 *
 * A PR body is multi-paragraph markdown, so callers reach for the file form — `gh` itself offers
 * `--body-file` for exactly that reason. It was not accepted here, and `parseArgs` discards flags a
 * command does not read, so the body silently became '' and the PR shipped blank. Measured
 * 2026-08-25: 6 of the last 40 merged PRs have an empty body, and of those, #1067 and #1069 have
 * `--body-file` ship commands on record in `governance-events.jsonl` (the other four were not
 * traced back to an invocation).
 */
export function resolveBodyArg(args) {
  const inline = typeof args.body === 'string' ? args.body : null;
  const path = typeof args['body-file'] === 'string' ? args['body-file'] : null;
  if (inline !== null && path !== null) {
    throw new Error('--body and --body-file are mutually exclusive. Pass exactly one.');
  }
  if (path === null) return inline ?? '';
  if (!existsSync(path)) throw new Error(`--body-file not found: ${path}`);
  return readFileSync(path, 'utf-8');
}

// Pre-Ship Review marker lifecycle (R-CM-030)
const SHIP_REVIEW_MARKER_PREFIX = 'pre-ship-review-confirmed-';
const SHIP_REVIEW_MARKER_MAX_AGE_MS = 60 * 60 * 1000;
/**
 * Absolute path of the pre-ship approval marker. Exported so tests resolve it through the same
 * PROJECT_DIR this module computed, rather than guessing at it from the environment.
 */
export function shipReviewMarkerPath(absWtPath) {
  return join(PROJECT_DIR, '.tmp', `${SHIP_REVIEW_MARKER_PREFIX}${shipReviewMarkerKey(absWtPath)}`);
}

export function shipReviewMarkerKey(branchOrPath) {
  // Key parity SSOT: safeBranchKey ∘ inferBranchFromWorktreePath — the same composition
  // pre-ship-review-guard / mark-pre-ship-confirmed use to *create and check* the marker.
  // The former inline reimplementation produced `.worktrees__fix__bar` for escaped-form
  // paths (`.worktrees/fix__bar`), so the post-ship unlink missed the marker the guard
  // actually honors — a fresh approval survived into the 10-min TTL reuse window.
  if (!branchOrPath) return 'staged';
  return safeBranchKey(inferBranchFromWorktreePath(String(branchOrPath)) ?? String(branchOrPath));
}
// Same window as .cli/hooks/pre-ship-review-guard.mjs (MARKER_TTL_MS): long enough between the human's
// confirmation and the ship call, short enough that a marker cannot outlive the diff it approved.
export const SHIP_REVIEW_MARKER_TTL_MS = 10 * 60 * 1000;

/**
 * Refuses to ship a worktree that has no fresh pre-ship marker (R-CM-030).
 *
 * Why here: the marker was only ever checked by the pre-ship-review-guard PreToolUse hook, which runs
 * inside an AI CLI. Any caller outside one — a plain shell, a remote or scripted session, a CLI whose
 * hooks are off — reached `ship-worktree` with no marker at all and it merged (seen 2026-12-15),
 * leaving the ledger row with approval=null. The script that merges now checks the same condition the
 * hook does: marker present, made for this worktree, newer than the TTL, carrying a valid quality label.
 *
 * Escape hatch: `--force-quality-gate`, the documented user override (reason in Panel Decisions).
 *
 * @param {string} absWtPath
 * @param {boolean} force
 * @param {{markerPathFn?: (wt: string) => string, now?: () => number}} [deps] Test-injectable.
 */
export function assertPreShipMarker(absWtPath, force = false, deps = {}) {
  if (force) return;
  const path = (deps.markerPathFn ?? shipReviewMarkerPath)(absWtPath);
  const next =
    `  node .claude/scripts/mark-pre-ship-confirmed.mjs ${absWtPath} --quality <verified|self_review_pass|trivial_skip>\n` +
    `Standard order: gates → record-quality-gate.mjs → ship-deck.mjs → mark-pre-ship-confirmed.mjs → ship-worktree.\n` +
    `※ User override: --force-quality-gate (reason required in Panel Decisions section)`;
  if (!existsSync(path)) {
    throw new Error(
      `Pre-Ship marker missing: ${path}\n` +
        `ship-worktree will not merge without the Pre-Ship confirmation. Create it, then ship again:\n` + next,
    );
  }
  let marker;
  try {
    marker = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    marker = null;
  }
  if (!marker || typeof marker.quality_gate !== 'string' || !VALID_QUALITY_LABELS.has(marker.quality_gate)) {
    throw new Error(
      `Pre-Ship marker has no valid quality label (empty or hand-made marker?): ${path}\n` +
        `Re-create it with the CLI — never create it by hand (touch):\n` + next,
    );
  }
  const other = otherMarkerWorktree(marker, absWtPath);
  if (other) {
    throw new Error(
      `Pre-Ship marker was made for another worktree: ${other}\n` +
        `${absWtPath} has the same key (${path}), but nobody checked it. Confirm this one, then ship again:\n` + next,
    );
  }
  const ageMs = (deps.now ?? Date.now)() - statSync(path).mtime.getTime();
  if (ageMs > SHIP_REVIEW_MARKER_TTL_MS) {
    throw new Error(
      `Pre-Ship marker is stale (${Math.round(ageMs / 60000)} min old, limit ${SHIP_REVIEW_MARKER_TTL_MS / 60000} min): ${path}\n` +
        `Confirm again so the marker matches what ships now:\n` + next,
    );
  }
}

function unlinkShipReviewMarker(branchOrPath) {
  const path = shipReviewMarkerPath(branchOrPath);
  try { if (existsSync(path)) rmSync(path, { force: true }); } catch {}
}
function gcStaleShipReviewMarkers(maxAgeMs = SHIP_REVIEW_MARKER_MAX_AGE_MS) {
  const dir = join(PROJECT_DIR, '.tmp');
  if (!existsSync(dir)) return;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(SHIP_REVIEW_MARKER_PREFIX)) continue;
      const p = join(dir, name);
      try {
        if (Date.now() - statSync(p).mtime.getTime() > maxAgeMs) rmSync(p, { force: true });
      } catch {}
    }
  } catch {}
}

function checkSshRemoteIfRequired() {
  if (!ENFORCE_SSH) return;
  const remoteUrl = git(['remote', 'get-url', 'origin']);
  const isSsh = remoteUrl.startsWith('git@') || remoteUrl.startsWith('ssh://');
  if (!isSsh) {
    const err = new Error('origin is not an SSH remote');
    err.details = {
      remote_url: remoteUrl,
      hint: 'SSH alias remote required when config.enforce_ssh_remote=true. Switch via git remote set-url and retry.',
    };
    throw err;
  }
}

/**
 * Idempotent PR creation: Reuses open PR with same head and updates title/body.
 */
export function getOrCreatePr({ base, head, title, body, repo }, ghFn = gh) {
  // One body file per call. A single `.tmp/create-pr/body` was shared by every session: one
  // session's ship rewrote it while another's waited on `gh pr list`, so that PR was created with
  // the other's body.
  mkdirSync(join(PROJECT_DIR, '.tmp'), { recursive: true });
  const bodyDir = mkdtempSync(join(PROJECT_DIR, '.tmp', 'create-pr-body-'));
  const bodyFile = join(bodyDir, 'body');
  try {
    writeFileSync(bodyFile, body);
    return createOrReusePr({ base, head, title, repo, bodyFile }, ghFn);
  } finally {
    rmSync(bodyDir, { recursive: true, force: true });
  }
}

function createOrReusePr({ base, head, title, repo, bodyFile }, ghFn) {
  const findExistingPr = () => {
    const existing = ghFn([
      'pr', 'list', '--repo', repo, '--head', head, '--state', 'open',
      '--json', 'number,url',
    ]);
    const parsed = JSON.parse(existing);
    return Array.isArray(parsed) && parsed.length > 0
      ? { prNumber: parsed[0].number, prUrl: parsed[0].url }
      : null;
  };
  const useExisting = (found) => {
    try {
      ghFn(['pr', 'edit', String(found.prNumber), '--repo', repo, '--title', title, '--body-file', bodyFile]);
    } catch {}
    return { prNumber: found.prNumber, prUrl: found.prUrl, existing: true };
  };

  try {
    const found = findExistingPr();
    if (found) return useExisting(found);
  } catch {
    /* Detection failed — fallback to already-exists handler in pr create */
  }

  try {
    const url = ghFn([
      'pr', 'create', '--repo', repo, '--base', base, '--head', head,
      '--title', title, '--body-file', bodyFile,
    ]);
    const prNumber = parseInt(url.match(/\/pull\/(\d+)/)?.[1] || '0', 10);
    if (!prNumber) throw new Error(`Failed to parse PR number: ${url}`);
    return { prNumber, prUrl: url, existing: false };
  } catch (e) {
    if (/already exists/i.test(String(e && e.message))) {
      try {
        const recovered = findExistingPr();
        if (recovered) return useExisting(recovered);
      } catch {
        /* Recovery failed */
      }
    }
    throw e;
  }
}

export function waitMergeable(prNumber, repo, { ghFn = gh, sleepFn = null } = {}) {
  let waited = 0;
  while (waited < MERGEABLE_TIMEOUT_MS) {
    const state = ghFn([
      'pr', 'view', String(prNumber), '--repo', repo,
      '--json', 'mergeStateStatus', '--jq', '.mergeStateStatus',
    ]);
    if (state === 'CLEAN' || state === 'UNSTABLE') return { mergeable: true, state };
    // DIRTY (merge conflict) never resolves by waiting — return immediately so the caller's
    // auto-sync/conflict-resolution branch (state === 'DIRTY') can fire. Without this early
    // return the loop polled to TIMEOUT and that recovery path was dead code (observed 2026-08-26).
    if (state === 'BLOCKED' || state === 'BEHIND' || state === 'DIRTY') return { mergeable: false, state };
    if (sleepFn) sleepFn(MERGEABLE_POLL_MS);
    else execFileSync('sleep', [String(MERGEABLE_POLL_MS / 1000)]);
    waited += MERGEABLE_POLL_MS;
  }
  return { mergeable: false, state: 'TIMEOUT' };
}

/**
 * GitHub's 405 for a base that moved under the merge. It also came right after a push although main had not moved
 * (2026-12-23), so the refusal alone does not say whether the checked commit may still land.
 */
const BASE_MODIFIED_REFUSAL = /Base branch was modified/i;

/** The tip GitHub has for `base`, or null when it cannot be read. */
function remoteBaseTip(repo, base) {
  try {
    return gh(['api', `repos/${repo}/git/ref/heads/${base}`, '--jq', '.object.sha']) || null;
  } catch {
    return null;
  }
}

/**
 * Why a refused merge must not be asked for again, or null when GitHub still has the base at `baseTip`, the checked
 * commit `sha` contains it, and the PR head is `sha`. Containment is asked of the commit, not of the local
 * `origin/<base>`, which another session's fetch can move without this branch having merged it.
 */
function reasonNotToAskAgain({ prNumber, repo, base, baseTip, sha, cwd }) {
  if (!baseTip || remoteBaseTip(repo, base) !== baseTip) return `${base} moved, or GitHub did not say where it is`;
  try {
    git(['merge-base', '--is-ancestor', baseTip, sha], { cwd });
  } catch {
    return `the checked commit does not contain ${base}`;
  }
  try {
    if (gh(['api', `repos/${repo}/pulls/${prNumber}`, '--jq', '.head.sha']) === sha) return null;
  } catch { /* Unread is not unmoved. */ }
  return 'the PR head moved, or GitHub did not say where it is';
}

/**
 * Opens or reuses the PR for `head` and squash-merges it once GitHub reports it mergeable. When
 * GitHub reports it behind, dirty or blocked and `worktreeDir` is given, the sync merges the base
 * into the worktree through the merge and re-checks ship-worktree runs before its first push, then
 * pushes again.
 *
 * `headSha` is the commit ship checked and pushed, and the sync replaces it with the merge it
 * checked. The merge request names that commit, so GitHub refuses it when the PR head has moved
 * since, and what merges is exactly that commit, returned as `mergedHead` with the files it
 * changes as `changed_files`. A refusal that says the base was modified is asked once more when the
 * base and the PR head have not moved and the commit contains the base, after the PROOF check below
 * is run again. Once GitHub has answered, the PROOF is read again unless `forceQualityGate` is set:
 * a no_go recorded since ship's checks stops ship before it merges or defers the PR, and so does a
 * commit made in the worktree since then, unless the PROOF was recorded again at it. With no PROOF
 * there is nothing to compare the worktree's HEAD with, so ship does not stop for such a commit: the
 * merge leaves it out, and the cleanup after the merge keeps it. Every failure between opening the PR
 * and merging it carries `prNumber`, `prUrl` and the warnings so far: the PR stays open on the branch
 * as last pushed, and running ship again reuses it.
 */
export function createAndMergePr({
  base, head, headSha, title, body, deleteBranch = null, noMerge = false, worktreeDir = null,
  forceQualityGate = false, priorWarnings = [],
}) {
  const repo = resolveRepo();
  const { prNumber, prUrl, existing } = getOrCreatePr({ base, head, title, body, repo });

  if (noMerge) {
    return { prNumber, prUrl, merged: false, pending: true, existing };
  }

  let resp;
  let verifiedSha = headSha;
  try {
    let { mergeable, state } = waitMergeable(prNumber, repo);
    if (!mergeable && worktreeDir && (state === 'BEHIND' || state === 'DIRTY' || state === 'BLOCKED')) {
      console.log(`[create-pr] PR #${prNumber} is not mergeable (${state}). Attempting automatic sync and retry.`);
      fetchBaseBranch(worktreeDir);
      mergeBaseAndRecheck(worktreeDir, priorWarnings, forceQualityGate);
      verifiedSha = git(['rev-parse', 'HEAD'], { cwd: worktreeDir });
      priorWarnings.push(
        ...gitPush(['origin', head], { cwd: worktreeDir, timeout: PUSH_TIMEOUT_MS, retry: 3 }),
      );
      console.log(`[create-pr] Updated branch pushed. Re-checking PR status...`);
      ({ mergeable, state } = waitMergeable(prNumber, repo));
    }

    // Read before the check below, so that nothing slow runs between the check and the merge request.
    const baseTip = remoteBaseTip(repo, base);

    // The pinned `sha` below covers the origin; this covers the worktree. A commit made there
    // after `verifiedSha` is not in the pushed head: merging would land the PR without it (the
    // cleanup after the merge keeps it), and deferring would advise merging the PR by hand without
    // it. A no_go recorded meanwhile stops both as well. The commit shows only as a HEAD the PROOF
    // does not name, so it passes with no PROOF, with a PROOF recorded again at it, or when forced.
    if (worktreeDir) assertQualityGateNotNoGo(worktreeDir, forceQualityGate);

    if (!mergeable) {
      return {
        prNumber, prUrl, merged: false, pending: true, existing,
        warnings: [`PR #${prNumber} automatic merge deferred (mergeStateStatus=${state}). Merge manually after CI/review passes.`],
      };
    }

    // `sha` is the commit the PR head must match, or GitHub answers 409 and merges nothing, so a
    // commit pushed to the branch after ship's checks stops the merge instead of landing with it.
    // Source: https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request
    const requestMerge = () => JSON.parse(gh([
      'api', '--method', 'PUT',
      '-H', 'Accept: application/vnd.github+json',
      `/repos/${repo}/pulls/${prNumber}/merge`,
      '-f', `merge_method=squash`,
      '-f', `sha=${verifiedSha}`,
    ]));
    try {
      resp = requestMerge();
    } catch (refusal) {
      if (!BASE_MODIFIED_REFUSAL.test(refusal.message)) throw refusal;
      defaultSleepSeconds(MERGEABLE_POLL_MS / 1000);
      const reason = reasonNotToAskAgain({ prNumber, repo, base, baseTip, sha: verifiedSha, cwd: worktreeDir });
      if (reason) {
        console.log(`[create-pr] GitHub refused PR #${prNumber}: base branch modified. Stopping: ${reason}.`);
        throw refusal;
      }
      // A commit or a no_go recorded in the worktree during the wait must stop the merge here as well.
      if (worktreeDir) assertQualityGateNotNoGo(worktreeDir, forceQualityGate);
      console.log(`[create-pr] GitHub refused PR #${prNumber}: base branch modified. ${base} and the PR head have not moved, asking once more.`);
      resp = requestMerge();
    }
    if (!resp.merged) throw new Error(`PR #${prNumber} merge failed`);
  } catch (err) {
    // The PR is already open, so the error names it. The warnings travel with it because the
    // caller reports them only from a result this function returns.
    err.details = {
      ...(priorWarnings.length > 0 ? { warnings: [...priorWarnings] } : {}),
      ...err.details,
      prNumber,
      prUrl,
    };
    throw err;
  }

  if (deleteBranch) {
    try { gh(['api', '--method', 'DELETE', `/repos/${repo}/git/refs/heads/${deleteBranch}`]); } catch {}
  }

  const changed_files = collectChangedFilesViaPr(prNumber, repo, {
    worktreeDir, baseBranch: base, mergedHead: verifiedSha,
  });
  const changed_files_tree = buildFileTree(changed_files);
  const warnings = [];
  // The worktree still holds what merged: cleanup runs after this returns.
  const followupDebt = registerFollowupDebtFromPr(prNumber, { body, prUrl, landedTree: worktreeDir });
  warnings.push(...followupDebt.warnings);
  const workBoardSynced = syncWorkBoardAfterShip(prNumber, {
    branch: deleteBranch || head || null,
    body,
    prUrl,
    followupItems: followupDebt.items,
    landedTree: worktreeDir,
  });

  return {
    prNumber, prUrl, sha: resp.sha, mergedHead: verifiedSha, merged: true, pending: false, existing,
    changed_files, changed_files_tree, warnings,
    followup_debt_registered: { count: followupDebt.count, items: followupDebt.items },
    work_board_synced: workBoardSynced,
  };
}

// ═ Worktree ═

const splitNonEmptyLines = (s) => String(s).split('\n').map((line) => line.trim()).filter(Boolean);

function myChangedFiles(absWtPath, baseBranch, gitFn, tip = 'HEAD') {
  return splitNonEmptyLines(
    gitFn(['diff', '--name-only', `origin/${baseBranch}...${tip}`], { cwd: absWtPath }),
  );
}

export function tryAutoResolveConflicts(absWtPath, conflictingFiles) {
  if (!conflictingFiles || conflictingFiles.length === 0) return true;

  console.log(`[auto-resolve] Conflicting files detected: ${conflictingFiles.join(', ')}`);

  const LOCKFILE_PATTERNS = [/package-lock\.json$/, /pnpm-lock\.yaml$/, /yarn\.lock$/];
  const WORKTREE_PRIVATE_PATTERNS = [/\.tmp\/worktree-.*\/PLAN\.md$/];

  const isLockfile = (file) => LOCKFILE_PATTERNS.some((pattern) => pattern.test(file));
  const isWorktreePrivate = (file) =>
    WORKTREE_PRIVATE_PATTERNS.some((pattern) => pattern.test(file));
  const unresolvable = conflictingFiles.filter(
    (file) => !isLockfile(file) && !isWorktreePrivate(file),
  );

  if (unresolvable.length > 0) {
    console.log(`[auto-resolve] Non-auto-resolvable files found: ${unresolvable.join(', ')}`);
    console.log(
      `[auto-resolve] Reconcile manually: .claude/skills/create-pr/references/merge-conflict-resolution.md`,
    );
    return false;
  }

  try {
    for (const file of conflictingFiles) {
      if (isLockfile(file)) {
        console.log(`[auto-resolve] Resolving ${file}: selecting --theirs and regenerating package lock`);
        git(['checkout', '--theirs', file], { cwd: absWtPath });
        if (file.endsWith('package-lock.json')) {
          try { exec(['npm', 'install'], { cwd: absWtPath }); } catch {}
        } else if (file.endsWith('pnpm-lock.yaml')) {
          try { exec(['pnpm', 'install'], { cwd: absWtPath }); } catch {}
        } else if (file.endsWith('yarn.lock')) {
          try { exec(['yarn', 'install'], { cwd: absWtPath }); } catch {}
        }
        git(['add', file], { cwd: absWtPath });
      } else {
        console.log(`[auto-resolve] Resolving ${file}: selecting --ours`);
        git(['checkout', '--ours', file], { cwd: absWtPath });
        git(['add', file], { cwd: absWtPath });
      }
    }

    const remaining = git(['diff', '--name-only', '--diff-filter=U'], { cwd: absWtPath }).trim();
    if (remaining.length > 0) {
      console.log(`[auto-resolve] Unresolved conflicts remain: ${remaining}`);
      return false;
    }

    git(['commit', '--no-edit'], { cwd: absWtPath });
    console.log(`[auto-resolve] All conflicts resolved automatically; merge commit created.`);
    return true;
  } catch (err) {
    console.error(`[auto-resolve] Error during conflict resolution: ${err.message}`);
    return false;
  }
}

export function shouldRecordShipQuality(result) {
  return result?.merged === true;
}

/**
 * Appends the ship row and reports what the ledger and the trunk now say.
 *
 * Returns warnings (possibly empty) rather than one string, because a failed write is a different
 * fact from a skip streak. The append used to sit in a bare `catch {}`; a silently dropped row is
 * indistinguishable from a gate bypass to the trunk reconciliation, which would then report this
 * process's own failure as someone else's merge. Never throws: the merge already happened, and
 * failing now would leave the caller unable to tell which half succeeded.
 *
 * @returns {string[]}
 */
export function recordShipQualityAndDetectStreak({
  pr,
  branch,
  snapshot,
  result,
  nowIso = new Date().toISOString(),
  readLedgerFn = readLedger,
  readLandingsFn = () => readTrunkLandings(BASE_BRANCH, (args) => git(args, { cwd: PROJECT_DIR })),
  appendFn = (record) => appendJsonlAtomicSync(ledgerPath(), record),
}) {
  if (!shouldRecordShipQuality(result)) return [];
  const record = buildShipRecord({
    ...snapshot,
    pr,
    branch,
    at: nowIso,
    merge_sha: typeof result?.sha === 'string' ? result.sha : null,
  });
  const warnings = [];
  let prior;
  try {
    // Read before appending: the reconciliation must see the ledger as it stood before this ship.
    prior = readLedgerFn();
  } catch (e) {
    warnings.push(`ship quality ledger could not be read (${e?.message ?? e}); streak check skipped.`);
  }
  const writeFailure = appendShipRecord(appendFn, record, pr);
  if (writeFailure) warnings.push(writeFailure);
  if (prior !== undefined) warnings.push(...detectStreakOverTrunk(prior, record, readLandingsFn));
  // Kept branch-free on purpose: this function sits at the complexity ratchet's ceiling.
  warnings.push(formatCurrentShipNote(record, { proofPath: snapshot?.proof_path }));
  return warnings.filter(Boolean);
}

/** Appends `record`; returns a warning when the write failed, null otherwise. */
function appendShipRecord(appendFn, record, pr) {
  try {
    appendFn(record);
    return null;
  } catch (e) {
    let where = 'the ship quality ledger';
    try {
      where = ledgerPath();
    } catch {
      /* path unresolvable — keep the generic name */
    }
    return (
      `ship quality ledger write FAILED (${e?.message ?? e}) at ${where}. PR #${pr} merged, but no ` +
      'row was recorded — the trunk reconciliation will report this merge as a landing with no ledger ' +
      'row until the row is restored. Fix the path and append the row manually.'
    );
  }
}

/**
 * Streak + bypass census for the ship that just merged.
 *
 * `record` is appended after the reconciliation rather than joined by it: GitHub merged server-side
 * and nothing fetched since, so its squash commit is not in the local `origin/<base>` and joining would
 * drop this ship from its own streak. The census (`unrecorded`) is computed without it, since a newest
 * recorded entry would bury every earlier bypass by construction.
 */
function detectStreakOverTrunk(prior, record, readLandingsFn) {
  const warnings = [];
  try {
    const landings = readLandingsFn();
    const trunk = assessTrunk({ ledger: prior, landings });
    if (!trunk.trunkRead) {
      warnings.push(
        `trunk (origin/${BASE_BRANCH}) could not be read — the gate-bypass check did not run for this ` +
          'ship. The streak below counts ledger rows only.',
      );
    }
    const streak = formatStreakWarning({
      ...countCrossReviewSkipStreak([...trunk.entries, record]),
      unrecorded: trunk.unrecorded,
      unrecordedTotal: trunk.unrecordedTotal,
    });
    if (streak) warnings.push(streak);
  } catch (e) {
    warnings.push(`ship quality ledger check failed: ${e?.message ?? e}`);
  }
  return warnings;
}

function readProofLabel(absWtPath) {
  try {
    const proof = readQualityGateRecord(absWtPath);
    return { quality_label: proof.record?.quality_label ?? null, proof_path: proof.path ?? null };
  } catch {
    return { quality_label: null, proof_path: null }; /* Missing PROOF */
  }
}

export function collectShipQualitySnapshot({
  absWtPath,
  branch,
  baseBranch,
  gitFn = git,
  projectDir = PROJECT_DIR,
  existsFn = existsSync,
  readdirFn = readdirSync,
}) {
  let scale = null;
  try {
    scale = measureWorktreeDiffScale({ absWtPath, baseBranch, gitFn }).scale;
  } catch {
    /* Scale determination failure */
  }
  const { quality_label, proof_path } = readProofLabel(absWtPath);
  let milestone_deck = false;
  try {
    milestone_deck = hasMilestoneDeckTrace(projectDir, safeBranchKey(branch), { existsFn, readdirFn });
  } catch {
    /* fs error */
  }
  // proof_path is not a ledger field — it only names where a null label was looked for.
  return { scale, quality_label, milestone_deck, proof_path, ...readMarkerApproval(absWtPath) };
}

/**
 * Persists escapes found or rejudged in trunk history so they outlive the scan window, and names new ones.
 * Runs after the merge; never throws (same contract as the ledger append above).
 */
export function syncApprovalTrust({
  loadPolicyFn = () => loadApprovalPolicy(PROJECT_DIR),
  loadTrustFn = loadTrust,
  saveFn = saveTrustStore,
  readLedgerFn = readLedger,
} = {}) {
  try {
    // No policy, or one without `escape` (the scaffold copy carries ui/stage only): escape tracking
    // is not enabled here. P1's missing policy already surfaces as the ship gate's T2 `no_policy`.
    const { policy } = loadPolicyFn();
    if (!policy?.raw?.escape) return [];
    const trust = loadTrustFn({
      projectDir: PROJECT_DIR,
      baseBranch: BASE_BRANCH,
      ledger: readLedgerFn(),
      policy,
      runGit: (args) => git(args, { cwd: PROJECT_DIR }),
    });
    if (trust.added.length + (trust.rejudged?.length ?? 0) === 0) return [];
    saveFn(trust.storePath, trust.store);
    return escapeWarnings(trust);
  } catch (e) {
    return [`approval trust sync failed: ${e?.message ?? e}`];
  }
}

/**
 * Syncs approval trust after cleanup so `origin/<base>` already carries the merged commit
 * (avoiding attributing this ship's escapes to the next unrelated ship). When cleanup did not run
 * or did not fetch the merge commit yet, runs a fail-open base fetch before syncing.
 */
export function syncApprovalTrustAfterShip({
  result,
  projectDir = PROJECT_DIR,
  baseBranch = BASE_BRANCH,
  gitFn = git,
  fetchFn = fetchBaseBranch,
  syncFn = syncApprovalTrust,
} = {}) {
  if (result?.merged && result?.sha) {
    try {
      gitFn(['merge-base', '--is-ancestor', result.sha, `origin/${baseBranch}`], { cwd: projectDir });
    } catch {
      try { fetchFn(projectDir); } catch { /* fail-open */ }
    }
  }
  return syncFn();
}

/**
 * Only an unresolved escape demotes its areas — trustState counts one whose fix grew its own guard
 * (or that has a registered prevention) as prevented — so only those may claim a demotion; the rest
 * are still named, because every escape counts toward the escape rate. A prevented escape's area can
 * still be demoted by another, unprevented escape; that one is named the way the ship gate names it.
 */
function escapeWarnings({ added, state }) {
  const unresolved = new Set(state.unresolved.map((e) => e.id));
  const named = (list) => list.map((e) => `${e.id} [${e.areas.join(', ')}]`).join('; ');
  const demoting = added.filter((e) => unresolved.has(e.id));
  const prevented = added.filter((e) => !unresolved.has(e.id));
  const stillDemoted = demotionsFor([...new Set(prevented.flatMap((e) => e.areas))], state);
  return [
    demoting.length &&
      `approval escape(s) detected: ${named(demoting)} — ` +
        'these areas now need human approval until a prevention guard is registered ' +
        '(node .claude/scripts/approval-trust.mjs status).',
    prevented.length &&
      `approval escape(s) detected: ${named(prevented)} — already prevented by a guard, so these demote no area ` +
        '(still counted in the escape rate: node .claude/scripts/approval-trust.mjs status).' +
        (stillDemoted.length
          ? ` Still demoted by an unprevented escape: ${stillDemoted.map((d) => `${d.area} (${d.escape})`).join(', ')}.`
          : ''),
  ].filter(Boolean);
}

/** How the marker says this ship was approved (`mark-pre-ship-confirmed`); nulls when unstamped. */
function readMarkerApproval(absWtPath) {
  try {
    const marker = JSON.parse(readFileSync(shipReviewMarkerPath(absWtPath), 'utf-8'));
    return { approval: marker?.approval_mode ?? null, risk_tier: marker?.risk_tier ?? null };
  } catch {
    return { approval: null, risk_tier: null };
  }
}

export function measureWorktreeDiffScale({ absWtPath, baseBranch, gitFn = git }) {
  const numstatText = gitFn(['diff', '--numstat', `origin/${baseBranch}...HEAD`], {
    cwd: absWtPath,
  });
  let files = 0;
  let loc = 0;
  for (const line of numstatText.split('\n')) {
    const m = line.trim().match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    files += 1;
    if (m[1] !== '-') loc += Number(m[1]);
    if (m[2] !== '-') loc += Number(m[2]);
  }
  return { files, loc, ...classifyScale({ files, loc }) };
}

export function detectBarMoveWarning({ absWtPath, baseBranch, gitFn = git }) {
  try {
    const diff = gitFn(['diff', `origin/${baseBranch}...HEAD`], { cwd: absWtPath });
    return formatBarMoveWarning(detectBarMove(diff, { liveTokens: liveRetirementTokens(diff, absWtPath) }));
  } catch {
    return null;
  }
}

function runStalenessAll(script) {
  try {
    const out = execFileSync('node', [script, '--all', '--json'], {
      cwd: PROJECT_DIR,
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(out);
  } catch (err) {
    // --all exits 1 when any target is stale; its JSON is still on stdout.
    try {
      return JSON.parse(err.stdout);
    } catch {
      return null; // advisory only — never block a merge that already happened
    }
  }
}

/**
 * Names the recorded transplant targets this merge made stale (a stale bundle file is among changed_files),
 * with the re-transplant command. Only brief2dev has the staleness checker (it is not transplanted), so this
 * is a no-op in targets. Without it, merged harness fixes sat unapplied downstream until someone happened to
 * run transplant-staleness — 3 of 4 recorded targets were stale unnoticed (2026-09-23). Re-transplanting
 * writes into another repository, so this reports; it never applies.
 */
export function detectTransplantTargetsMadeStale(changedFiles, { projectDir = PROJECT_DIR, run = runStalenessAll } = {}) {
  const script = join(projectDir, '.claude/scripts/transplant-staleness.mjs');
  if (!changedFiles || !changedFiles.length || !existsSync(script)) return [];
  const changed = new Set(changedFiles);
  return ((run(script) || {}).targets || [])
    .flatMap((t) => (t.bundles || []).map((b) => ({ target: t.target, sync_command: t.sync_command, ...b })))
    .map((b) => ({ ...b, hit: [...(b.changed || []), ...(b.added || [])].filter((f) => changed.has(f)) }))
    .filter((b) => b.stale && b.hit.length)
    .map((b) => `transplant target made stale by this merge: ${b.target} [${b.bundle}] (${b.hit.join(', ')}). ${staleTargetRemedy(b)}`);
}

/**
 * A re-transplant keeps a target's managed-file edits (kept or 3-way merged), so it is the remedy either way.
 * The remedy is one runnable command, not a procedure: the old `--target <worktree of X>` placeholder left
 * worktree creation, bundle choice and the commit to whoever read it, and they were skipped (2026-12-20).
 * The command comes from the staleness report (`sync_command`): this file ships to targets, which do not
 * carry the sync tool, so it must not name the tool's path itself.
 */
function staleTargetRemedy(b) {
  const edited = b.locally_modified || [];
  const command = b.sync_command
    ? `Preview: ${b.sync_command}; after user confirmation add --apply ` +
      `(re-transplants every stale bundle in a worktree of that repo and commits there; ship it with that repo's flow).`
    : `Re-transplant the stale bundle into a worktree of that repo and ship it with that repo's flow.`;
  if (!edited.length) return command;
  return (
    `It edited ${edited.length} managed file(s) locally (${edited.slice(0, 3).join(', ')}${edited.length > 3 ? ', ...' : ''}); ` +
    `re-transplant keeps them (unchanged upstream → as is, otherwise 3-way merged; --dry-run lists which). ` +
    `Upstream the edits every project needs. ${command}`
  );
}

export function mergeShipWarnings({
  result,
  supersetWarnings = [],
  preservationWarnings = [],
  runBundle = null,
  cleanupResult = null,
}) {
  return [
    ...(result.warnings || []),
    ...supersetWarnings,
    ...preservationWarnings,
    ...(runBundle?.warnings ?? []),
    ...(cleanupResult?.warnings ?? []),
  ];
}

export function composeCleanupHint({ cleanup = true, merged = false, wtPath, cleanupResult = null }) {
  if (!cleanup && merged) {
    return `worktree not cleaned up — run: node .claude/scripts/create-pr/ops.mjs cleanup-worktree --worktree ${wtPath}`;
  }
  const cr = cleanupResult ?? {};
  return cr.ok === false ? (cr.hint ?? null) : null;
}

export function composeShipResponse({
  result,
  supersetWarnings = [],
  preservationWarnings = [],
  runBundle = null,
  cleanupResult = null,
  cleanedUp = false,
  cleanup = true,
  wtPath,
  postMergeMainStatus = null,
  projectDir = PROJECT_DIR,
}) {
  const cr = cleanupResult ?? {};
  const mergedWarnings = mergeShipWarnings({
    result,
    supersetWarnings,
    preservationWarnings,
    runBundle,
    cleanupResult,
  });
  const cleanup_hint = composeCleanupHint({
    cleanup,
    merged: result.merged,
    wtPath,
    cleanupResult,
  });

  const workBoardHint = existsSync(join(projectDir, '.claude', 'scripts', 'work-board.mjs'))
    ? 'For discovered defects/improvements/remaining work: `work-board.mjs recommend` → `add --problem "..." --push-github`, `claim` before parallel work, `sync` across environments, review on `#/tools/ops`.'
    : null;

  return {
    ok: true,
    ...result,
    warnings: mergedWarnings,
    cleanedUp,
    cleanup_sync_status: cr.sync_status ?? null,
    cleanup_hint,
    ...(workBoardHint ? { work_board_hint: workBoardHint } : {}),
    post_merge_main_status: postMergeMainStatus,
    run_bundle: runBundle,
    completion_report_markdown: buildPostApprovalCompletionReport({
      result: { ...result, warnings: mergedWarnings },
      cleanup,
      cleanedUp,
      cleanupResult,
      wtPath,
      postMergeMainStatus,
      // Project-localized report copy (.claude/config/pre-ship-review-panel-sections.json `labels`).
      labels: loadReviewPanelConfig(projectDir).labels,
    }),
  };
}

function runOutputCandidateRelPaths(absWtPath) {
  const pipelineRoot = getPipelineDataRoot();
  const pipelineRootName = basename(pipelineRoot);
  const candidates = [
    join(pipelineRootName, relative(pipelineRoot, dirname(getActiveRunPath()))),
    join(pipelineRootName, relative(pipelineRoot, getRunsRoot())),
  ];
  const isBrief2devNative = absWtPath ? hasBrief2devMarker(absWtPath) : false;
  if (isBrief2devNative) {
    candidates.push('output', 'docs/pipeline-log');
  }
  return candidates;
}

function safeBundleName(value) {
  return String(value || 'worktree')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'worktree';
}

function scanTreeStats(root) {
  let files = 0;
  let bytes = 0;
  function walk(current) {
    const stat = statSync(current);
    if (stat.isFile()) {
      files += 1;
      bytes += stat.size;
      return;
    }
    if (!stat.isDirectory()) return;
    for (const entry of readdirSync(current)) {
      walk(join(current, entry));
    }
  }
  walk(root);
  return { files, bytes };
}

export function detectRunOutputCandidates(absWtPath) {
  return runOutputCandidateRelPaths(absWtPath)
    .map((relPath) => ({ relPath, absPath: join(absWtPath, relPath) }))
    .filter((candidate) => existsSync(candidate.absPath));
}

export function preserveWorktreeRunOutputs(absWtPath, branch, options = {}) {
  const candidates = detectRunOutputCandidates(absWtPath);
  const warnings = [];
  if (candidates.length === 0) {
    return {
      ok: true,
      skipped: true,
      warnings: ['No run/output candidate paths to preserve.'],
      copied_paths: [],
      total_files: 0,
      total_bytes: 0,
    };
  }

  const createdAt = options.createdAt || new Date().toISOString();
  const timestamp = createdAt.replace(/[:.]/g, '-');
  const bundlePath = options.bundlePath || join(
    PROJECT_DIR,
    '.tmp',
    'run-bundles',
    `${safeBundleName(branch)}-${timestamp}`,
  );
  mkdirSync(bundlePath, { recursive: true });

  let headSha = null;
  try {
    headSha = git(['rev-parse', 'HEAD'], { cwd: absWtPath });
  } catch {
    warnings.push('Failed to resolve worktree HEAD sha — recorded manifest.head_sha=null.');
  }

  const copied = [];
  let totalFiles = 0;
  let totalBytes = 0;
  for (const candidate of candidates) {
    const dest = join(bundlePath, candidate.relPath);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(candidate.absPath, dest, { recursive: true, force: true });
    const stats = scanTreeStats(dest);
    totalFiles += stats.files;
    totalBytes += stats.bytes;
    copied.push({
      source: candidate.absPath,
      destination: dest,
      relative_path: candidate.relPath,
      files: stats.files,
      bytes: stats.bytes,
    });
  }

  const manifest = {
    schema_version: '1.0',
    created_at: createdAt,
    branch,
    base_branch: BASE_BRANCH,
    source_worktree: absWtPath,
    head_sha: headSha,
    copied,
    total_files: totalFiles,
    total_bytes: totalBytes,
    candidates_considered: runOutputCandidateRelPaths(absWtPath),
    exclusion_rules: [
      'Only known brief2dev run/output roots are copied.',
      'node_modules, .git, and arbitrary .tmp contents are not candidate roots.',
    ],
  };
  const manifestPath = join(bundlePath, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');

  return {
    ok: true,
    skipped: false,
    bundle_path: bundlePath,
    manifest_path: manifestPath,
    copied_paths: copied.map((entry) => entry.relative_path),
    total_files: totalFiles,
    total_bytes: totalBytes,
    warnings,
  };
}

function cmdVerifyPlan(args) {
  const wtPath = requireArg(args, 'worktree');
  const planPath = resolveWorktreePlanPath(resolveWorktreeAbsPath(wtPath));
  if (!existsSync(planPath)) throw new Error(`PLAN.md not found: ${planPath}`);
  const content = readFileSync(planPath, 'utf-8');
  const force = args.force === true;
  const unchecked = parseUnchecked(content);
  if (!force && unchecked.length > 0) {
    throw new Error(
      `There are ${unchecked.length} uncompleted tasks in PLAN.md:\n${unchecked.join('\n')}\n\n` +
      `※ Override: Use --force or mark items with (cancelled)/(dropped)/(deferred)/~~strikethrough~~`
    );
  }
  return {
    ok: true,
    message: unchecked.length === 0
      ? 'All PLAN checkboxes completed (or cancelled/ignored)'
      : `--force override: ignoring ${unchecked.length} uncompleted items`,
    unchecked_count: unchecked.length,
  };
}

/**
 * PROOF freshness message shown when ship itself moved HEAD by merging the base branch in.
 *
 * Kept distinct from the default wording because the two read as opposite accusations: the default
 * says "you committed after recording", which is bewildering to a human who committed nothing.
 * Here the mutator is this script.
 *
 * This path is machine-only. The human approval is bound to the branch's contributed diff
 * (`pre-ship-steps.mjs#resolveReviewDiffId`), which a base merge normally leaves untouched; when it
 * does not (the cases that docblock lists), `assertApprovalFreshAfterBaseMerge` re-asks the human.
 * Re-verifying the PROOF does not by itself re-ask the human. That separation exists because it once
 * did: with the approval bound to HEAD, this same merge invalidated it and one ship consumed four
 * approvals (observed 2026-08-27).
 */
const BASE_MERGE_STALE_REASON =
  `ship merged origin/${BASE_BRANCH} into the branch, so the tree that lands is no longer the tree ` +
  `the PROOF certified. The merge is intentionally kept — rolling it back would re-merge and ` +
  `re-stale on every attempt. Re-verify and retry; this check does not ask the human to approve again.`;

/**
 * @param {string} absWtPath
 * @param {boolean} [force]
 * @param {string|null} [staleReason] Prepended to the staleness error to name what moved HEAD.
 * @param {(worktreePath: string) => string} [execFn] Test-injectable HEAD resolver.
 */
export function assertQualityGateNotNoGo(absWtPath, force = false, staleReason = null, execFn = undefined) {
  if (force) return;
  const { record, path } = readQualityGateRecord(absWtPath);
  if (!record) return;
  if (record.verdict === 'no_go') {
    throw new Error(
      `Pre-Ship Quality Gate verdict=no_go recorded: ${path}\n` +
      `Fix issues → re-evaluate verdict → re-record via record-quality-gate.mjs and retry.\n` +
      `※ User override: --force-quality-gate (reason required in Panel Decisions section)`
    );
  }
  const staleness = execFn
    ? checkQualityGateStaleness(record, absWtPath, execFn)
    : checkQualityGateStaleness(record, absWtPath);
  if (staleness.checked && staleness.stale) {
    throw new Error(
      `Pre-Ship Quality Gate PROOF is stale: ${path}\n` +
      (staleReason ? `${staleReason}\n` : '') +
      `New commit occurred after recorded HEAD ${staleness.recordedSha?.slice(0, 7) ?? '?'} ` +
      `(current HEAD ${staleness.currentSha?.slice(0, 7) ?? '?'}).\n` +
      `Re-evaluate verdict → re-record via record-quality-gate.mjs and retry.\n` +
      `※ User override: --force-quality-gate (reason required in Panel Decisions section)`
    );
  }
  // `checked && stale` silently passed every unresolved lookup — the one branch with no warning at
  // all. Since `mark-pre-ship-confirmed` shares this resolver, a load spike took both defences down
  // together and a stale PROOF would have shipped. Unresolved is not fresh; refuse it.
  if (staleness.unresolved === 'timeout') {
    throw new Error(
      `Pre-Ship Quality Gate PROOF freshness could not be verified: ${path}\n` +
      (staleReason ? `${staleReason}\n` : '') +
      `git HEAD lookup kept timing out, so the recorded HEAD ` +
      `${staleness.recordedSha?.slice(0, 7) ?? '?'} could not be compared against the current tree.\n` +
      `This is machine load, not a defect in the change — wait for load to drop (uptime) and retry. ` +
      `No re-recording needed.\n` +
      `※ User override: --force-quality-gate (reason required in Panel Decisions section)`
    );
  }
}

/**
 * Re-asserts PROOF freshness after a base-branch merge has mutated the worktree tree.
 *
 * Why this exists (observed 2026-08-25): `assertQualityGateNotNoGo` enforced the HEAD-sha binding
 * *before* `git merge origin/<base>`, and nothing re-checked afterwards — so ship invalidated the
 * very PROOF it had just enforced and shipped anyway. 3 of the last 30 merges landed a tree no gate
 * had seen; #1184's head commit is the literal evidence
 * (`Merge remote-tracking branch 'origin/main' into fix/skill-audit-round-1`).
 *
 * This is GitHub's "Require branches to be up to date before merging" enforced locally: Actions are
 * disabled repo-wide and a private free plan cannot set branch protection, so the merge-initiating
 * point is the only place the rule can live (same reasoning as `.husky/pre-push`).
 *
 * No-op when the merge changed nothing (`Already up to date`), which is the common case, unless the
 * HEAD read timed out.
 *
 * @returns {string[]} what the re-verification observed, for `warnings[]` (empty when none ran)
 */
export function assertQualityGateFreshAfterBaseMerge(absWtPath, force, deps = {}) {
  if (force) return [];
  const { record } = readQualityGateRecord(absWtPath);
  if (record && record.verdict !== 'no_go') {
    const staleness = checkQualityGateStaleness(record, absWtPath, deps.headShaFn);
    const diffStatus = contributedDiffStatusAfterBaseMerge(
      absWtPath,
      deps.diffIdFn ?? resolveReviewDiffId,
    );
    // R-CM-028: scaffolded targets receive this bundle but may carry neither the CI mirror nor a
    // configured gate. Then there is nothing to measure, so they keep the strict block rather than
    // silently shipping an unverified merged tree.
    const gate = mergedTreeGate(absWtPath) ?? (deps.runCiMirror ? CI_MIRROR_CMD : null);
    // A read that timed out says nothing either way, and a second read would only report "stale": measure.
    if (gate && diffStatus === 'same' && (staleness.stale || staleness.unresolved === 'timeout')) {
      return reverifyMergedTree(absWtPath, record, gate, deps);
    }
  }
  assertQualityGateNotNoGo(absWtPath, force, BASE_MERGE_STALE_REASON, deps.headShaFn);
  return [];
}

/**
 * Command that certifies a tree. SSOT is `.husky/pre-push` — the same runner that gates the push a
 * few lines later, so a merged tree is judged by one standard rather than two.
 * `tests/unit/create-pr-reverify.test.mjs` fails if the two drift apart.
 */
const CI_MIRROR_SCRIPT = '.claude/scripts/ci-local-status.mjs';
export const CI_MIRROR_CMD = ['node', CI_MIRROR_SCRIPT, '--all', '--strikes'];

/**
 * The argv that certifies this worktree's tree: the CI mirror, or the config's `merged_tree_gate` (say
 * `"make q.check"`; split on spaces, no shell) in a project that never received the mirror. Null when there
 * is neither.
 */
function mergedTreeGate(absWtPath) {
  const configured = CFG.merged_tree_gate;
  if (existsSync(join(absWtPath, CI_MIRROR_SCRIPT))) return CI_MIRROR_CMD;
  return typeof configured === 'string' && configured.trim() ? configured.trim().split(/\s+/) : null;
}

/** Fixed name so repeated re-verifications replace the entry instead of stacking duplicates. */
const SELF_REVERIFY_GATE = 'ship self re-verification after base merge';

/**
 * Budget for one full gate run. Deliberately its own constant rather than borrowing
 * `PUSH_TIMEOUT_MS`: the two happen to be equal today, but they bound unrelated things (a network
 * push vs. the whole local suite), so a future change to either must not silently move the other.
 * Measured for `./.husky/pre-push` on this repo: 81s idle, 233s at 5.3x load, and over 1279s with three
 * vitest workers at load 110 (2026-12-22, DEBT-634).
 */
export const CI_MIRROR_TIMEOUT_MS = 2_400_000;

function tailLines(text, n = 40) {
  return String(text || '').trimEnd().split('\n').slice(-n).join('\n');
}

/**
 * Legacy labels (agent_go / skill_review_pass) are readable but never writable. Their claim rested on a
 * gate name, so mapping them to `verified` would launder it; the label is dropped and the marker's
 * `--quality` decides it against gates[] evidence.
 */
function dropLegacyQualityLabel(record) {
  if (!LEGACY_QUALITY_LABELS.has(record.quality_label)) return { rewritten: record, notice: [] };
  const { quality_label: legacy, ...rewritten } = record;
  return {
    rewritten,
    notice: [
      `PROOF carried legacy quality_label "${legacy}" (pre-PADR-016): not carried over the rewrite. ` +
        `Pass --quality verified (needs empirical + formal gates[]), self_review_pass or trivial_skip to the marker.`,
    ],
  };
}

/**
 * Earns the PROOF back on the tree the base merge just produced, instead of demanding that someone
 * had already certified a tree that did not exist yet.
 *
 * The old contract was unsatisfiable in one pass: ship merges the base, which moves HEAD, and then
 * required a PROOF bound to that new HEAD. The only way through was to pre-merge by hand and beat
 * every other session to the push — observed 2026-09-01, three ship attempts and four full suite
 * runs lost to a base that advanced every ~18 minutes while re-verification took ~7.
 *
 * This does not relax the rule; it satisfies it with a measurement. The gate is the *same* runner
 * `.husky/pre-push` uses on the push that follows, so nothing lands on weaker evidence than before,
 * and the record is stamped from an actual run rather than hand-written.
 *
 * Only reachable when the branch's review diff id is unchanged across the merge
 * (`contributedDiffStatusAfterBaseMerge === 'same'`): the contributed diff is identical apart from
 * blob ids and hunk headers (line numbers, counts, function names), so the base changed none of the
 * lines this branch's hunks show. A conflict resolution that touched this branch's hunks reports
 * `changed` and still throws.
 */
function reverifyMergedTree(absWtPath, record, cmd, deps = {}) {
  const command = cmd.join(' ');
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: absWtPath });
  // Both streams: the runner writes its human report — summary and notices — to stderr, so stdout
  // alone left the gate's `detail` empty.
  const runner =
    deps.runCiMirror ??
    ((wt) => {
      let out = '';
      // runGate leaves a tree-bound receipt, so a later marker run does not repeat this command under
      // its 120 s limit. A failure or timeout throws out of execCapture before any receipt is written.
      runGate({
        worktreePath: wt,
        branch,
        command,
        run: () => {
          const { stdout, stderr } = execCapture(cmd, { cwd: wt, timeout: CI_MIRROR_TIMEOUT_MS });
          out = `${stdout}\n${stderr}`;
          return { status: 0 };
        },
      });
      return out;
    });
  const writer = deps.recordFn ?? recordQualityGate;
  console.log(`[ship-worktree] HEAD moved or could not be read. Re-verifying the merged tree (${command})...`);
  let output;
  try {
    output = runner(absWtPath);
  } catch (e) {
    throw new Error(
      `Pre-Ship Quality Gate re-verification failed on the merged tree.\n` +
        `The branch's own diff is unchanged, so suspect newly landed origin/${BASE_BRANCH} commits ` +
        `first. Fix it in the worktree and retry.\n` +
        `${tailLines(`${e.stdout || ''}\n${e.stderr || e.message}`)}`,
    );
  }
  const gates = (Array.isArray(record.gates) ? record.gates : []).filter(
    (g) => g?.name !== SELF_REVERIFY_GATE,
  );
  gates.push({
    name: SELF_REVERIFY_GATE,
    status: 'pass',
    command,
    detail: tailLines(output, 6),
  });
  const { rewritten, notice: legacyNotice } = dropLegacyQualityLabel(record);
  const res = writer(absWtPath, branch, { ...rewritten, gates });
  if (!res.ok) {
    // The record is read with `rejectUnknownKeys: false` and written with `true`, so a *pre-existing*
    // stray key on a record this code did not author lands here — and a live worktree carries exactly
    // one (`reviewer`, documented at `worktree-quality-gate.mjs#RECORD_KEYS`). Blaming "re-recording"
    // would point the reader at the measurement that just passed instead of at the drifted record.
    // Not silently stripped: an unread key is still someone's data, and dropping it to unblock a ship
    // is the same silent-repair habit this gate exists to prevent.
    const unknownKey = (res.errors || []).some((e) => /unknown key/i.test(String(e)));
    throw new Error(
      `Merged tree PASSED re-verification (${command}), but the PROOF could not be ` +
        `written back: ${(res.errors || []).join('; ')}\n` +
        (unknownKey
          ? `This is pre-existing schema drift on the stored record, not a failure of the change ` +
            `being shipped. Re-record it without the stray key(s):\n` +
            `  node .claude/scripts/record-quality-gate.mjs ${branch} --json '<record>'`
          : `Fix the record and retry.`),
    );
  }
  console.log(`[ship-worktree] Merged tree verified. PROOF re-recorded at ${res.headSha?.slice(0, 7)}.`);
  // The re-recorded PROOF lets the push that follows skip the suite, so this run is the only one
  // whose observations exist.
  return [...legacyNotice, ...gateNotices(output, 'merged-tree re-verification')];
}

/**
 * Did the base merge change what this branch contributes?
 *
 * `same` / `changed` / `unknown` rather than a boolean: absence of an approved id is not evidence of
 * sameness, and the two consumers need opposite defaults for it — the approval check must not block
 * on `unknown` (markers predating the stamp exist), while re-verification must not proceed on it.
 */
function contributedDiffStatusAfterBaseMerge(absWtPath, diffIdFn) {
  const path = shipReviewMarkerPath(absWtPath);
  if (!existsSync(path)) return 'unknown';
  let approved;
  try {
    approved = JSON.parse(readFileSync(path, 'utf-8'))?.review_diff_id;
  } catch {
    return 'unknown';
  }
  if (!approved) return 'unknown';
  const current = diffIdFn(absWtPath, BASE_BRANCH);
  if (!current) return 'unknown';
  return current === approved ? 'same' : 'changed';
}

/**
 * Re-checks the *human* approval against the tree the base merge produced.
 *
 * The approval binds to the branch's contributed diff, which a base merge normally leaves alone —
 * that is the whole point of the binding. But it does not always: resolving a conflict, or the base
 * editing a line inside one of this branch's hunks (context lines included), changes that diff. In
 * those cases the human approved something the merge then rewrote.
 *
 * Nothing re-checked it. `mark-pre-ship-confirmed` verified the approval once, before ship ran, and
 * ship only re-checked the machine PROOF afterwards — so the one case the binding is *supposed* to
 * catch was the one case nobody looked at (found in adversarial review, 2026-08-27).
 *
 * Fail-open when either id is absent: markers written before this stamp existed, and worktrees where
 * no base ref resolves, must not become unshippable.
 *
 * @param {string} absWtPath
 * @param {boolean} force
 * @param {(wt: string, base: string) => string|null} [diffIdFn] Test-injectable.
 */
export function assertApprovalFreshAfterBaseMerge(absWtPath, force, diffIdFn = resolveReviewDiffId) {
  if (force) return;
  if (contributedDiffStatusAfterBaseMerge(absWtPath, diffIdFn) !== 'changed') return;
  const path = shipReviewMarkerPath(absWtPath);
  throw new Error(
    `Pre-Ship human approval is stale: ${path}\n` +
      `Merging origin/${BASE_BRANCH} changed the diff this branch contributes, so the change that ` +
      `lands is no longer the change the human approved.\n` +
      `Re-review the updated diff and record a fresh answer:\n` +
      `  node .claude/scripts/pre-ship-steps.mjs next --worktree ${absWtPath}\n` +
      `※ User override: --force-quality-gate (reason required in Panel Decisions section)`,
  );
}

/**
 * Merges origin/<base> into the worktree ship is about to push, or throws with `details.code`
 * naming the step that failed: `commit_required`, `base_merge_failed`, `merge_conflict_manual` or
 * `base_merge_check_failed`. A git error while reading the merge state, the conflict list or the
 * merge commit's sha propagates without a code.
 *
 * A merge git refuses without a conflict (a stale index.lock, a rejecting hook) leaves no unmerged
 * path, and `tryAutoResolveConflicts` reads an empty list as nothing to resolve. Taking that for a
 * resolved conflict is how ship went on to push a branch that had not merged the base (measured
 * 2026-10-08 against a local origin), so an empty list stops here.
 *
 * The abort is for ship's own merge. A merge the user has not concluded stops ship before it
 * merges, and git refuses to start a merge over an edit it would update or, generally, over a
 * staged edit (git-merge, PRE-MERGE CHECKS); that refusal leaves no merge in progress, so the abort
 * that follows it has nothing to undo. A merge commit the resolver made stays when the check after
 * it fails, for the reason `BASE_MERGE_STALE_REASON` gives. A merge that lands moves HEAD, so
 * `mergeBaseAndRecheck` re-checks the approval and the PROOF after this returns.
 */
export function mergeBaseIntoWorktree(absWtPath, warnings) {
  const base = `origin/${BASE_BRANCH}`;
  const failure = (message, details) => {
    const err = new Error(message);
    err.details = { ...details, ...(warnings.length > 0 ? { warnings: [...warnings] } : {}) };
    return err;
  };
  const abortMerge = () => {
    try {
      git(['merge', '--abort'], { cwd: absWtPath });
    } catch {
      /* nothing to abort when git refused before starting the merge */
    }
  };

  // A merge the user has not concluded can have a tree that matches HEAD, which passes
  // ship-worktree's clean-tree check, and the sync can meet one the user started while ship waited
  // on GitHub. git refuses to merge over it, and ship would then abort the user's merge, or settle
  // its conflicts and commit it. The test is the MERGE_HEAD file, as git merge checks, not a ref
  // that could carry the name.
  const mergeHead = git(['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'], {
    cwd: absWtPath,
  });
  if (existsSync(mergeHead)) {
    throw failure(
      `A merge in the worktree is not concluded, so ship stopped before merging ${base}.`,
      {
        code: 'commit_required',
        hint:
          'In the worktree, conclude the merge with git commit or cancel it with ' +
          'git merge --abort, then run ship-worktree again.',
      },
    );
  }

  if (isAncestor(base, 'HEAD', absWtPath, git)) return;

  let conflictingFiles;
  try {
    // Spelled out rather than `base`: a wiring test in worktree-quality-gate.test.mjs counts this
    // literal as a base-merge site and pairs each site with a PROOF freshness check (the one in
    // mergeBaseAndRecheck).
    git(['merge', '--no-edit', `origin/${BASE_BRANCH}`], { cwd: absWtPath });
    return;
  } catch (mergeErr) {
    conflictingFiles = git(['diff', '--name-only', '--diff-filter=U'], { cwd: absWtPath })
      .split('\n')
      .filter(Boolean);
    if (conflictingFiles.length === 0) {
      abortMerge();
      throw failure(
        `git did not merge ${base} and reported no conflicting file, so ship stopped before ` +
          `pushing.\n${mergeErr.message}`,
        {
          code: 'base_merge_failed',
          hint:
            'Run git status in the worktree, fix the cause git reports above, then run ' +
            'ship-worktree again.',
        },
      );
    }
  }

  console.log(`[ship-worktree] Merge conflict with ${base}. Attempting automatic resolution.`);
  if (!tryAutoResolveConflicts(absWtPath, conflictingFiles)) {
    abortMerge();
    throw failure(
      `Ship could not resolve conflicts with ${base} automatically ` +
        `(${conflictingFiles.join(', ')}), so it stopped before pushing.`,
      {
        code: 'merge_conflict_manual',
        conflicting_files: conflictingFiles,
        hint:
          `In the worktree run git merge ${base}, resolve each conflict per ` +
          '.claude/skills/create-pr/references/merge-conflict-resolution.md, commit, ' +
          're-record the PROOF, then run ship-worktree again.',
      },
    );
  }

  let validateCmd = null;
  if (existsSync(join(absWtPath, 'Makefile'))) validateCmd = 'make q.check';
  else if (existsSync(join(absWtPath, 'package.json'))) validateCmd = 'npm test';
  if (!validateCmd) {
    console.log(`[ship-worktree] Auto-resolution complete. Skipping validation.`);
    return;
  }
  console.log(
    `[ship-worktree] Auto-resolution complete. Running validation tool (${validateCmd})...`,
  );
  try {
    exec(validateCmd.split(' '), { cwd: absWtPath, timeout: CI_MIRROR_TIMEOUT_MS });
  } catch (gateErr) {
    const sha = git(['rev-parse', '--short', 'HEAD'], { cwd: absWtPath });
    throw failure(
      `${validateCmd} failed after ship auto-resolved its merge with ${base}. The merge commit ` +
        `${sha} stays in the branch and was not pushed.\n` +
        tailLines(`${gateErr.stdout || ''}\n${gateErr.stderr || gateErr.message}`),
      {
        code: 'base_merge_check_failed',
        hint:
          `Fix the failure on top of ${sha} in the worktree, commit, re-record the PROOF, then ` +
          'run ship-worktree again.',
      },
    );
  }
  console.log(`[ship-worktree] Validation passed!`);
}

/**
 * Fetches origin/<base> into the worktree or throws `base_fetch_failed`. Shared by ship-worktree's
 * first push and the sync `createAndMergePr` runs when GitHub reports the PR not mergeable, so a
 * failed fetch reads the same on both.
 */
function fetchBaseBranch(absWtPath) {
  try {
    git(['fetch', 'origin', BASE_BRANCH], { cwd: absWtPath, ...FETCH });
  } catch (fetchErr) {
    const err = new Error(
      `Could not fetch origin/${BASE_BRANCH}, so ship stopped before merging or pushing.\n` +
        fetchErr.message,
    );
    err.details = {
      code: 'base_fetch_failed',
      hint: 'Check the network and the origin remote, then run ship-worktree again.',
    };
    throw err;
  }
}

const KEY_FILE_NAME = new RegExp(
  [
    String.raw`\.(env|key|pem|p8|p12|pfx|jks|keystore)$`,
    String.raw`(^|/)\.env(\.[^/]+)?\.local$`,
    String.raw`(^|/)id_(rsa|dsa|ecdsa|ed25519)$`,
    String.raw`(^|/)credentials\.json$`,
    // Only the JSON file: a service account is also an ordinary Kubernetes or Terraform resource.
    String.raw`service[-_]?account[^/]*\.json$`,
  ].join('|'),
  'i',
);

/**
 * Stops a ship whose commits add or change a file named like a key or credential. It reads every
 * commit the push would send, not the final diff: a key that a later commit deleted still reaches
 * the remote. `-c` lists what a merge commit itself added; plain `log` prints nothing for merges.
 * There is no override flag, and a git failure throws rather than passing unread.
 */
function assertNoSecretFiles(absWtPath) {
  const pushed = splitNonEmptyLines(
    git(
      [...UNQUOTED, 'log', '-c', '--format=', '--name-only', '--no-renames', '--diff-filter=d', `origin/${BASE_BRANCH}..HEAD`],
      { cwd: absWtPath },
    ),
  );
  const secrets = [...new Set(pushed)].filter((file) => KEY_FILE_NAME.test(file)).sort();
  if (secrets.length === 0) return;
  const err = new Error(`Secret files detected: ${secrets.join(', ')}. Ship stopped before pushing.`);
  err.details = {
    code: 'secret_files',
    secrets,
    hint:
      'Deleting the file in a new commit is not enough, because the push sends the earlier commit too. ' +
      'Rebuild the change on a fresh branch without the file, and replace the key if it was ever pushed.',
  };
  throw err;
}

/**
 * Every tree ship pushes after merging the base goes through here: ship-worktree before its first
 * push, and the sync `createAndMergePr` runs when GitHub reports the PR not mergeable. A merge that
 * lands moves HEAD, which outdates the PROOF and can rewrite the diff the human approved, so both
 * are re-checked before the caller pushes. A failed step throws with the `details.code` that
 * `mergeBaseIntoWorktree` names, and a failed re-check throws with its own message.
 *
 * @param {string} absWtPath
 * @param {string[]} warnings Warnings so far, copied into the details of a merge failure.
 * @param {boolean} force `--force-quality-gate`: skips both re-checks, not the merge.
 */
function mergeBaseAndRecheck(absWtPath, warnings, force) {
  mergeBaseIntoWorktree(absWtPath, warnings);

  // The merge may have rewritten the branch's own diff, which invalidates the human approval.
  // Checked first: it is a string comparison, and failing it makes the minutes-long machine
  // re-verification below pointless work.
  assertApprovalFreshAfterBaseMerge(absWtPath, force);
  // The merge also added a commit, which invalidates the PROOF asserted before it. Re-earned by
  // measurement when the base is provably the only thing that moved.
  warnings.push(...assertQualityGateFreshAfterBaseMerge(absWtPath, force));
}

function cmdShipWorktree(args) {
  const wtPath = requireArg(args, 'worktree');
  // Validated before the first side effect. Read after the push, a missing title or body file failed
  // only once the base merge and the whole pre-push gate had already run.
  const title = requireArg(args, 'title');
  const body = resolveBodyArg(args);
  const absWtPath = resolveWorktreeAbsPath(wtPath);
  if (!existsSync(absWtPath)) {
    let candidates = [];
    try {
      candidates = parseWorktreePaths(git(['worktree', 'list', '--porcelain']));
    } catch {
      /* fallback */
    }
    const candidateBlock = candidates.length > 0
      ? `\nActive worktree candidates:\n  - ${candidates.join('\n  - ')}`
      : '';
    throw new Error(`Worktree does not exist: ${absWtPath}${candidateBlock}`);
  }
  assertLinkedWorktree(absWtPath);
  checkSshRemoteIfRequired();

  const planPath = resolveWorktreePlanPath(absWtPath);
  if (!existsSync(planPath)) {
    throw new Error(`PLAN.md file does not exist: ${planPath}. Draft at .tmp/worktree-<branch>/PLAN.md in the worktree root and retry.`);
  }
  const forcePlan = args['force-plan'] === true;
  if (!forcePlan) {
    const unchecked = parseUnchecked(readFileSync(planPath, 'utf-8'));
    if (unchecked.length > 0) {
      throw new Error(
        `There are ${unchecked.length} uncompleted tasks in PLAN.md.\n` +
        `※ Override: Use --force-plan flag or mark items with (cancelled)/(dropped)/(deferred)/~~strikethrough~~`
      );
    }
  }

  assertQualityGateNotNoGo(absWtPath, args['force-quality-gate'] === true);

  const status = git(['status', '--porcelain', '--untracked-files=all'], { cwd: absWtPath }).trim();
  if (status.length > 0) {
    const err = new Error(
      `Worktree has uncommitted changes.\nCommit all changes before retrying.\n[Status]\n${status}`
    );
    err.details = {
      code: 'commit_required',
      dirty_status: status.split('\n'),
      hint: 'Run git status --short in worktree, stage/commit authored files, and run ship-worktree again.',
    };
    throw err;
  }
  assertPreShipMarker(absWtPath, args['force-quality-gate'] === true);

  fetchBaseBranch(absWtPath);
  assertNoSecretFiles(absWtPath);

  const supersetWarnings = collectSupersetWarnings(absWtPath, BASE_BRANCH, {
    checkLocalBranches: CHECK_LOCAL_BRANCH_SUPERSET,
    ignoreDisjointPaths: IGNORE_DISJOINT_SUPERSET_PATHS,
    gitFn: git,
  });

  // Regression-test lock (R-CM-002 Rule 10): every recorded release and every locked test whose content
  // moved after its red commit reaches the Panel as a warning. Warn-only — the human is the judge; the
  // point is that a release or a bypassed lock can never be invisible at ship time. Fail-open on git error.
  try {
    supersetWarnings.push(
      ...shipTestLockFindings({ root: absWtPath, gitFn: (args) => safeGit(args, absWtPath, { timeout: 10_000 }) }),
    );
  } catch {
    /* fail-open (R-CM-006 Rule 2) */
  }

  mergeBaseAndRecheck(absWtPath, supersetWarnings, args['force-quality-gate'] === true);
  // The commit the approval and PROOF checks just passed, read before anything else runs. GitHub
  // merges only this head.
  const headSha = git(['rev-parse', 'HEAD'], { cwd: absWtPath });

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: absWtPath });
  if (!branch || branch === 'HEAD') throw new Error(`Failed to determine branch: ${wtPath}`);

  const barMoveWarning = detectBarMoveWarning({ absWtPath, baseBranch: BASE_BRANCH });
  if (barMoveWarning) supersetWarnings.push(barMoveWarning);

  const qualitySnapshot = collectShipQualitySnapshot({ absWtPath, branch, baseBranch: BASE_BRANCH });

  const noMerge = args['no-merge'] === true;
  const cleanup = args['no-cleanup'] !== true;
  const preserveRun = args['preserve-run'] === true;

  let result;
  try {
    supersetWarnings.push(
      ...gitPush(['-u', 'origin', branch], { cwd: absWtPath, timeout: PUSH_TIMEOUT_MS, retry: 3 }),
    );
    result = createAndMergePr({
      base: BASE_BRANCH, head: branch, headSha, title, body,
      deleteBranch: noMerge ? null : branch,
      noMerge,
      worktreeDir: absWtPath,
      forceQualityGate: args['force-quality-gate'] === true,
      priorWarnings: supersetWarnings,
    });
  } catch (err) {
    // A re-run does not raise these again: the stamp and the re-recorded PROOF skip the gates that
    // observed them, so a failed push or PR call is the last chance to report them.
    err.details = {
      ...(supersetWarnings.length > 0 ? { warnings: [...supersetWarnings] } : {}),
      ...err.details,
    };
    throw err;
  }

  if (result.merged === true) {
    const notify = notifyMergedPr({ merged: true, branch, title, body, planPath, prUrl: result.prUrl, prNumber: result.prNumber });
    if (notify.warning) supersetWarnings.push(notify.warning);
  }

  supersetWarnings.push(
    ...recordShipQualityAndDetectStreak({
      pr: result.prNumber ?? null,
      branch,
      snapshot: qualitySnapshot,
      result,
    }),
  );

  let cleanedUp = false;
  let cleanupResult = null;
  let runBundle = null;
  const preservationWarnings = [];
  if (cleanup && result.merged) {
    const candidates = detectRunOutputCandidates(absWtPath);
    if (preserveRun) runBundle = preserveWorktreeRunOutputs(absWtPath, branch);
    cleanupResult = cmdCleanupWorktree({ worktree: wtPath }, { mergedHead: result.mergedHead });
    cleanedUp = cleanupResult.worktree_cleaned === true;
    if (cleanedUp && !preserveRun && candidates.length > 0) {
      preservationWarnings.push(
        `cleanup removed ${candidates.map((candidate) => candidate.relPath).join(', ')}. To keep them next time, run ship-worktree with --preserve-run.`,
      );
    }
  }

  supersetWarnings.push(...syncApprovalTrustAfterShip({ result }));

  if (result.merged) {
    unlinkShipReviewMarker(absWtPath);
    // The branch's acceptance contract is spent once merged; fail-open like the marker unlink.
    try { removeBranchTaskContract(PROJECT_DIR, branch); } catch { /* fail-open */ }
  }

  const post_merge_main_status = result.merged ? detectPostMergeMainStatus() : null;
  if (result.merged) supersetWarnings.push(...detectTransplantTargetsMadeStale(result.changed_files));

  return composeShipResponse({
    result,
    supersetWarnings,
    preservationWarnings,
    runBundle,
    cleanupResult,
    cleanedUp,
    cleanup,
    wtPath,
    postMergeMainStatus: post_merge_main_status,
  });
}

/**
 * Reaps leftover empty worktree directory residue.
 */
export function reapWorktreeResidue(absWtPath, { projectDir = PROJECT_DIR, gitFn = git } = {}) {
  if (!existsSync(absWtPath)) return null;
  const abs = resolve(absWtPath);
  const info = { removed: false, path: abs };
  if (!abs.startsWith(join(projectDir, '.worktrees') + sep)) {
    return { ...info, reason: 'outside .worktrees/ path' };
  }
  try {
    const registered = gitFn(['worktree', 'list', '--porcelain'])
      .split('\n')
      .some((l) => l.startsWith('worktree ') && resolve(l.slice('worktree '.length).trim()) === abs);
    if (registered) return { ...info, reason: 'still recognized by git as worktree' };
    if (gitFn(['ls-files', '--', relative(projectDir, abs)]).trim()) {
      return { ...info, reason: 'tracked files remain' };
    }
  } catch (e) {
    return { ...info, reason: `failed to check status: ${e.message}` };
  }
  try {
    rmSync(abs, { recursive: true, force: true });
  } catch (e) {
    return { ...info, reason: `deletion failed: ${e.message}` };
  }
  return { removed: true, path: abs };
}

export function describeWorktreeResidue(residue) {
  if (!residue) return [];
  return residue.removed
    ? [`Cleaned up leftover worktree residue directory: ${residue.path}`]
    : [`Worktree directory remains (${residue.reason}): ${residue.path}`];
}

/** Whether an `origin` remote is configured. A remote that has not been fetched is still a remote. */
function hasOriginRemote() {
  try {
    git(['remote', 'get-url', 'origin'], { cwd: PROJECT_DIR });
    return true;
  } catch {
    return false;
  }
}

/**
 * The ref a worktree is measured against: `origin/<base>` when that ref exists, the local `<base>`
 * otherwise. A repository with no remote lands by merging into the local base, so there the local
 * base is the authority — the same answer worktree-new.mjs gives when it skips its fetch. Measuring
 * against an `origin/<base>` that cannot resolve refused every cleanup, and a merged worktree whose
 * only sanctioned removal always failed was left behind.
 */
export function baseRef(absWtPath, baseBranch = BASE_BRANCH, gitFn = git) {
  try {
    gitFn(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}`], { cwd: absWtPath });
    return `origin/${baseBranch}`;
  } catch {
    return baseBranch;
  }
}

/**
 * Whether HEAD's tree is byte-identical to the base (`baseRef`) — i.e. nothing here is absent from
 * base. Fails closed (unknown → false): an unreadable diff is not evidence of safety.
 */
function treeMatchesBase(absWtPath, base, gitFn) {
  try {
    gitFn(['diff', '--quiet', base, 'HEAD'], { cwd: absWtPath });
    return true; // exit 0 = no differences
  } catch {
    return false; // exit 1 = differences, or the ref/command failed
  }
}

/**
 * Pre-removal loss check for cleanup-worktree.
 *
 * destructive-git-guard routes "already-merged or abandoned" worktrees here, but nothing verified
 * that premise — `worktree remove --force` + `branch -D` ran unconditionally, so a mistyped path
 * pointing at another session's live worktree destroyed uncommitted files (unrecoverable) and
 * orphaned unpushed commits. Refuses when either is present:
 *   - dirty working tree (uncommitted / untracked files — no reflog, no recovery)
 *   - commits ahead of the base (`baseRef`: origin/<base>, or the local <base> when there is no
 *     remote) whose HEAD is neither on origin/<branch> nor, for a branch other than <base>, on the
 *     local <base> (squash-merged husks always look "ahead" by ancestry, so a pushed tip —
 *     recoverable from the remote — passes, and so does a tip landed by a local merge; with no
 *     remote there is no such tip, and only a tree identical to the base passes)
 *
 * `origin/<branch>` is a *cache*, not a fact: any `git fetch --prune` / `fetch.prune=true` deletes the
 * stale ref left by a squash-merge-and-delete, after which the ancestry probe reports a fully landed
 * branch as unpushed and refuses the very cleanup destructive-git-guard steers here (review 2026-08-26).
 * So a second, prune-proof signal is consulted: if the worktree tree is identical to origin/<base>,
 * every byte already exists in base and nothing can be lost — true exactly for a landed squash husk,
 * and never true for a branch carrying unique unpushed work.
 *
 * With `mergedHead` (ship-worktree, right after its merge) the question is exact: GitHub merged
 * that commit, so what the merge left out is what is uncommitted here plus any commit past it. No
 * heuristic applies, and a pruned `origin/<branch>` cannot change the answer.
 */
export function assessCleanupSafety(
  absWtPath,
  { gitFn = git, baseBranch = BASE_BRANCH, mergedHead = null } = {},
) {
  let dirty;
  try {
    // Raw: the trim `git` applies would also cut the leading status column of the first entry.
    dirty = String(
      gitFn(['status', '--porcelain', '--untracked-files=all'], { cwd: absWtPath, raw: true }),
    ).trimEnd();
  } catch (e) {
    return { safe: false, reason: `worktree state unreadable: ${e.message}`, details: {} };
  }
  if (mergedHead) return assessAfterMerge(absWtPath, mergedHead, dirty, gitFn);
  if (dirty) {
    return {
      safe: false,
      reason: 'uncommitted changes present (unrecoverable once removed)',
      details: { dirty_files: dirty.split('\n').slice(0, 10) },
    };
  }
  const base = baseRef(absWtPath, baseBranch, gitFn);
  let ahead = 0;
  try {
    ahead = parseInt(gitFn(['rev-list', '--count', `${base}..HEAD`], { cwd: absWtPath }).trim(), 10) || 0;
  } catch (e) {
    return { safe: false, reason: `unmerged-commit check failed: ${e.message}`, details: {} };
  }
  return ahead > 0 ? assessAheadCommits(absWtPath, { gitFn, base, baseBranch, hasRemote: base !== baseBranch, ahead }) : { safe: true };
}

/**
 * The `mergedHead` half of `assessCleanupSafety`. It lists the files and the commits alike, with
 * their counts since each list stops at 10: `--force` discards all of both.
 */
function assessAfterMerge(absWtPath, mergedHead, dirty, gitFn) {
  let later;
  try {
    later = gitFn(['log', '--oneline', `${mergedHead}..HEAD`], { cwd: absWtPath }).trim();
  } catch (e) {
    return { safe: false, reason: `commits past the merged head unreadable: ${e.message}`, details: {} };
  }
  if (!dirty && !later) return { safe: true };
  const files = dirty ? dirty.split('\n') : [];
  const commits = later ? later.split('\n') : [];
  return {
    safe: false,
    reason:
      `${files.length} uncommitted file(s) and ${commits.length} commit(s) ` +
      `the merged PR (head ${mergedHead.slice(0, 7)}) does not contain`,
    details: {
      ...(dirty && { dirty_files: files.slice(0, 10) }),
      ...(later && { unmerged_commits: commits.slice(0, 10) }),
    },
  };
}

/**
 * The ahead > 0 half of `assessCleanupSafety`: safe only when the tip is on origin/<branch> (with a
 * remote), on the local base branch, or the tree is identical to the base (a landed squash husk,
 * prune-proof). The local base counts because a repository that lands with a local merge and
 * pushes later has an origin/<base> that trails it: measured against origin alone, every landed
 * worktree read as unpushed work and only `--force` removed it.
 */
function assessAheadCommits(absWtPath, { gitFn, base, baseBranch, hasRemote, ahead }) {
  let branch = null;
  let pushed = false;
  try {
    branch = gitFn(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: absWtPath }).trim();
    pushed = hasRemote && isAncestor('HEAD', `origin/${branch}`, absWtPath, gitFn);
  } catch { pushed = false; }
  // Not for a worktree on <base> itself: its HEAD is <base>, trivially an ancestor, and removing it
  // runs `branch -D <base>` with its unpushed commits.
  const landedLocally = hasRemote && branch !== null && branch !== baseBranch
    && isAncestor('HEAD', `refs/heads/${baseBranch}`, absWtPath, gitFn);
  if (!pushed) pushed = landedLocally;
  if (!pushed) pushed = treeMatchesBase(absWtPath, base, gitFn); // prune-proof squash-husk signal
  if (pushed) return { safe: true };
  let commits = [];
  try {
    commits = gitFn(['log', '--oneline', `${base}..HEAD`], { cwd: absWtPath })
      .trim().split('\n').filter(Boolean).slice(0, 10);
  } catch { /* listing is best-effort */ }
  return {
    safe: false,
    // Names both probes: a bare "not on origin" reads as certain data loss, but this state is
    // also reached by a merged branch whose base has since moved on (review 2026-08-26).
    reason:
      `${ahead} commit(s) not provably on origin ` +
      (hasRemote
        ? `(not on origin/${branch ?? '<branch>'}, ` +
          `${branch === baseBranch ? `the worktree is on ${baseBranch} itself` : `not merged into local ${baseBranch}`}, ` +
          `and tree differs from ${base})`
        : `(not merged into ${base}, and no remote to hold them)`),
    details: { unpushed_commits: commits },
  };
}

/** Drops `execution.worktree` from CONTEXT.json when it still points at the worktree being removed. */
function clearWorktreeFromContext(wtPath, warnings) {
  const ctxPath = join(PROJECT_DIR, 'CONTEXT.json');
  if (!existsSync(ctxPath)) return;
  try {
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8'));
    if (ctx.execution?.worktree?.worktree_path !== wtPath) return;
    delete ctx.execution.worktree;
    writeFileSync(ctxPath, JSON.stringify(ctx, null, 2) + '\n');
  } catch (e) {
    warnings.push(`Failed to update CONTEXT.json: ${e.message}`);
  }
}

/**
 * Post-removal main sync: fetch → ff-only that keeps unrelated local edits (fastForwardBase).
 * Returns the failing response (fail-loud, R-CM-010) or null once synced.
 */
function syncMainAfterCleanup(worktreeCleaned, warnings) {
  // Ship shows the `warnings` of a cleanup but not its `error`, so the reason goes into both.
  const fail = (error, hint, syncStatus) => ({
    ok: false, error, hint, sync_status: syncStatus, worktree_cleaned: worktreeCleaned, warnings: [...warnings, error],
  });
  // No remote: the local base is already the authority, so there is nothing to sync from. Failing
  // here reported a finished cleanup as `fetch_failed`.
  if (!hasOriginRemote()) {
    return worktreeCleaned
      ? { ok: true, sync_status: 'no_remote', worktree_cleaned: true, warnings }
      : fail('worktree could not be removed', 'See warnings for what remains.', 'no_remote');
  }
  try {
    git(['fetch', 'origin', BASE_BRANCH], { cwd: PROJECT_DIR, ...FETCH });
  } catch (e) {
    return fail(`${BASE_BRANCH} fetch failed: ${e.message}`, 'Check remote status and sync manually.', 'fetch_failed');
  }
  const blocked = fastForwardBase({ cwd: PROJECT_DIR });
  return blocked && fail(blocked.error, blocked.hint, blocked.status);
}

/**
 * Uncommitted paths: tracked edits against HEAD (staged or not) and untracked files. `--no-renames`
 * so a rename lists both of its paths; with rename detection only the new one is printed and an
 * overlap on the old path reads as a failed fast-forward.
 */
// Paths as they sit on disk: with core.quotepath (git's default) a non-ASCII name prints quoted
// and escaped, so it would never match a dirty path or exist on disk.
const UNQUOTED = ['-c', 'core.quotepath=false'];

function dirtyPaths(opts) {
  return [
    ...splitNonEmptyLines(git([...UNQUOTED, 'diff', '--name-only', '--no-renames', 'HEAD'], opts)),
    ...splitNonEmptyLines(git([...UNQUOTED, 'ls-files', '--others', '--exclude-standard'], opts)),
  ];
}

/** Without it `git checkout` and `git merge` replace an ignored file with a tracked one of that name, and say nothing. */
const KEEP_IGNORED = '--no-overwrite-ignore';

/** The commands that put a clean main checkout on an up-to-date base branch, from the state it is in now. */
function syncCommands(read) {
  const sync = `git merge --ff-only ${KEEP_IGNORED} origin/${BASE_BRANCH}`;
  if (read('symbolic-ref', '--quiet', '--short', 'HEAD') === BASE_BRANCH) return sync;
  const checkout = `git checkout ${KEEP_IGNORED}`;
  // Git refuses to check out a branch that another worktree has checked out, even when that worktree's folder is gone.
  const holder = parseWorktreeList(read('worktree', 'list', '--porcelain')).find((entry) => entry.branch === BASE_BRANCH);
  if (!holder) return `${checkout} ${BASE_BRANCH} && ${sync}`;
  if (!existsSync(holder.path)) return `${checkout} --ignore-other-worktrees ${BASE_BRANCH} && ${sync}`;
  return `git -C ${shellQuote(holder.path)} switch --detach && ${checkout} ${BASE_BRANCH} && ${sync}`;
}

/**
 * Fast-forwards the base branch in the main checkout without touching uncommitted work.
 * Unrelated edits ride along (git keeps them through a fast-forward); refusing on any dirt left
 * main behind after every merge while the user had unrelated files open (2026-10-28). It still
 * refuses, before touching anything, when an incoming commit changes a dirty path, when the
 * checkout is dirty on another branch (switching would carry the edits over), or when it is on a
 * detached HEAD with commits of its own (switching would leave them on no branch).
 * @returns {null | {status: 'local_changes'|'ff_failed', error: string, hint: string}} null once the checkout
 *   is on the base branch with every commit of origin/<base>
 */
export function fastForwardBase(opts = {}) {
  // Reads for the advice. A read that fails too must not hide why the sync stopped, so it reads as "unknown".
  const read = (...args) => { try { return git(args, { ...opts, retry: 3 }); } catch { return ''; } };
  const localChanges = (error, first) => ({ status: 'local_changes', error: `Cannot sync: ${error}.`,
    hint: `${first}, then in the main checkout run ${syncCommands(read)}.` });
  const dirty = dirtyPaths(opts);
  const current = read('symbolic-ref', '--quiet', '--short', 'HEAD');
  if (current && current !== BASE_BRANCH && dirty.length) {
    return localChanges(`the main checkout is on ${current} with uncommitted changes, and switching to ${BASE_BRANCH} would carry them over`,
      `Commit them on ${current}`);
  }
  if (!current && (dirty.length || !read('for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/heads', 'refs/remotes'))) {
    // The hooks let an agent create a branch only this way.
    return localChanges('the main checkout is on a detached HEAD with work that is on no branch',
      'Put it on a branch (make wt.new BR=<branch>, merge the commit there and move what is uncommitted)');
  }
  const range = ['HEAD', `origin/${BASE_BRANCH}`];
  const incoming = new Set(splitNonEmptyLines(git([...UNQUOTED, 'diff', '--name-only', '--no-renames', ...range], opts)));
  // A file the incoming commits add may already sit here ignored (git status does not list it, and
  // git overwrites it without asking), either at the added path or where the commit needs a folder
  // (a symlink there counts too: git would replace the link with a folder).
  const root = opts.cwd || PROJECT_DIR;
  const added = splitNonEmptyLines(git([...UNQUOTED, 'diff', '--name-only', '--no-renames', '--diff-filter=A', ...range], opts));
  const occupied = added.flatMap((path) => {
    if (existsSync(join(root, path))) return [path];
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      try { if (!lstatSync(join(root, parent)).isDirectory()) return [parent]; } catch { return []; }
    }
    return [];
  });
  if (dirty.length || occupied.length) {
    const overlap = [...new Set([...dirty.filter((path) => incoming.has(path)), ...occupied])];
    if (overlap.length) {
      // Not "commit them": on the base branch that would make it diverge.
      return localChanges(`incoming commits change local files that are not committed (${overlap.join(', ')})`, 'Set those files aside');
    }
  }
  try {
    if (current !== BASE_BRANCH) git(['checkout', KEEP_IGNORED, BASE_BRANCH], opts);
    git(['merge', '--ff-only', KEEP_IGNORED, `origin/${BASE_BRANCH}`], opts);
    return null;
  } catch (e) {
    // The command git was stopped in says little about what it left behind, so the answer comes from the state.
    const [ahead, behind] = read('rev-list', '--left-right', '--count', `${BASE_BRANCH}...origin/${BASE_BRANCH}`).split('\t');
    if (behind === '0' && read('symbolic-ref', '--quiet', '--short', 'HEAD') === BASE_BRANCH) return null;
    const hint = Number(ahead) > 0 && Number(behind) > 0
      ? `Local ${BASE_BRANCH} has commits that origin/${BASE_BRANCH} does not. Check git log and rebase manually.`
      : `Clear what stopped git, then in the main checkout run ${syncCommands(read)}.`;
    return { status: 'ff_failed', error: `${BASE_BRANCH} ff-only failed: ${e.message}`, hint };
  }
}

/**
 * Path compared resolved through symlinks (git prints /private/var where a caller may say /var) and,
 * via `.native`, in the filesystem's own case, so a case-differing path to a real worktree matches
 * on a case-insensitive filesystem. A path that no longer exists keeps its missing tail and resolves
 * the existing prefix (`canonicalizePath`), so a pruned `/var/…` entry still matches `/private/var/…`.
 */
function canonicalPath(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return canonicalizePath(resolve(p));
  }
}

/** Branch a `<PROJECT_DIR>/.worktrees/<branch>` path names, or null for any other layout. */
export function branchFromWorktreePath(absWtPath, projectDir = PROJECT_DIR) {
  const marker = `${sep}.worktrees${sep}`;
  const idx = absWtPath.indexOf(marker);
  if (idx < 0 || canonicalPath(absWtPath.slice(0, idx)) !== canonicalPath(projectDir)) return null;
  const branch = absWtPath.slice(idx + marker.length).replace(/[\\/]+$/, '').split(sep).join('/');
  return branch || null;
}

function refExists(ref, gitFn) {
  try {
    gitFn(['rev-parse', '--verify', '--quiet', ref], { cwd: PROJECT_DIR });
    return true;
  } catch {
    return false;
  }
}

function contextNamesWorktree(absWtPath) {
  try {
    const ctx = JSON.parse(readFileSync(join(PROJECT_DIR, 'CONTEXT.json'), 'utf-8'));
    const recorded = ctx?.execution?.worktree?.worktree_path;
    return typeof recorded === 'string' && canonicalPath(resolveWorktreeAbsPath(recorded)) === canonicalPath(absWtPath);
  } catch {
    return false;
  }
}

/**
 * Evidence that a path which no longer exists was a real worktree of this repository, or null.
 *
 * Checked in order: git worktree metadata still listing it (prunable or not); the branch its
 * `.worktrees/<branch>` layout names, locally or as `origin/<branch>` (cleanup deletes the local
 * branch before syncing, so a retry after `fetch_failed` still finds the pushed one); a ship-ledger
 * row for that branch (ship-worktree writes it before cleanup); CONTEXT.json's recorded worktree.
 */
export function worktreeTrace(absWtPath, { gitFn = git, readLedgerFn = readLedger } = {}) {
  try {
    const listed = parseWorktreePaths(gitFn(['worktree', 'list', '--porcelain'], { cwd: PROJECT_DIR }));
    if (listed.some((p) => canonicalPath(p) === canonicalPath(absWtPath))) return 'worktree_metadata';
  } catch { /* unreadable list is not evidence either way */ }
  const branch = branchFromWorktreePath(absWtPath);
  if (branch && refExists(`refs/heads/${branch}`, gitFn)) return 'local_branch';
  if (branch && refExists(`refs/remotes/origin/${branch}`, gitFn)) return 'remote_branch';
  try {
    if (branch && readLedgerFn().some((row) => row?.branch === branch)) return 'ship_ledger';
  } catch { /* unreadable ledger is not evidence */ }
  return contextNamesWorktree(absWtPath) ? 'context' : null;
}

/**
 * Refusal for a path cleanup-worktree must not act on, or null to proceed.
 *
 * An existing directory that is not a linked worktree (a mis-resolved path, a plain directory, the
 * main checkout — first entry of the list, and with no remote it would otherwise pass the safety
 * check: clean, 0 ahead of itself) is refused.
 *
 * A path that no longer exists proceeds when something in this repository still refers to it
 * (`worktreeTrace`) — the #1295 contract: ship-worktree's post-prune call, and a CLI retry after a
 * `fetch_failed` sync, have nothing left to remove but must still sync main. With no trace at all it
 * is almost always a typo, and proceeding would report a cleanup that removed nothing.
 */
export function refuseUnlinkedWorktree(absWtPath, gitFn = git, { readLedgerFn = readLedger } = {}) {
  if (!existsSync(absWtPath)) {
    if (worktreeTrace(absWtPath, { gitFn, readLedgerFn })) return null;
    return {
      ok: false,
      error: `worktree path does not exist and nothing in this repository refers to it: ${absWtPath}`,
      hint: 'Check the path for a typo — `git worktree list` prints the linked worktrees.',
    };
  }
  let linked;
  try {
    linked = parseWorktreePaths(gitFn(['worktree', 'list', '--porcelain'], { cwd: PROJECT_DIR })).slice(1);
  } catch (e) {
    return { ok: false, error: `worktree list unreadable: ${e.message}` };
  }
  const target = canonicalPath(absWtPath);
  if (linked.some((p) => canonicalPath(p) === target)) return null;
  return {
    ok: false,
    error: `not a linked worktree of this repository: ${absWtPath}`,
    hint: 'Pass the path `git worktree list` prints for it.',
  };
}

/**
 * Ship refuses what `refuseUnlinkedWorktree` refuses, before reading anything in the worktree. Traced
 * 2026-10-08: fetch and push go through the worktree's own origin, but PROJECT_DIR picks the GitHub repo
 * the PR opens on (`resolveRepo`), where `getOrCreatePr` reuses an open PR with the same head name.
 *
 * The owner is the lexical `.worktrees/` parent, as the pre-ship guard and the deck scripts read it. It
 * may not link the path either; shipped from there, the refusal ends at the generic hint. An unreadable
 * worktree list refuses as well, its error naming the cause; it carries a hint only when the owner differs.
 * Paths go through `shellQuote`: inside double quotes a shell would still expand `$` and backticks.
 */
function assertLinkedWorktree(absWtPath) {
  const refusal = refuseUnlinkedWorktree(absWtPath);
  if (!refusal) return;
  const owner = resolveMainRepoRoot(absWtPath);
  const err = new Error(refusal.error);
  err.details = {
    code: 'not_linked_worktree',
    hint:
      owner && canonicalPath(owner) !== canonicalPath(PROJECT_DIR)
        ? `${absWtPath} sits under ${owner}/.worktrees/ — ship it from that repository: put ` +
          `CLAUDE_PROJECT_DIR=${shellQuote(owner)} in front of the same command and pass ` +
          `--worktree ${shellQuote(absWtPath)}`
        : refusal.hint,
  };
  throw err;
}

function cmdCleanupWorktree(args, { mergedHead = null } = {}) {
  const wtPath = requireArg(args, 'worktree');
  const absWtPath = resolveWorktreeAbsPath(wtPath);
  const warnings = [];

  const notLinked = refuseUnlinkedWorktree(absWtPath);
  if (notLinked) return notLinked;

  // mergedHead: the head GitHub merged, passed by ship-worktree. Measured against it the loss check
  // is exact, needs no `origin/<branch>` (a fetch prunes it once the merge deletes the branch), and
  // one refusal lists the files and the commits together. Ship reads `ok`, `worktree_cleaned`,
  // `sync_status`, `hint` and `warnings` of a cleanup but not `error` or `details`, so the refusal
  // carries its reason and lists in `warnings` too.
  if (args.force !== true && existsSync(absWtPath)) {
    const safety = assessCleanupSafety(absWtPath, { mergedHead });
    if (!safety.safe) {
      const listed = Object.entries(safety.details).map(([kind, items]) => `${kind}: ${items.join('; ')}`);
      return {
        ok: false,
        error: `cleanup refused: ${safety.reason}`,
        hint:
          'Commit and ship what should be kept (/create-pr ship-worktree), or discard everything the ' +
          `worktree holds: node .claude/scripts/create-pr/ops.mjs cleanup-worktree --worktree ${shellQuote(wtPath)} --force`,
        warnings: [`cleanup kept ${absWtPath}: ${[safety.reason, ...listed].join(' — ')}`],
        ...safety.details,
      };
    }
  }

  unlinkShipReviewMarker(absWtPath);
  gcStaleShipReviewMarkers();

  let branch = null;
  if (existsSync(absWtPath)) {
    try { branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: absWtPath }); } catch {}
    // Not the 30s default: a worktree carrying a large `target/` or `node_modules/` is tens of
    // thousands of files, and a removal killed half-way leaves a directory git still lists.
    try { git(['worktree', 'remove', absWtPath, '--force'], { timeout: 600_000 }); } catch {}
    try { git(['worktree', 'prune']); } catch {}
    warnings.push(...describeWorktreeResidue(reapWorktreeResidue(absWtPath)));
  }
  const worktreeCleaned = !existsSync(absWtPath);
  if (branch) deleteBranchAndStashes(branch);

  clearWorktreeFromContext(wtPath, warnings);

  // Non-null is a finished response: a failure, or `no_remote`, which has no ref to drop.
  const syncResult = syncMainAfterCleanup(worktreeCleaned, warnings);
  if (syncResult) return syncResult;
  if (worktreeCleaned) dropGoneTrackingRef(branch, absWtPath);
  return { ok: true, sync_status: 'synced', worktree_cleaned: worktreeCleaned, warnings };
}

/**
 * Drops `origin/<branch>` of the branch this cleanup removed, once the remote no longer has it.
 * Ship deletes the merged branch on the remote, but `fetch origin <base>` never prunes, so every
 * ship left its tracking ref behind. Only this branch's ref, and only after the sync succeeded:
 * another worktree's stale ref is evidence `assessAheadCommits` and `worktreeTrace` still read,
 * so a repo-wide `git remote prune origin` would turn their landed cleanup into a refusal.
 * The ref was also the trace a repeated plain cleanup of the same path landed on; once it is
 * gone that repeat refuses with "nothing refers to it", which is the truth by then.
 */
function dropGoneTrackingRef(headBranch, absWtPath) {
  // The path names the branch when HEAD cannot: a retry after `fetch_failed` finds the worktree
  // already gone, and a detached HEAD reads as `HEAD`.
  const branch = headBranch && headBranch !== 'HEAD' ? headBranch : branchFromWorktreePath(absWtPath);
  // `origin/HEAD` is a symref: deleting it through the ref would delete `origin/<base>`.
  if (!branch || branch === 'HEAD' || branch === BASE_BRANCH) return;
  let listed;
  // `git` errors carry no exit status, so "absent on the remote" is read from empty output; an
  // unreachable remote throws and keeps the ref.
  try { listed = git(['ls-remote', 'origin', `refs/heads/${branch}`], { cwd: PROJECT_DIR, timeout: 30_000 }); } catch { return; }
  if (listed) return;
  try { git(['update-ref', '--no-deref', '-d', `refs/remotes/origin/${branch}`], { cwd: PROJECT_DIR }); } catch {}
}

// ═ Dispatch ═
const COMMANDS = {
  'verify-plan': cmdVerifyPlan,
  'ship-worktree': cmdShipWorktree,
  'cleanup-worktree': cmdCleanupWorktree,
};

// Doubles as the accepted-flag allowlist (`assertKnownFlags`), so a flag cannot be accepted without
// also appearing in `--help`. Entry format: `<flag>` optionally followed by ` (annotation)`.
const USAGE = {
  'verify-plan': { required: ['worktree'], optional: ['force (flag)'] },
  'ship-worktree': {
    required: ['worktree', 'title'],
    optional: [
      'body',
      'body-file (path — mutually exclusive with body)',
      'no-merge (flag)',
      'no-cleanup (flag)',
      'preserve-run (flag)',
      'force-plan (flag)',
      'force-quality-gate (flag — justification required in Panel Decisions)',
    ],
  },
  'cleanup-worktree': {
    required: ['worktree'],
    optional: ['force (flag — discard uncommitted changes / unpushed commits listed by the refusal)'],
  },
};

/**
 * Rejects flags the target command does not read.
 *
 * `parseArgs` accepts any `--key` and each command then picks out the keys it knows, so a flag the
 * command does not read is dropped without a word — indistinguishable from one that was never
 * passed. That is how `--body-file` produced PRs with empty bodies from #1067 (2026-07-27) onward,
 * and why nothing reported it: `registerFollowupDebtFromPr` parsed the merged PR body, so an
 * empty body yielded `count: 0` with no error. Runs before any push/merge side effect, so a rejected
 * invocation leaves no half-shipped state.
 */
export function assertKnownFlags(command, args, usageTable = USAGE) {
  const usage = usageTable[command] || { required: [], optional: [] };
  const entries = [...usage.required, ...usage.optional];
  const known = new Set(entries.map((entry) => entry.split(' ')[0]).concat('help'));
  const unknown = Object.keys(args).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    const err = new Error(
      `Unknown flag(s) for ${command}: ${unknown.map((k) => `--${k}`).join(', ')}`,
    );
    err.details = { code: 'unknown_flag', unknown, accepted: [...known].sort() };
    throw err;
  }

  // `(flag)` keys are valueless: parseArgs consumes a following non-`--` token as the value, so
  // `--no-merge true` yields the *string* 'true' and every `=== true` consumer reads it as false —
  // the flag silently inverts (merge runs despite --no-merge, --preserve-run deletes the run bundle).
  // Fail loud instead, symmetrically with requireArg's missing-value check.
  const flagKeys = new Set(
    entries.filter((entry) => /\(flag/.test(entry)).map((entry) => entry.split(' ')[0]),
  );
  const misused = Object.keys(args).filter((key) => flagKeys.has(key) && args[key] !== true);
  if (misused.length > 0) {
    const err = new Error(
      `Flag(s) take no value: ${misused.map((k) => `--${k} (got: ${JSON.stringify(args[k])})`).join(', ')}. Pass the bare flag.`,
    );
    err.details = { code: 'flag_with_value', misused };
    throw err;
  }
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (!command || command === '--help') {
    process.stdout.write(JSON.stringify({
      ok: true, mode: null, command: '--help',
      commands: Object.keys(COMMANDS),
      modes: { worktree: [...WORKTREE_CMDS] },
      config: {
        github_account: GH_ACCOUNT, base_branch: BASE_BRANCH,
        enforce_ssh_remote: ENFORCE_SSH,
      },
    }) + '\n');
    process.exit(0);
  }

  const mode = inferMode(command);
  if (!COMMANDS[command]) {
    process.stdout.write(JSON.stringify({
      ok: false, mode, command,
      error: `Unknown: ${command}`, available: Object.keys(COMMANDS),
    }) + '\n');
    process.exit(1);
  }

  if (args.help !== undefined) {
    process.stdout.write(JSON.stringify({
      ok: true, mode, command, help: true,
      usage: USAGE[command] || { required: [], optional: [] },
      note: 'Arguments format: --<key> <value>. (flag) indicates a valueless boolean switch.',
    }) + '\n');
    process.exit(0);
  }

  try {
    assertKnownFlags(command, args);
    const result = COMMANDS[command](args);
    process.stdout.write(JSON.stringify({ mode, command, ...result }) + '\n');
    process.exit(result.ok === false ? 1 : 0);
  } catch (e) {
    process.stdout.write(JSON.stringify({
      ok: false, mode, command,
      error: e.message, ...(e.details || {}),
    }) + '\n');
    process.exit(1);
  }
}

if (isDirectInvocation(import.meta.url)) {
  // Every git this CLI runs names its repository by `-C` / cwd; an inherited pointer overrides both.
  for (const pointer of INHERITED_REPOSITORY_POINTERS) delete process.env[pointer];
  main();
}
