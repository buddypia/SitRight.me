/**
 * gate-receipt.mjs — proof that a gate command RAN and exited 0 on exactly this tree.
 *
 * Why (2026-12-16): the ship marker re-ran every recorded gate under a 120 s per-command timeout. On one
 * project the full suite takes ~116 s idle and 2–6 min under load, so a passing check could not be proven:
 * the marker step died with ETIMEDOUT, and two ships recorded narrower checks instead.
 * Raising the number only moves the cliff. A re-run's value is "this command exits 0 on this tree" —
 * that is a fact about a tree, not about when the marker step happens to run, so it can be proven once, by
 * code that ran the command (run-gate.mjs, no timeout), and bound to the tree's content hash.
 *
 * Contract:
 *   - A receipt exists only because run-gate.mjs executed the command and observed an exit code.
 *   - It binds to the tree CONTENT (git tree hash of tracked + untracked-not-ignored files), not to a
 *     commit or a clock: committing the same content keeps it valid, and any edit invalidates it.
 *   - It is written only when the tree was identical before and after the run (a command that edits the
 *     tree proved nothing about the tree it started on).
 *   - Only exit 0 receipts are ever reused. Everything else (no receipt, other tree, other command, tampered
 *     seal, tree hash unavailable) falls back to a real re-run, and a re-run timeout is "inconclusive"
 *     (see task-acceptance.mjs), never a pass.
 *   - `seal` detects accidental corruption and hand-edited fields. It is not a secret: like quality-gate.json
 *     and the task passport, this lives inside the same local single-user trust boundary (R-CM-028).
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveWorktreeQualityGatePath } from '../../../.cli/lib/worktree-plan-path.mjs';
import { findGitDirs } from '../../../.cli/lib/git-dirs.mjs';
import { withoutInheritedRepository } from '../../../.cli/lib/utils.mjs';
import { writeJsonAtomicSync } from './atomic-fs.mjs';

export const RECEIPT_FILE = 'gate-receipts.json';
export const RECEIPT_VERSION = 1;
/** Newest receipts kept per worktree; older ones are not evidence for the current tree anyway. */
export const MAX_RECEIPTS = 40;
/** Hashing a large tree under load is slow but finite; a timeout means "unknown tree", never "same tree". */
const TREE_TIMEOUT_MS = 600_000;

/** One argument as a shell word: left alone when the shell reads it as is, else single-quoted. */
export function shellQuote(value) {
  return /^[\w./:=@%+,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

// A shell word (quoted blanks included) or a newline, which separates commands and so is not a blank.
const SHELL_WORD = /\n|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\]|['"\\])+/g;
// The parts of a word that stand for themselves. In double quotes `$`, a backtick and `\` do not.
const LITERAL_PART = /'([^']*)'|"([^"\\$`]*)"|([\w./:=@%+,-]+)/g;

function canonicalWord(word) {
  let value = '';
  const rest = word.replace(LITERAL_PART, (_part, single, double, bare) => {
    value += single ?? double ?? bare;
    return '';
  });
  return rest === '' ? shellQuote(value) : word;
}

/**
 * Identity of a gate command, for comparing only — run the command as it was given. Blanks between
 * words and the style of quoting do not matter (`-t "x y"` is `-t 'x y'`); blanks inside quotes do.
 * A word the shell expands, or an operator, is compared as written.
 */
export function normalizeCommand(command) {
  return (String(command ?? '').trim().match(SHELL_WORD) ?? []).map(canonicalWord).join(' ');
}

const SEALED = ['command', 'tree', 'tree_after', 'exit_code', 'started_at', 'finished_at', 'duration_ms'];

export function sealReceipt(receipt) {
  const body = JSON.stringify(SEALED.map((key) => receipt?.[key] ?? null));
  return createHash('sha256').update('gate-receipt/1\n' + body).digest('hex');
}

/** Path of the receipt file, beside quality-gate.json so it dies with the worktree. */
function receiptPath(worktreePath, branch = null) {
  return join(dirname(resolveWorktreeQualityGatePath(worktreePath, branch)), RECEIPT_FILE);
}

function git(cwd, args, env, timeout) {
  return execFileSync('git', args, {
    cwd, env, timeout, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

/**
 * Git tree hash of the worktree's current CONTENT: tracked changes plus untracked files that are not
 * ignored, computed in a throwaway index so the real index and working tree are never touched.
 * Throws when it cannot be determined (timeout included) — callers treat that as "no binding".
 */
export function treeFingerprint(worktreePath, { timeoutMs = TREE_TIMEOUT_MS } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'gate-tree-'));
  try {
    const base = withoutInheritedRepository();
    const indexFile = join(scratch, 'index');
    const gitDir = findGitDirs(worktreePath)?.gitDir;
    if (!gitDir) throw new Error(`not a git repository: ${worktreePath}`);
    const realIndex = join(gitDir, 'index');
    if (existsSync(realIndex)) {
      // Seeding from the real index keeps its stat cache, so unchanged files are not re-hashed.
      copyFileSync(realIndex, indexFile);
      // Git re-reads a file whose mtime is not older than the index: a same-size edit in the second of the
      // last index write looks unchanged otherwise. A copy dated now would switch that check off. Whole
      // seconds, rounded down: a copy that looks older costs a few re-reads, one that looks newer misses edits.
      const seconds = Math.floor(statSync(realIndex).mtimeMs / 1000);
      utimesSync(indexFile, seconds, seconds);
    }
    const env = { ...base, GIT_INDEX_FILE: indexFile };
    if (!existsSync(realIndex)) git(worktreePath, ['read-tree', 'HEAD'], env, timeoutMs);
    git(worktreePath, ['add', '-A', '--', '.'], env, timeoutMs);
    return git(worktreePath, ['write-tree'], env, timeoutMs);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function readReceipts(worktreePath, branch = null) {
  try {
    const parsed = JSON.parse(readFileSync(receiptPath(worktreePath, branch), 'utf-8'));
    return Array.isArray(parsed?.receipts) ? parsed.receipts : [];
  } catch {
    return [];
  }
}

/**
 * Appends a receipt. Refuses (returns ok:false) unless the tree was unchanged across the run and the
 * tree hash is known — an unbound receipt would be a claim, not evidence.
 */
export function writeGateReceipt(worktreePath, branch, { command, tree, treeAfter, exitCode, startedAt, finishedAt }) {
  if (!tree || !treeAfter) return { ok: false, reason: 'tree_unknown' };
  if (tree !== treeAfter) return { ok: false, reason: 'tree_changed_during_run' };
  if (!Number.isInteger(exitCode)) return { ok: false, reason: 'no_exit_code' };
  const receipt = {
    command: normalizeCommand(command),
    tree,
    tree_after: treeAfter,
    exit_code: exitCode,
    started_at: startedAt,
    finished_at: finishedAt,
    duration_ms: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    runner: 'run-gate.mjs',
  };
  receipt.seal = sealReceipt(receipt);
  const kept = readReceipts(worktreePath, branch).slice(-(MAX_RECEIPTS - 1));
  const path = receiptPath(worktreePath, branch);
  writeJsonAtomicSync(path, { version: RECEIPT_VERSION, receipts: [...kept, receipt] });
  return { ok: true, path, receipt };
}

/** Newest exit-0 receipt for this command on exactly this tree, or null. */
export function findPassingReceipt(receipts, command, tree) {
  if (!tree) return null;
  const wanted = normalizeCommand(command);
  for (let i = receipts.length - 1; i >= 0; i--) {
    const r = receipts[i];
    if (!r || r.exit_code !== 0 || r.command !== wanted) continue;
    if (r.tree !== tree || r.tree_after !== tree) continue;
    if (r.seal !== sealReceipt(r)) continue;
    return r;
  }
  return null;
}
