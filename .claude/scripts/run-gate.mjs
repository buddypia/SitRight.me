#!/usr/bin/env node
/**
 * run-gate.mjs — runs a gate command with NO timeout and records a tree-bound receipt of its exit code.
 *
 * Why: the ship marker used to re-run every PROOF command under a 120 s timeout, so a full suite
 * (116 s idle, 2–6 min under load) could not be proven on a busy machine. Run the long gate
 * through this CLI instead; `mark-pre-ship-confirmed.mjs` then accepts the exit-0 receipt when the worktree
 * content is byte-for-byte the tree the command ran on, and re-runs (with an honest "inconclusive" on
 * timeout) anything without one. See lib/gate-receipt.mjs for the contract.
 *
 * Usage:
 *   node .claude/scripts/run-gate.mjs <branch | worktree-path> -- <command...>
 *   node .claude/scripts/run-gate.mjs fix/<task> -- make q.check > "$TMPDIR/q-check.log" 2>&1 &
 *   node .claude/scripts/run-gate.mjs fix/<task> -- npx vitest run tests/a.test.mjs -t "one case"
 *   node .claude/scripts/run-gate.mjs fix/<task> -- 'npm run build && npm test'
 *
 * One argument after `--` is the command string as is; several are the words of one command, and a word
 * the shell would split or expand is quoted again. So give a command with `&&` or a glob as one argument.
 *
 * The command first passes the Bash PreToolUse hooks, which saw only `run-gate.mjs … -- <command>`
 * (lib/wt-run-guards.mjs).
 *
 * Exit code: the command's own exit code (1 when it could not be started). A receipt is written for any
 * exit code, but only exit 0 is ever reused. No receipt is written if the tree changed during the run.
 * 2 with no receipt also means bad arguments or a command a hook refused; stderr says which.
 */
import { spawnSync } from 'node:child_process';
import { isDirectInvocation } from './lib/direct-invocation.mjs';
import { resolveMainRoot } from './mark-pre-ship-confirmed.mjs';
import { resolveProofTarget } from './record-quality-gate.mjs';
import { shellQuote, treeFingerprint, writeGateReceipt } from './lib/gate-receipt.mjs';
import { wrappedCommandRefusal } from './lib/wt-run-guards.mjs';

const USAGE = 'Usage: node .claude/scripts/run-gate.mjs <branch | worktree-path> -- <command...>\n';

/**
 * @param {{worktreePath: string, branch: string, command: string, fingerprint?: Function, run?: Function, now?: () => Date}} p
 * @returns {{exitCode: number, receipt: object|null, receiptSkipped?: string}}
 */
export function runGate({ worktreePath, branch, command, fingerprint = treeFingerprint, run, now = () => new Date() }) {
  const exec = run ?? ((cmd, cwd) => spawnSync(cmd, { cwd, stdio: 'inherit', shell: 'bash' })); // the marker's re-run uses bash too
  let tree = null;
  try { tree = fingerprint(worktreePath); } catch { /* unbound: still run, write no receipt */ }
  const startedAt = now().toISOString();
  const result = exec(command, worktreePath);
  const finishedAt = now().toISOString();
  const exitCode = typeof result?.status === 'number' ? result.status : 1;
  let treeAfter = null;
  try { treeAfter = fingerprint(worktreePath); } catch { /* see above */ }
  const written = writeGateReceipt(worktreePath, branch, { command, tree, treeAfter, exitCode, startedAt, finishedAt });
  return written.ok
    ? { exitCode, receipt: written.receipt }
    : { exitCode, receipt: null, receiptSkipped: written.reason };
}

function main(argv) {
  const args = argv.slice(2);
  const sep = args.indexOf('--');
  const target = args[0];
  if (!target || sep < 1 || sep === args.length - 1) {
    process.stderr.write(USAGE);
    process.exit(2);
  }
  const mainRoot = resolveMainRoot();
  const resolved = mainRoot && resolveProofTarget(mainRoot, target);
  if (!resolved) {
    process.stderr.write('[run-gate] worktree does not exist: ' + target + '\n');
    process.exit(2);
  }
  const words = args.slice(sep + 1);
  const command = words.length === 1 ? words[0] : words.map(shellQuote).join(' ');
  const refusal = wrappedCommandRefusal(command, resolved.worktreePath);
  if (refusal) {
    process.stderr.write('[run-gate] ' + refusal + '\n');
    process.exit(2);
  }
  const { exitCode, receipt, receiptSkipped } = runGate({ ...resolved, command });
  if (receipt) {
    process.stderr.write(
      '[run-gate] receipt: exit ' + exitCode + ' on tree ' + receipt.tree.slice(0, 12) + ' after ' +
        Math.round(receipt.duration_ms / 1000) + 's — "' + command + '"\n',
    );
  } else {
    process.stderr.write(
      '[run-gate] NO receipt written (' + receiptSkipped + '): the marker will have to re-run this command.' +
        (receiptSkipped === 'tree_changed_during_run' ? ' The command edited the worktree; commit or ignore what it generates.' : '') + '\n',
    );
  }
  process.exit(exitCode);
}

if (isDirectInvocation(import.meta.url)) main(process.argv);
