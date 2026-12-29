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
 * Cloud offload: when invoked via the CLI, `runOnVm` first delegates to `cloud-offload`
 * (`offload.mjs exec --remote-only`) so overloaded machines run gates on a cloud VM. Exit 0/4 are
 * accepted as VM verdicts (exit 0 / exit 1); exit 3/10 (or missing tool / CLOUD_OFFLOAD=local) fall
 * back to running locally with CLOUD_OFFLOAD=local to prevent double offloading.
 *
 * Exit code: the command's own exit code (1 when it could not be started). A receipt is written for any
 * exit code, but only exit 0 is ever reused. No receipt is written if the tree changed during the run
 * or if the run was interrupted by a signal.
 * 2 with no receipt also means bad arguments or a command a hook refused; stderr says which.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDirectInvocation } from './lib/direct-invocation.mjs';
import { resolveMainRoot } from './mark-pre-ship-confirmed.mjs';
import { resolveProofTarget } from './record-quality-gate.mjs';
import { shellQuote, treeFingerprint, writeGateReceipt } from './lib/gate-receipt.mjs';
import { wrappedCommandRefusal } from './lib/wt-run-guards.mjs';

const USAGE = 'Usage: node .claude/scripts/run-gate.mjs <branch | worktree-path> -- <command...>\n';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

export const VM_TOOL = join(homedir(), '.agents/skills/cloud-offload/scripts/offload.mjs');

function killGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Process group already exited.
  }
}

function runProcessGroup(file, args, { cwd, env, shell = false, graceMs = 2000 }) {
  return new Promise((done) => {
    let settled = false;
    let interrupted = null;
    let killTimer = null;
    const child = spawn(file, args, { cwd, env, shell, detached: true, stdio: 'inherit' });
    const cleanup = () => {
      for (const sig of SIGNALS) process.off(sig, onSignal);
      if (killTimer) clearTimeout(killTimer);
    };
    const onSignal = (signal) => {
      if (interrupted) return;
      interrupted = signal;
      killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), graceMs);
      killTimer.unref?.();
    };
    for (const sig of SIGNALS) process.on(sig, onSignal);
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      done({ error, code: null, interrupted });
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      done({ error: null, code: code ?? (signal ? 1 : 0), signal, interrupted });
    });
  });
}

/**
 * Ask cloud-offload to run `command` on a remote VM when the local machine is overloaded.
 * Returns:
 *   - `{ exitCode: 0 }` on VM pass (offload exit 0)
 *   - `{ exitCode: 1 }` on VM fail (offload exit 4)
 *   - `{ interrupted: true, signal }` if interrupted by a signal (caller must skip receipt)
 *   - `null` to fall back to local execution (exit 3/10, disabled, missing tool, or spawn error)
 */
export async function runOnVm(
  command,
  { cwd, tool = VM_TOOL, env = process.env, graceMs = 2000 } = {},
) {
  if (env.CLOUD_OFFLOAD === 'local' || env.CLOUD_OFFLOAD_INSIDE || !existsSync(tool)) return null;
  const args = [tool, 'exec', '--remote-only', '--cwd', cwd, '--reuse-min', '120', '--', command];
  const r = await runProcessGroup(process.execPath, args, { cwd, env, graceMs });
  if (r.interrupted) return { interrupted: true, signal: r.interrupted };
  if (r.error) {
    process.stderr.write(`[run-gate] cloud-offload unavailable (${r.error.message}); running locally\n`);
    return null;
  }
  if (r.code === 0) return { exitCode: 0 };
  if (r.code === 4) return { exitCode: 1 };
  return null;
}

function safeFingerprint(fingerprint, worktreePath) {
  try {
    return fingerprint(worktreePath);
  } catch {
    return null; /* unbound: still run, write no receipt */
  }
}

async function runLocalCommand(command, worktreePath, { run, env, graceMs }) {
  const localEnv = { ...env, CLOUD_OFFLOAD: 'local' };
  if (run) {
    const result = await run(command, worktreePath, { env: localEnv });
    if (result?.interrupted) return { interrupted: true };
    return { exitCode: typeof result?.status === 'number' ? result.status : 1 };
  }
  const r = await runProcessGroup(command, [], { cwd: worktreePath, env: localEnv, shell: 'bash', graceMs });
  if (r.interrupted) return { interrupted: true };
  return { exitCode: r.error ? 1 : r.code };
}

function reportLocalPass(command, worktreePath, { tool, env, notifyPassed }) {
  if (!existsSync(tool) || env.CLOUD_OFFLOAD_INSIDE) return;
  if (notifyPassed) {
    notifyPassed(command, worktreePath, { tool, env });
    return;
  }
  spawnSync(process.execPath, [tool, 'passed', '--cwd', worktreePath, '--', command], {
    stdio: 'ignore',
    timeout: 120_000,
    env,
  });
}

function resolveRunGateOptions(opts) {
  return {
    worktreePath: opts.worktreePath,
    branch: opts.branch,
    command: opts.command,
    fingerprint: opts.fingerprint ?? treeFingerprint,
    run: opts.run,
    runVm: opts.runVm ?? runOnVm,
    tool: opts.tool ?? VM_TOOL,
    env: opts.env ?? process.env,
    now: opts.now ?? (() => new Date()),
    notifyPassed: opts.notifyPassed,
    graceMs: opts.graceMs ?? 2000,
  };
}

/**
 * Synchronous API preserved for callers/tests that expect direct local execution with no VM offload.
 * Sets CLOUD_OFFLOAD=local so entry points that call cloud-offload themselves never double-offload.
 *
 * @param {{worktreePath: string, branch: string, command: string, fingerprint?: Function, run?: Function, now?: () => Date, env?: NodeJS.ProcessEnv}} p
 * @returns {{exitCode: number, receipt: object|null, receiptSkipped?: string}}
 */
export function runGate({
  worktreePath,
  branch,
  command,
  fingerprint = treeFingerprint,
  run,
  now = () => new Date(),
  env = process.env,
}) {
  const localEnv = { ...env, CLOUD_OFFLOAD: 'local' };
  const exec = run ?? ((cmd, cwd) => spawnSync(cmd, { cwd, stdio: 'inherit', shell: 'bash', env: localEnv })); // the marker's re-run uses bash too
  const tree = safeFingerprint(fingerprint, worktreePath);
  const startedAt = now().toISOString();
  const result = exec(command, worktreePath);
  const finishedAt = now().toISOString();
  const exitCode = typeof result?.status === 'number' ? result.status : 1;
  const treeAfter = safeFingerprint(fingerprint, worktreePath);
  const written = writeGateReceipt(worktreePath, branch, { command, tree, treeAfter, exitCode, startedAt, finishedAt });
  return written.ok
    ? { exitCode, receipt: written.receipt }
    : { exitCode, receipt: null, receiptSkipped: written.reason };
}

/**
 * Async runner used by the CLI: tries `runVm` first, falls back to local execution with
 * CLOUD_OFFLOAD=local, notifies `offload.mjs passed` on local exit 0, and skips receipt writes
 * on signal interruption.
 */
export async function runGateAsync(opts) {
  const { worktreePath, branch, command, fingerprint, run, runVm, tool, env, now, notifyPassed, graceMs } =
    resolveRunGateOptions(opts);
  const tree = safeFingerprint(fingerprint, worktreePath);
  const startedAt = now().toISOString();

  const vm = await runVm(command, { cwd: worktreePath, tool, env, graceMs });
  if (vm?.interrupted) {
    return { exitCode: 1, receipt: null, receiptSkipped: 'interrupted', interrupted: true };
  }

  let exitCode;
  if (vm !== null) {
    exitCode = vm.exitCode;
  } else {
    const local = await runLocalCommand(command, worktreePath, { run, env, graceMs });
    if (local.interrupted) {
      return { exitCode: 1, receipt: null, receiptSkipped: 'interrupted', interrupted: true };
    }
    exitCode = local.exitCode;
    if (exitCode === 0) reportLocalPass(command, worktreePath, { tool, env, notifyPassed });
  }

  const finishedAt = now().toISOString();
  const treeAfter = safeFingerprint(fingerprint, worktreePath);
  const written = writeGateReceipt(worktreePath, branch, { command, tree, treeAfter, exitCode, startedAt, finishedAt });
  return written.ok
    ? { exitCode, receipt: written.receipt }
    : { exitCode, receipt: null, receiptSkipped: written.reason };
}

async function main(argv) {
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
  const { exitCode, receipt, receiptSkipped } = await runGateAsync({ ...resolved, command });
  if (receipt) {
    process.stderr.write(
      '[run-gate] receipt: exit ' + exitCode + ' on tree ' + receipt.tree.slice(0, 12) + ' after ' +
        Math.round(receipt.duration_ms / 1000) + 's — "' + command + '"\n',
    );
  } else {
    process.stderr.write(
      '[run-gate] NO receipt written (' + receiptSkipped + '): the marker will have to re-run this command.' +
        (receiptSkipped === 'tree_changed_during_run' ? ' The command edited the worktree; commit or ignore what it generates.' : '') +
        '\n',
    );
  }
  process.exit(exitCode);
}

if (isDirectInvocation(import.meta.url)) await main(process.argv);
