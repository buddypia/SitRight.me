#!/usr/bin/env node
/**
 * worktree-new.mjs — Worktree freshness enforcement standard entry point (Layer 1).
 *
 * Purpose: Ensures new worktrees are branched from the newest `<base>`: `origin/<base>`, or local
 *   `<base>` when it already contains origin (landed locally, not yet pushed).
 * Prevents raw `git worktree add ... -b ...` from branching off a stale local main.
 * Claude Code / Codex / Antigravity all share this identical entry point (CLI agnostic).
 *
 * Flow:
 *   1) `git fetch origin <base>` (network failure → fail-loud + hint)
 *   2) In main worktree and base can FF to origin/<base> → attempt `git merge --ff-only`
 *      (SKIP if identical or ahead). non-FF → STOP + guide manual reconcile.
 *   3) `git worktree add <path> -b <branch> <base or origin/base, whichever contains the other>`
 *      (idempotent SKIP if same
 *      path/branch registered; STOP on conflicting branch/path)
 *   4) Chain `node .claude/scripts/worktree-init.mjs --worktree <path>` (symlink + PLAN.md)
 *   5) Toolchain sync (lib/toolchain.mjs): `npm ci` inside the worktree when the tree it resolves
 *      drifts from its lockfile. Non-fatal — a failure is a warning; gates re-run the sync.
 *   6) JSON report: { ok, branch, base, base_sha, worktree_path, plan_path,
 *                   actions: [...], warnings: [...] }
 *
 * `--remote` brings in a branch that is already on origin instead of branching from the base: a cloud
 *   session (Claude web, Cursor, Codex) pushes `claude/*`, `cursor/*` or `codex/*` and opens its PR from
 *   it, with no local worktree. Step 3 then fetches that branch and checks out the same name, tracking
 *   it, so the usual steps (review, marker, `ops.mjs ship-worktree`) push to that branch and merge that
 *   PR, and leave their ledger row. Before this, the only ways were a replacement branch and PR, or a
 *   raw `gh pr merge` that skipped the ledger (2026-12).
 *
 * Usage:
 *   node .claude/scripts/worktree-new.mjs --branch feature/<task>
 *   node .claude/scripts/worktree-new.mjs --branch claude/<name> --remote
 *   node .claude/scripts/worktree-new.mjs --branch fix/<bug> --base main
 *   node .claude/scripts/worktree-new.mjs --branch feature/<task> --dry-run
 *
 * Exit codes:
 *   0 — Success (created or idempotent SKIP)
 *   1 — Git failure (fetch / non-FF / conflict)
 *   2 — User/argument error
 *
 * Standard entry point for R-CM-008 Rules 4-6 + worktree freshness requirements.
 * Replaces direct `git worktree add` invocations.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_BRANCH_PREFIXES } from '../../.cli/lib/worktree-plan-path.mjs';
import { readConfiguredShipBaseBranch, resolveShipBaseBranchStrict } from '../../.cli/lib/ship-base-branch.mjs';
import { INHERITED_REPOSITORY_POINTERS, withoutInheritedRepository, isDirectInvocation } from '../../.cli/lib/utils.mjs';
import { syncToolchain } from './lib/toolchain.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');

/** Names a new branch may start with. `--remote` accepts every name the path resolvers know. */
const NEW_BRANCH_PREFIXES = ['feature', 'fix', 'hotfix', 'chore', 'refactor', 'docs', 'test'];

/* ============================================================
 * CLI parsing
 * ============================================================ */

const VALUE_FLAGS = { '--branch': 'branch', '-b': 'branch', '--base': 'base', '--path': 'path', '-p': 'path' };
const SWITCHES = {
  '--remote': { remote: true },
  '--dry-run': { dryRun: true },
  '--no-json': { json: false },
  '--help': { help: true },
  '-h': { help: true },
};

function parseArgs(argv) {
  // base=null → CLI entry point auto-detects via detectDefaultBase() (create-pr base_branch, then origin/HEAD).
  // Explicit --base is used as-is. Direct runWorktreeNew invocation defaults to 'main'.
  const args = { branch: null, base: null, dryRun: false, path: null, json: true, remote: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (Object.hasOwn(VALUE_FLAGS, a)) args[VALUE_FLAGS[a]] = argv[++i] || null;
    else if (Object.hasOwn(SWITCHES, a)) Object.assign(args, SWITCHES[a]);
    else if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
  }
  return args;
}

const HELP = `worktree-new.mjs — Worktree freshness enforcement standard entry point

Usage:
  node .claude/scripts/worktree-new.mjs --branch <name> [--remote] [--base main] [--path <dir>] [--dry-run]

Options:
  --branch, -b <name>   Branch name (required). Recommended format: feature/<task> / fix/<bug>.
  --remote              Bring in a branch that is already on origin, such as the claude/<name> branch of a
                        PR a cloud session opened. Shipping the worktree merges that same PR.
  --base <name>         Base branch (default: create-pr base_branch; if unset, origin/HEAD → main → master).
                        Used for fetch + worktree base. Uses local <base> if origin is absent.
  --path, -p <dir>      Worktree path (default: .worktrees/<branch>).
  --dry-run             Preview execution plan without making changes.
  --no-json             Output human-readable text to stderr instead of JSON.
  --help, -h            Show this help message.

Flow: (if origin exists) fetch origin <base> → ff base (if possible) → git worktree add
based on local <base> if it contains origin/<base>, else origin/<base> → worktree-init.mjs chain. If origin absent: skip fetch/ff + use local <base>.
`;

/* ============================================================
 * Helpers (injectable for tests)
 * ============================================================ */

// `worktree add` checks out the whole tree; on a loaded machine it ran past
// 45s, and the old 60s cap killed it after `-b` had already created the branch,
// leaving the branch with no worktree. The cap only guards against a hang.
export const WORKTREE_ADD_TIMEOUT_MS = 300_000;

// `--quiet` keeps checkout progress out of stderr, so what is left is the error;
// a timeout carries no stderr of its own and is named explicitly.
export function describeWorktreeAddFailure(e, branch) {
  const timedOut = e?.code === 'ETIMEDOUT' || e?.signal === 'SIGTERM';
  const detail = timedOut
    ? `timed out after ${WORKTREE_ADD_TIMEOUT_MS / 1000}s`
    : (e?.stderr || e?.message || '').toString().trim();
  return (
    `git worktree add failed: ${detail}. ` +
    `Re-run the same command: if branch "${branch}" was created, the retry attaches it.`
  );
}

export function defaultGitFn(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: opts.cwd || REPO_ROOT,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout || 60_000,
    // The repository is `cwd`'s; an inherited pointer would override it.
    env: withoutInheritedRepository(),
  });
}

export function defaultNodeFn(args, opts = {}) {
  return execFileSync(process.execPath, args, {
    cwd: opts.cwd || REPO_ROOT,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout || 60_000,
    // worktree-init.mjs runs git of its own.
    env: withoutInheritedRepository(),
  });
}

export function defaultExistsFn(p) {
  return existsSync(p);
}

/* ============================================================
 * Core
 * ============================================================ */

/**
 * Resolve main worktree root (where `.git` directory lives, not a worktree dir).
 */
export function resolveMainRoot(cwd, gitFn = defaultGitFn) {
  try {
    const commonDir = gitFn(['rev-parse', '--git-common-dir'], { cwd }).trim();
    if (!commonDir) return null;
    const absoluteCommonDir = resolve(cwd, commonDir);
    return dirname(absoluteCommonDir);
  } catch {
    return null;
  }
}

/**
 * Whether the given cwd is the main worktree (not a linked worktree).
 */
export function isMainWorktree(cwd, gitFn = defaultGitFn) {
  const mainRoot = resolveMainRoot(cwd, gitFn);
  if (!mainRoot) return false;
  try {
    return realpathSync(cwd) === realpathSync(mainRoot);
  } catch {
    return mainRoot === cwd;
  }
}

/**
 * Parse `git worktree list --porcelain` into a list of entries.
 * Returns: [{ path, branch, head }]
 */
export function listWorktrees(cwd, gitFn = defaultGitFn) {
  let out;
  try {
    out = gitFn(['worktree', 'list', '--porcelain'], { cwd });
  } catch {
    return [];
  }
  const entries = [];
  let cur = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: line.slice('worktree '.length), branch: null, head: null };
    } else if (line.startsWith('HEAD ') && cur) {
      cur.head = line.slice('HEAD '.length);
    } else if (line.startsWith('branch ') && cur) {
      const ref = line.slice('branch '.length);
      cur.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (line === '' && cur) {
      entries.push(cur);
      cur = null;
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

/**
 * Whether a local branch exists.
 */
export function localBranchExists(branch, cwd, gitFn = defaultGitFn) {
  try {
    gitFn(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether ref `a` is an ancestor of ref `b` (a → b is FF possible).
 */
export function isAncestor(a, b, cwd, gitFn = defaultGitFn) {
  try {
    gitFn(['merge-base', '--is-ancestor', a, b], { cwd });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a named remote (default `origin`) is configured.
 * External transplant: core check for graceful degradation in pure local repos without origin.
 */
export function remoteExists(remote = 'origin', cwd, gitFn = defaultGitFn) {
  try {
    const out = gitFn(['remote'], { cwd }) || '';
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .includes(remote);
  } catch {
    return false;
  }
}

/** Files each CLI reads its hook registrations from (Claude Code / Codex / Antigravity). */
export const HOOK_REGISTRATION_FILES = Object.freeze(['.claude/settings.json', '.codex/hooks.json', '.claude/hooks.json']);

/**
 * Hook registration files present in this checkout that `baseRef` lacks or holds a different version of.
 *
 * A worktree is built from `baseRef` alone. Right after a transplant the registrations are uncommitted, and a
 * worktree made then had no hooks at all — Claude Code wrote a hardcoded AWS key there unblocked (measured
 * 2026-10-20). `.agents/hooks.json` counts only when `.agents` is a real directory; as the usual symlink to
 * `.claude` it is `.claude/hooks.json` and git tracks the link, not a file behind it.
 *
 * `ignored` splits out the missing files a commit cannot fix until their .gitignore rule goes.
 *
 * Fail-open (R-CM-006 Rule 2): awareness, never a gate — a git failure reports no drift.
 */
export function detectHookRegistrationDrift(baseRef, cwd, gitFn = defaultGitFn, existsFn = defaultExistsFn) {
  const none = { missing: [], changed: [], ignored: [] };
  let agentsIsDir = false;
  try {
    agentsIsDir = lstatSync(join(cwd, '.agents')).isDirectory();
  } catch {
    // absent
  }
  const candidates = agentsIsDir ? [...HOOK_REGISTRATION_FILES, '.agents/hooks.json'] : HOOK_REGISTRATION_FILES;
  const present = candidates.filter((rel) => existsFn(join(cwd, rel)));
  if (!present.length) return none;
  const lines = (out) => String(out || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let inBase;
  let changed;
  try {
    // ls-tree prints cwd-relative paths; diff needs --relative for the same.
    inBase = new Set(lines(gitFn(['ls-tree', '--name-only', baseRef, '--', ...present], { cwd })));
    const tracked = present.filter((p) => inBase.has(p));
    changed = tracked.length
      ? lines(gitFn(['diff', '--name-only', '--relative', baseRef, '--', ...tracked], { cwd }))
      : [];
  } catch {
    return none;
  }
  const notInBase = present.filter((p) => !inBase.has(p));
  let ignored = new Set();
  if (notInBase.length) {
    try {
      ignored = new Set(lines(gitFn(['check-ignore', '--', ...notInBase], { cwd })));
    } catch {
      // exit 1: none of them is ignored
    }
  }
  return { missing: notInBase.filter((p) => !ignored.has(p)), changed, ignored: [...ignored] };
}

/**
 * The warning (zero or one) for hook registrations the new worktree will not get.
 * Only with the base checked out: on another branch the difference is that branch's work, and
 * "commit them on the base" would be the wrong advice.
 */
function hookDriftWarnings({ dryRun, base, baseRef, cwd, gitFn, existsFn, wtPathRel }) {
  if (dryRun) return [];
  try {
    if (gitFn(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }).trim() !== base) return [];
  } catch {
    return [];
  }
  const drift = detectHookRegistrationDrift(baseRef, cwd, gitFn, existsFn);
  const parts = [
    drift.missing.length ? `missing: ${drift.missing.join(', ')}` : null,
    drift.changed.length ? `changed: ${drift.changed.join(', ')}` : null,
    drift.ignored.length ? `git-ignored: ${drift.ignored.join(', ')}` : null,
  ].filter(Boolean);
  if (!parts.length) return [];
  return [
    `hook registrations in this checkout are not in ${baseRef} (${parts.join('; ')}) — ` +
    `the new worktree gets ${baseRef}'s version, so these hooks will not run there. ` +
    (drift.ignored.length ? 'Remove the .gitignore rule hiding the git-ignored ones, then commit' : 'Commit') +
    ` them on ${base} first (AI commits on ${base} are blocked by commit-guard), ` +
    `then bring them in: git -C ${wtPathRel} merge ${base}`,
  ];
}

/**
 * Detect the repository's default base branch when `--base` is not given.
 * Priority:
 *   0) create-pr `base_branch` (`.cli/lib/ship-base-branch.mjs` — the SSOT for "which branch this project
 *      ships onto"). A worktree must branch from the branch it will ship onto: on a git-flow target
 *      (base `develop`, origin/HEAD = `main`) the guards' deny messages tell the agent to run this script
 *      without `--base`, and step 1 alone branched those worktrees from `main`. A configured but invalid
 *      value throws (the strict resolver) rather than silently branching from somewhere else.
 *   1) origin/HEAD symbolic-ref (most authoritative when origin is configured with default)
 *   2) Local main → master in existence order
 *   3) Current branch (excluding detached HEAD)
 *   4) 'main' (final fallback)
 * Steps 1-4 run only when nothing is configured.
 *
 * @param {string} cwd Main repository root.
 * @param {Function} [gitFn]
 * @param {{existsFn?: Function, readFn?: Function}} [io] Test-injectable config reads (ship-base-branch).
 */
export function detectDefaultBase(cwd, gitFn = defaultGitFn, io = {}) {
  if (readConfiguredShipBaseBranch(cwd, io).status !== 'absent') return resolveShipBaseBranchStrict(cwd, io);
  try {
    const ref = (gitFn(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd }) || '').trim();
    if (ref.startsWith('origin/')) {
      const name = ref.slice('origin/'.length).trim();
      if (name) return name;
    }
  } catch {
    // origin/HEAD not set → proceed to next check
  }
  for (const cand of ['main', 'master']) {
    if (localBranchExists(cand, cwd, gitFn)) return cand;
  }
  try {
    const cur = (gitFn(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }) || '').trim();
    if (cur && cur !== 'HEAD') return cur;
  } catch {
    // detached / outside git → final fallback
  }
  return 'main';
}

/**
 * Sanitize a branch name into a path-safe segment list.
 *   feature/foo → .worktrees/feature/foo
 */
export function defaultWorktreePath(branch) {
  return join('.worktrees', branch);
}

/**
 * Validate branch name shape (very minimal — git ref rules are more permissive).
 */
export function validateBranch(branch) {
  if (!branch || typeof branch !== 'string') return 'branch is required';
  if (branch.includes('..') || branch.includes(' ') || branch.startsWith('-')) {
    return `invalid branch: "${branch}"`;
  }
  const first = branch.split('/')[0];
  if (!NEW_BRANCH_PREFIXES.includes(first)) {
    const known = KNOWN_BRANCH_PREFIXES.includes(first)
      ? '. If another session already pushed this branch, add --remote (make wt.new BR=<branch> REMOTE=1)'
      : '';
    return `branch should start with one of ${NEW_BRANCH_PREFIXES.join('|')}/ (got "${first}/")${known}`;
  }
  return null;
}

/**
 * Validate the name of a branch brought in from origin. The name cannot be changed, because the PR hangs
 * on it, so only names whose worktree path the resolvers read back are taken: a known prefix and exactly
 * one more segment (`worktree-path.mjs`). Any other name would split the worktree's mailbox in two. The
 * second segment has no shell metacharacters, because the name comes from origin and the messages here
 * put it into commands to copy.
 */
export function validateRemoteBranch(branch) {
  if (!branch || typeof branch !== 'string') return 'branch is required';
  if (branch.includes('..') || !/^\w[\w-]*\/\w[\w.+@-]*$/.test(branch)) {
    return `invalid remote branch: "${branch}" (expected <prefix>/<name>)`;
  }
  const prefix = branch.split('/')[0];
  if (!KNOWN_BRANCH_PREFIXES.includes(prefix)) {
    return (
      `a remote branch should start with one of ${KNOWN_BRANCH_PREFIXES.join('|')}/ (got "${prefix}/"). ` +
      'Move its commits to a new worktree instead: make wt.new BR=fix/<task>, then ' +
      `git -C <worktree> fetch origin ${branch} and git -C <worktree> merge FETCH_HEAD`
    );
  }
  return null;
}

/**
 * Fetches `origin/<branch>` and says how a local branch of that name stands to it.
 *
 * @returns {{error: string}|{ref: string, local: 'absent'|'current'|'behind'|'ahead'}}
 */
export function fetchRemoteBranch(branch, cwd, gitFn = defaultGitFn) {
  const ref = `refs/remotes/origin/${branch}`;
  try {
    gitFn(['fetch', 'origin', `+refs/heads/${branch}:${ref}`], { cwd, timeout: 60_000 });
  } catch (e) {
    const detail = (e.stderr || e.message || '').toString().trim();
    return {
      error:
        `fetch origin ${branch} failed: ${detail}. ` +
        'A branch that was merged and deleted, or that lives in a fork, is not on origin.',
    };
  }
  if (!localBranchExists(branch, cwd, gitFn)) return { ref, local: 'absent' };
  const local = `refs/heads/${branch}`;
  const localInRemote = isAncestor(local, ref, cwd, gitFn);
  const remoteInLocal = isAncestor(ref, local, cwd, gitFn);
  if (!localInRemote && !remoteInLocal) {
    return {
      error:
        `local branch "${branch}" and origin/${branch} each have commits the other lacks, so pushing would be ` +
        'refused. Reconcile them first; nothing was changed.',
    };
  }
  if (localInRemote && remoteInLocal) return { ref, local: 'current' };
  return { ref, local: localInRemote ? 'behind' : 'ahead' };
}

/**
 * Step 2 helper: fast-forwards local base to origin/<base> when in main worktree and base is checked out.
 * Skips FF if origin is absent (local is authoritative).
 * Divergent / FF failure terminates with error (pushes to result.errors and returns false).
 *
 * @returns {boolean} true=continue, false=STOP
 */
export function ffLocalBaseIfPossible({ base, originExists, cwd, gitFn, dryRun, result }) {
  if (!isMainWorktree(cwd, gitFn)) {
    result.warnings.push(
      'invoked from a linked worktree (not main); skipped ff of local main. ' +
        `Worktree will be created based on ${originExists ? `origin/${base}` : `local ${base}`}.`,
    );
    return true;
  }
  if (!originExists) {
    result.actions.push(`no 'origin' remote — skipped ff of local ${base} (local is authoritative)`);
    return true;
  }

  let currentBranch = '';
  try {
    currentBranch = gitFn(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }).trim();
  } catch {
    // ignore
  }
  if (currentBranch !== base) {
    result.warnings.push(
      `current branch is "${currentBranch}" (not ${base}); skipped ff of local ${base}. ` +
        `Worktree will be created based on local ${base} if it is ahead of origin/${base}, else on origin/${base}.`,
    );
    return true;
  }
  if (dryRun) {
    result.actions.push(`(dry-run) would attempt ff-only merge of origin/${base} into ${base}`);
    return true;
  }

  const countOrZero = (range) => {
    try {
      return parseInt(gitFn(['rev-list', '--count', range], { cwd }).trim() || '0', 10);
    } catch {
      return 0;
    }
  };
  const localAhead = countOrZero(`origin/${base}..HEAD`);
  const localBehind = countOrZero(`HEAD..origin/${base}`);

  if (localBehind === 0) {
    result.actions.push(
      localAhead > 0
        ? `local ${base} is ${localAhead} commit(s) ahead of origin/${base} (landed, not pushed) — based on local ${base}`
        : `local ${base} is up-to-date with origin/${base} (no ff needed)`,
    );
    return true;
  }
  if (localAhead === 0) {
    try {
      gitFn(['merge', '--ff-only', `origin/${base}`], { cwd });
      result.actions.push(`fast-forwarded local ${base} by ${localBehind} commits`);
      return true;
    } catch (e) {
      result.errors.push(
        `fast-forward local ${base} failed: ${(e.stderr || e.message || '').toString().trim()}`,
      );
      return false;
    }
  }

  // local has unique commits — divergent. STOP (avoids silent rebase).
  result.errors.push(
    `local ${base} diverged from origin/${base} (ahead ${localAhead}, behind ${localBehind}). ` +
      `STOP to avoid silent rebase risk. Reconcile manually and retry.`,
  );
  result.errors.push(
    `hint (brief2dev R-CM-008 recovery — rebase/merge blocked by destructive-git-guard): ` +
      `1) git format-patch origin/${base}..HEAD -o .tmp/git-backup/ (backup local unique commit patches) ` +
      `2) git reset --hard origin/${base} (run manually by user — AI is blocked by destructive-git-guard) ` +
      `3) make wt.new BR=feature/<task> (retry after resolving diverge) ` +
      `4) in worktree: git am <main>/.tmp/git-backup/*.patch (preserves original author/message/timestamp) ` +
      `5) /create-pr ship-worktree.`,
  );
  return false;
}

/* ============================================================
 * Main orchestrator (testable)
 * ============================================================ */

export function runWorktreeNew(opts) {
  const {
    branch,
    base = 'main',
    path: explicitPath = null,
    remote = false,
    dryRun = false,
    cwd = REPO_ROOT,
    gitFn = defaultGitFn,
    nodeFn = defaultNodeFn,
    existsFn = defaultExistsFn,
    toolchainFn = (wt) => syncToolchain(wt),
  } = opts;

  const result = {
    ok: false,
    branch,
    base,
    base_sha: null,
    worktree_path: null,
    plan_path: null,
    sibling_worktrees: [],
    actions: [],
    warnings: [],
    errors: [],
    dry_run: dryRun,
  };

  const branchErr = remote ? validateRemoteBranch(branch) : validateBranch(branch);
  if (branchErr) {
    result.errors.push(branchErr);
    return result;
  }

  const wtPathRel = explicitPath || defaultWorktreePath(branch);
  const wtPathAbs = resolve(cwd, wtPathRel);
  result.worktree_path = wtPathAbs;

  // What else is already in flight. Two sessions once fixed the identical vitest hookTimeout
  // defect three minutes apart (2026-08-23, 14:33:38 and 14:36:55) because neither could see the
  // other; the branch was literally named `fix/vitest-hook-timeout-and-guard-verbosity`, so the
  // name alone would have stopped the second one. The ship-time superset detector (R-CM-008
  // Rule 9) does catch this, but only after both sessions have finished the work.
  // Names only — no state, no registry, no new file. Just what `git worktree list` already knows,
  // said at the moment the decision is made.
  result.sibling_worktrees = listSiblingWorktrees(cwd, wtPathAbs, gitFn);

  // Origin remote presence → graceful degradation. Skip fetch/FF if absent and use local <base>.
  const originExists = remoteExists('origin', cwd, gitFn);
  // Settled after step 2, which may fast-forward local <base>.
  let baseRef = originExists ? `origin/${base}` : base;

  if (remote && !originExists) {
    result.errors.push(`--remote needs an 'origin' remote, and this repository has none.`);
    return result;
  }

  // Origin absent + local base branch absent → cannot proceed.
  if (!originExists && !localBranchExists(base, cwd, gitFn)) {
    result.errors.push(
      `no 'origin' remote and local branch "${base}" does not exist. ` +
        `Specify an existing branch with --base <branch> or configure origin (git remote -v).`,
    );
    return result;
  }

  // Step 1: fetch origin <base> (only when origin exists)
  if (originExists) {
    const cacheDir = join(cwd, '.brief2dev', 'system'); // @layout-resolver-allow
    const cacheFile = join(cacheDir, `fetch-cache-${base}.json`);
    let shouldFetch = true;
    const FETCH_TTL = 60_000; // 60s

    if (existsFn(cacheFile)) {
      try {
        const cacheData = JSON.parse(readFileSync(cacheFile, 'utf-8'));
        const age = Date.now() - (cacheData.timestamp || 0);
        if (age < FETCH_TTL) {
          shouldFetch = false;
          result.actions.push(`fetch origin skipped (cached within 60s)`);
        }
      } catch {
        // ignore and fetch
      }
    }

    if (shouldFetch) {
      result.actions.push(`fetch origin ${base}`);
      if (!dryRun) {
        try {
          gitFn(['fetch', 'origin', base], { cwd, timeout: 60_000 });
          try {
            if (!existsSync(cacheDir)) {
              mkdirSync(cacheDir, { recursive: true });
            }
            writeFileSync(cacheFile, JSON.stringify({ timestamp: Date.now() }));
          } catch {
            // ignore cache write error
          }
        } catch (e) {
          result.errors.push(
            `fetch origin ${base} failed: ${(e.stderr || e.message || '').toString().trim()}`,
          );
          result.errors.push('hint: check network / origin configuration and retry. (git remote -v)');
          return result;
        }
      }
    }
  } else {
    result.actions.push(`no 'origin' remote — skipped fetch; using local ${base} as base`);
  }

  // Step 2: FF local base to origin/<base> when in main worktree (only when origin exists)
  if (!ffLocalBaseIfPossible({ base, originExists, cwd, gitFn, dryRun, result })) {
    return result;
  }

  // The base is whichever of local <base> and origin/<base> contains the other. A repository that
  // lands with a local merge and pushes later has a local <base> ahead of origin; basing on origin
  // there started every new worktree without the landings not yet pushed.
  // Only when strictly ahead, so the common equal case still tracks origin/<base>; `refs/heads/`
  // because a tag of the same name would otherwise win.
  const localBase = `refs/heads/${base}`;
  if (
    originExists &&
    isAncestor(`origin/${base}`, localBase, cwd, gitFn) &&
    !isAncestor(localBase, `origin/${base}`, cwd, gitFn)
  ) {
    baseRef = localBase;
  }

  // Resolve base SHA for reporting + base for worktree add
  if (!dryRun) {
    try {
      result.base_sha = gitFn(['rev-parse', baseRef], { cwd }).trim();
    } catch (e) {
      result.errors.push(`rev-parse ${baseRef} failed: ${(e.message || '').trim()}`);
      return result;
    }
  }

  // After any ff (step 2), so the comparison is against what the worktree will actually be built from.
  result.warnings.push(...hookDriftWarnings({ dryRun, base, baseRef, cwd, gitFn, existsFn, wtPathRel }));

  // Step 3: git worktree add
  const existingWorktrees = listWorktrees(cwd, gitFn);
  const matchingWtForPath = existingWorktrees.find(
    (w) => resolve(w.path) === resolve(wtPathAbs),
  );
  const matchingWtForBranch = existingWorktrees.find((w) => w.branch === branch);

  if (matchingWtForPath && matchingWtForPath.branch === branch) {
    // Idempotent: same path + same branch — already registered, proceed to init.
    result.warnings.push(
      `worktree already registered at ${wtPathRel} on branch ${branch} (skipped add — idempotent).`,
    );
    result.actions.push('skip git worktree add (idempotent)');
    if (remote && !dryRun) {
      // Another session may be working in it, so it is told about new commits, never moved.
      const state = fetchRemoteBranch(branch, cwd, gitFn);
      if (state.error) result.warnings.push(state.error);
      if (state.local === 'behind') {
        result.warnings.push(
          `origin/${branch} has commits this worktree lacks: git -C ${wtPathRel} pull --ff-only origin ${branch}`,
        );
      }
    }
  } else if (matchingWtForPath) {
    result.errors.push(
      `path ${wtPathRel} is already registered as a worktree for another branch (${matchingWtForPath.branch}). ` +
        `Remove it first via git worktree remove ${wtPathRel} and retry.`,
    );
    return result;
  } else if (matchingWtForBranch) {
    result.errors.push(
      `branch ${branch} is already checked out in another worktree (${matchingWtForBranch.path}). ` +
        `Only one worktree per branch is allowed — use a different path or clean up the existing worktree.`,
    );
    return result;
  } else if (remote) {
    if (!addRemoteBranchWorktree({ branch, wtPathRel, wtPathAbs, cwd, gitFn, dryRun, result })) return result;
  } else if (localBranchExists(branch, cwd, gitFn)) {
    // Local branch already exists — check ancestor relationship before adding.
    if (!isAncestor(baseRef, branch, cwd, gitFn)) {
      result.warnings.push(
        `local branch "${branch}" already exists and is not a descendant of ${baseRef}. ` +
          `Adding worktree with existing branch (base not enforced) — may be stale.`,
      );
    }
    result.actions.push(`git worktree add ${wtPathRel} (existing branch ${branch})`);
    if (!dryRun) {
      try {
        gitFn(['worktree', 'add', '--quiet', wtPathAbs, branch], {
          cwd,
          timeout: WORKTREE_ADD_TIMEOUT_MS,
        });
      } catch (e) {
        result.errors.push(describeWorktreeAddFailure(e, branch));
        return result;
      }
    }
  } else {
    result.actions.push(
      `git worktree add ${wtPathRel} -b ${branch} ${baseRef}`,
    );
    if (!dryRun) {
      try {
        gitFn(['worktree', 'add', '--quiet', wtPathAbs, '-b', branch, baseRef], {
          cwd,
          timeout: WORKTREE_ADD_TIMEOUT_MS,
        });
      } catch (e) {
        result.errors.push(describeWorktreeAddFailure(e, branch));
        return result;
      }
    }
  }

  if (remote && !dryRun) reportRemoteBranchState({ branch, base, baseRef, wtPathRel, cwd, gitFn, result });

  // Step 4: worktree-init.mjs chain
  const initScript = join(cwd, '.claude/scripts/worktree-init.mjs');
  if (!existsFn(initScript)) {
    result.warnings.push(
      `worktree-init.mjs not found at ${initScript} — skipped symlink + PLAN.md auto-creation.`,
    );
  } else {
    result.actions.push(`node worktree-init.mjs --worktree ${wtPathRel}`);
    if (!dryRun) {
      try {
        const out = nodeFn([initScript, '--worktree', wtPathAbs], { cwd, timeout: 30_000 });
        result.plan_path = parsePlanPath(out, wtPathAbs);
      } catch (e) {
        result.errors.push(
          `worktree-init.mjs failed: ${(e.stderr || e.message || '').toString().trim()}`,
        );
        return result;
      }
    }
  }

  if (!dryRun) syncNewWorktreeToolchain(result, wtPathAbs, toolchainFn);

  result.ok = true;
  return result;
}

/**
 * Step 3 under `--remote`: a worktree on `origin/<branch>`, tracking it. A local branch left from an
 * earlier round is moved forward to origin when it only lacks commits, and kept when it has more.
 *
 * @returns {boolean} true=continue, false=STOP (the reason is in result.errors)
 */
function addRemoteBranchWorktree({ branch, wtPathRel, wtPathAbs, cwd, gitFn, dryRun, result }) {
  result.actions.push(`git worktree add ${wtPathRel} on origin/${branch}`);
  if (dryRun) return true;
  const remote = fetchRemoteBranch(branch, cwd, gitFn);
  if (remote.error) {
    result.errors.push(remote.error);
    return false;
  }
  const target = remote.local === 'absent' ? ['--track', '-b', branch, wtPathAbs, remote.ref] : [wtPathAbs, branch];
  try {
    gitFn(['worktree', 'add', '--quiet', ...target], { cwd, timeout: WORKTREE_ADD_TIMEOUT_MS });
  } catch (e) {
    result.errors.push(describeWorktreeAddFailure(e, branch));
    return false;
  }
  if (remote.local === 'behind') {
    try {
      gitFn(['merge', '--ff-only', remote.ref], { cwd: wtPathAbs, timeout: WORKTREE_ADD_TIMEOUT_MS });
      result.actions.push(`moved the existing local ${branch} forward to origin/${branch}`);
    } catch (e) {
      result.errors.push(
        `could not move local ${branch} forward to origin/${branch}: ${(e.stderr || e.message || '').toString().trim()}`,
      );
      return false;
    }
  }
  if (remote.local === 'ahead') {
    result.warnings.push(`local ${branch} has commits origin/${branch} lacks; kept as it is, and shipping pushes them.`);
  }
  return true;
}

/**
 * How far the brought-in branch is from its base. The approval and the recorded checks are bound to the
 * diff they saw, and ship merges the base before it pushes, so a stale branch is cheapest to update first.
 */
function reportRemoteBranchState({ branch, base, baseRef, wtPathRel, cwd, gitFn, result }) {
  const count = (range) => {
    try {
      return parseInt(gitFn(['rev-list', '--count', range], { cwd }).trim() || '0', 10);
    } catch {
      return 0;
    }
  };
  const local = `refs/heads/${branch}`;
  if (count(`${baseRef}..${local}`) === 0) {
    result.warnings.push(`${branch} has no commit that ${base} lacks — there is nothing to ship.`);
    return;
  }
  const behind = count(`${local}..${baseRef}`);
  if (behind > 0) {
    result.warnings.push(
      `${branch} is ${behind} commit(s) behind ${base}. Merge it before you review and record checks: ` +
        `git -C ${wtPathRel} merge --no-edit ${baseRef.replace(/^refs\/heads\//, '')}`,
    );
  }
}

/**
 * Step 5: toolchain sync. The worktree is already usable, so nothing here fails the run: a missed
 * sync costs one `npm ci` at the next gate (q.critical / ci-local-status run the same sync).
 */
function syncNewWorktreeToolchain(result, wtPathAbs, toolchainFn) {
  try {
    const tc = toolchainFn(wtPathAbs);
    result.actions.push(`toolchain: ${tc.status}`);
    if (!tc.ok) result.warnings.push(`toolchain sync ${tc.status}: ${tc.detail || tc.remedy || ''}`);
  } catch (e) {
    result.warnings.push(`toolchain sync failed: ${e?.message || e}`);
  }
}

/**
 * PLAN.md path from worktree-init's log, created or preserved (null when it skipped).
 * The wording is worktree-init's `ensurePlanIfApplicable`; worktree-new.test.mjs reads both
 * messages from worktree-init's source, so a rewording on either side fails there.
 */
export function parsePlanPath(out, wtPathAbs) {
  const m = String(out || '').match(
    /(?:Automatically created PLAN\.md|PLAN\.md already exists \(preserved\)): (.+)/,
  );
  return m ? resolve(wtPathAbs, m[1].trim()) : null;
}

/**
 * Active worktrees other than the main root and the one being created, as `{branch, path}`.
 *
 * Fail-open (R-CM-006 Rule 2): this is awareness, never a gate — a git failure returns `[]`
 * rather than blocking creation.
 */
export function listSiblingWorktrees(cwd, selfPathAbs, gitFn = defaultGitFn) {
  let out;
  try {
    out = gitFn(['worktree', 'list', '--porcelain'], { cwd, timeout: 15_000 });
  } catch {
    return [];
  }
  const siblings = [];
  // `--porcelain` emits blank-line-separated records: `worktree <path>` then `branch refs/heads/<name>`.
  // Detached or bare records simply carry no `branch` line and are reported as null.
  for (const record of String(out || '').split('\n\n')) {
    const path = record.match(/^worktree (.+)$/m)?.[1];
    if (!path) continue;
    const abs = resolve(cwd, path);
    if (abs === resolve(cwd) || abs === selfPathAbs) continue;
    siblings.push({ branch: record.match(/^branch refs\/heads\/(.+)$/m)?.[1] || null, path: abs });
  }
  return siblings;
}

/* ============================================================
 * CLI entry
 * ============================================================ */

/**
 * Determines whether two paths refer to the same file after symlink resolution.
 */
export function isSamePath(p1, p2, realpathFn = realpathSync) {
  if (!p1 || !p2) return false;
  const a = resolve(p1);
  const b = resolve(p2);
  if (a === b) return true;
  try {
    return realpathFn(a) === realpathFn(b);
  } catch {
    return false;
  }
}

if (isDirectInvocation(import.meta.url)) {
  // Every git this CLI runs names its repository by `-C` / cwd; an inherited pointer overrides both.
  for (const pointer of INHERITED_REPOSITORY_POINTERS) delete process.env[pointer];
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    console.error(HELP);
    process.exit(2);
  }

  if (args.help) {
    console.log(HELP);
    process.exit(0);
  }

  if (!args.branch) {
    console.error('--branch <name> is required.');
    console.error(HELP);
    process.exit(2);
  }

  // Always operate from main worktree root so .worktrees/ subtree remains consistent.
  const invocationCwd = process.cwd();
  const mainRoot = resolveMainRoot(invocationCwd) || invocationCwd;

  // Auto-detect default branch if --base is omitted.
  let base = args.base;
  if (!base) {
    try {
      base = detectDefaultBase(mainRoot);
    } catch (e) {
      console.error(`[worktree-new][error] ${e.message}`);
      process.exit(2);
    }
  }

  const result = runWorktreeNew({
    branch: args.branch,
    base,
    path: args.path,
    remote: args.remote,
    dryRun: args.dryRun,
    cwd: mainRoot,
  });

  // stderr in both modes — the JSON field alone is easy to scroll past, and this is the one
  // moment where knowing what else is in flight can still change what you do.
  if (result.sibling_worktrees.length > 0) {
    console.error(
      `[worktree-new] ${result.sibling_worktrees.length} other active worktree(s) — check none is already doing this:`,
    );
    for (const s of result.sibling_worktrees) {
      console.error(`[worktree-new]   ${s.branch || '(detached)'}  ${s.path}`);
    }
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const a of result.actions) console.error(`[worktree-new] ${a}`);
    for (const w of result.warnings) console.error(`[worktree-new][warn] ${w}`);
    for (const e of result.errors) console.error(`[worktree-new][error] ${e}`);
    if (result.ok) {
      console.error(
        `[worktree-new] OK — worktree at ${result.worktree_path} (base ${result.base_sha || 'origin/' + result.base}).`,
      );
    }
  }

  process.exit(result.ok ? 0 : 1);
}
