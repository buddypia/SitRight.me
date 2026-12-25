/**
 * red-on-base.mjs — an empirical gate that names a test file ADDED on the branch must fail at the merge base.
 *
 * Why: `checkVerificationRerun` re-runs gates at HEAD only. A new test that also passes without the change
 * proves nothing about it (ADR empirical-formal-verification, Known limits). The check copies the added
 * test files into a detached worktree at the merge base, runs the gate command there, and requires a
 * non-zero exit. When it cannot run it returns a `skipped` reason instead of guessing — fail-open, but
 * never silent.
 */

import { execFileSync, execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { namesChangedPath } from '../../../.cli/lib/quality-gate-labels.mjs';
import { resolveShipBaseRefs } from '../../../.cli/lib/ship-base-branch.mjs';
import { defaultGit } from '../../../.cli/lib/ship-scale.mjs';
import { withoutInheritedRepository } from '../../../.cli/lib/utils.mjs';
import { COMMAND_TIMEOUT_MS } from './task-acceptance.mjs';

/** A file counts as a test only by name/location: copying new source to the base would make the test pass there. */
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|\/)tests?\//;

/** First ship-base candidate that has a merge base with HEAD, or null (unevaluable). */
export function resolveMergeBase(wtPath, gitFn = defaultGit) {
  for (const base of resolveShipBaseRefs(wtPath, { gitFn })) {
    try {
      const sha = String(gitFn(wtPath, ['merge-base', base, 'HEAD'])).trim();
      if (sha) return sha;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

/** Test files added (not modified) between the merge base and HEAD; null when git cannot say. */
export function listAddedTestFiles(wtPath, mergeBase, gitFn = defaultGit) {
  try {
    return String(gitFn(wtPath, ['diff', '--diff-filter=A', '--name-only', mergeBase, 'HEAD']))
      .split('\n')
      .map((l) => l.trim())
      .filter((f) => f && TEST_FILE.test(f));
  } catch {
    return null;
  }
}

/**
 * Detached worktree at `mergeBase` holding the new test files; node_modules is linked so a non-zero exit
 * means "the test failed", not "vitest is not installed".
 * @returns {{dir: string, cleanup: () => void}}
 */
export function prepareBaseSandbox(wtPath, mergeBase, files) {
  const dir = mkdtempSync(join(tmpdir(), 'red-on-base-'));
  const git = (args) =>
    execFileSync('git', ['-C', wtPath, ...args], { stdio: 'ignore', env: withoutInheritedRepository() });
  const cleanup = () => {
    try {
      git(['worktree', 'remove', '--force', dir]);
    } catch {
      // Fall through to rm; a leftover registration is pruned by `git worktree prune`.
    }
    rmSync(dir, { recursive: true, force: true });
    try {
      git(['worktree', 'prune']);
    } catch {
      // best effort
    }
  };
  try {
    git(['worktree', 'add', '--detach', '--force', dir, mergeBase]);
    for (const f of files) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      copyFileSync(join(wtPath, f), join(dir, f));
    }
    if (existsSync(join(wtPath, 'node_modules')) && !existsSync(join(dir, 'node_modules'))) {
      symlinkSync(join(wtPath, 'node_modules'), join(dir, 'node_modules'), 'dir');
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return { dir, cleanup };
}

const skipped = (reason, extra = {}) => ({ status: 'skipped', reason, ...extra });

// One target at the merge base: 'red' (real non-zero exit) | 'green' | 'inconclusive' (says nothing about the test).
function runOnBase(target, wtPath, mergeBase, deps, exec) {
  let sandbox;
  try {
    sandbox = (deps.sandboxFn ?? prepareBaseSandbox)(wtPath, mergeBase, target.files);
  } catch (error) {
    return { kind: 'inconclusive', skip: skipped('sandbox_failed', { detail: String(error?.message ?? error).split('\n')[0] }) };
  }
  try {
    exec(target.command, sandbox.dir, COMMAND_TIMEOUT_MS);
    return { kind: 'green' };
  } catch (error) {
    // 126/127 = command not runnable / not found: a missing toolchain, not a red test.
    const notRed = typeof error?.status !== 'number' || [0, 126, 127].includes(error.status);
    if (!notRed) return { kind: 'red' };
    return { kind: 'inconclusive', skip: skipped('base_run_inconclusive', { detail: String(error?.code ?? error?.message ?? 'error') }) };
  } finally {
    sandbox.cleanup();
  }
}

const targetsNamingAdded = (empirical, added) =>
  empirical
    .map((g) => ({ command: g.command, files: added.filter((f) => namesChangedPath(g.command, [f])) }))
    .filter((t) => t.files.length > 0);

/**
 * @param {string} wtPath
 * @param {Array<{command: string}>} empirical gates that already re-ran green at HEAD
 * @param {{gitFn?: Function, mergeBaseFn?: Function, addedFilesFn?: Function, sandboxFn?: Function,
 *          exec?: (command: string, cwd: string, timeoutMs: number) => void}} [deps]
 * @returns {{status: 'verified'|'skipped'|'failed', reason?: string, checked?: Array<{command: string, files: string[]}>, greenOnBase?: Array<{command: string, files: string[]}>}}
 */
export function checkRedOnBase(wtPath, empirical, deps = {}) {
  const gitFn = deps.gitFn ?? defaultGit;
  const mergeBase = (deps.mergeBaseFn ?? resolveMergeBase)(wtPath, gitFn);
  if (!mergeBase) return skipped('merge_base_unresolved');
  const added = (deps.addedFilesFn ?? listAddedTestFiles)(wtPath, mergeBase, gitFn);
  if (added === null || added === undefined) return skipped('added_files_unresolved');

  const targets = targetsNamingAdded(empirical, added);
  if (targets.length === 0) return skipped('no_new_tests');

  // The default, /bin/sh, can spend seconds of this budget on starting (DEBT-634).
  const exec = deps.exec ?? ((cmd, cwd, timeout) => execSync(cmd, { cwd, stdio: 'pipe', timeout, shell: 'bash' }));
  const outcomes = targets.map((target) => ({ target, ...runOnBase(target, wtPath, mergeBase, deps, exec) }));
  const of = (kind) => outcomes.filter((o) => o.kind === kind).map((o) => o.target);
  const checked = of('red');
  const greenOnBase = of('green');
  // A later inconclusive target must not hide an already-proven green_on_base.
  const inconclusive = outcomes.find((o) => o.kind === 'inconclusive')?.skip;
  if (greenOnBase.length > 0) return { status: 'failed', reason: 'green_on_base', checked, greenOnBase };
  if (inconclusive) return inconclusive;
  return { status: 'verified', checked };
}
