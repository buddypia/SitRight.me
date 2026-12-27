/**
 * worktree-owner-lease.mjs — SSOT for treating the worktree ownership sidecar as an **expiring lease**.
 *
 * Two words used in this file:
 *   lease     — like a library loan card. It marks who is using a worktree, and it has a due date.
 *               Before the due date nobody else may use it; after it, the next session takes it over.
 *   heartbeat — the signal that the holder is still working. Every edit, commit, or Bash call in the
 *               worktree pushes the due date out. When the holder walks away the signal stops and the
 *               lease runs out.
 *
 * Why a lease (ported from design-lookbook #89, measured while shipping its PR #86):
 *   `worktree-session-owner-guard` Layer 2 used to deny whenever the owner id differed, advising
 *   "delegate to the session that created this worktree". When that session no longer existed there
 *   was nobody to delegate to, and the harness had **no takeover procedure** — the only way out was
 *   hand-editing line 1 of the sidecar.
 *
 *   The sidecar mtime could not serve as a liveness signal either: `worktree-owner-tracker` wrote the
 *   sidecar only on worktree **creation** commands, so the mtime was frozen at creation time.
 *
 *   So the sidecar becomes a lease with a heartbeat. `claimOwnerLease` rewrites the file (bumping its
 *   mtime) whenever the owning session touches the worktree. While the lease is fresh, foreign edits
 *   are still denied; once it expires, the next session adopts it automatically. No new command and
 *   no new doc — a design that relies on a human remembering a takeover procedure is what failed.
 *
 * Who may do what (two entry points, deliberately different):
 *   1. `claimOwnerLease` — renew **or adopt**. Called only where a session commits to working in the
 *      worktree: `worktree-session-owner-guard` (the **target** worktree of Edit/Write/MultiEdit/
 *      apply_patch and `git commit`) and the tracker's worktree-creation path.
 *   2. `renewOwnerLease` — renew **only a lease this session already holds**. Called by
 *      `worktree-owner-tracker` on every successful Bash call, for each worktree the command acted on
 *      (`commandWorktrees`: `git -C <path>` or the session cwd, and every worktree path or branch the
 *      command names, such as `--worktree <path>`). A read-only `git -C <other-worktree> log`
 *      must never adopt someone else's expired lease: the tracker has no Layer 1 cwd check, so an
 *      adopting heartbeat let a passing reader lock the real owner out for a full TTL.
 *   Without the Bash heartbeat, a live owner doing builds, gates, deploys, or waiting on human review
 *   for longer than the TTL lost its own worktree (reproduced by an adversarial review upstream).
 *
 *   Remaining gaps:
 *   - A session whose cwd is the main clone root and that works for longer than the TTL using only
 *     Bash commands that do not name the worktree (a script that takes no path, a path built from a
 *     shell variable). The moment it uses an edit tool, (1) renews the lease.
 *   - The heartbeat runs when a command ends, so one command that runs longer than the TTL is silent
 *     until then.
 *   - Antigravity has **no Bash heartbeat**: its PostToolUse payload carries no `toolCall`, so the
 *     tracker cannot see the command or its directory (`.cli/docs/MULTI-CLI.md`, PostToolUse
 *     limitation). There, only edits and commits (PreToolUse guard) refresh the lease.
 *
 * When the owner's process is gone (2026-12):
 *   A killed session (crash, reboot, closed terminal) sends no more heartbeats, and nobody could take
 *   its worktree over for the full TTL. So the lease also names the process that starts the owner's
 *   hooks, and a lease whose process no longer exists expires after `DEAD_OWNER_TTL_MS`.
 *   - The parent of a hook is the agent CLI, or a shell that ends with the hook. A pid therefore counts
 *     only after a second hook has seen the same parent. This needs no process listing: on an
 *     overloaded machine one `ps` took 6 seconds, and the guard has 5 before it is skipped.
 *   - Only "no such process" counts as gone. No record, one sighting, another machine, or a pid since
 *     given to a different process all keep the full TTL. So does a CLI that serves many sessions from
 *     one process, for as long as it runs.
 *   - One conversation can be open in two processes. Each keeps its line while it exists, and the
 *     owner is gone when all of them are.
 *   - For the owner itself nothing changes: its own lease lasts the full TTL (`readOwnerLease` with its
 *     session id), so a session resumed in a new process still finds its worktree.
 *   - Not covered: two agents that share a checkout and a host name but not their process ids (a
 *     container with the host's network). Each would take the other for gone after 10 idle minutes.
 *
 * Never creates a worktree: writes are skipped when the worktree root does not exist, so a heartbeat
 *   or claim racing `git worktree remove` cannot resurrect `.worktrees/<branch>/.tmp/...` and make a
 *   later `git worktree add` at that path fail. Only the `.tmp/worktree-<key>/` mailbox under an
 *   existing worktree is created.
 *
 * Mailbox key: every caller passes `branch = null`, so the sidecar path is always derived from the
 *   worktree path (`inferBranchFromWorktreePath`). Passing the real branch on one side only splits
 *   the sidecar in two for branches with more than two segments (`feature/a/b`).
 *
 * File format (only line 1 is the contract):
 *   line 1  : owning session id
 *   line 2+ : `# process <pid>@<host> <owner id>` lines (` first seen by <hook pid>` follows until a
 *             second hook confirms the pid), then `#`-prefixed takeover audit lines (newest last, at
 *             most MAX_AUDIT_LINES). A process line names its session because an older copy of this
 *             library keeps it as an audit line when another session takes over.
 *   Readers have always read line 1 only, so the old single-line format stays valid as-is and the
 *   appended audit lines do not break older readers.
 *
 * Boundary: every error here is swallowed (R-CM-006 Rule 2). An unreadable lease reads as "no
 *   owner"; an unwritable one is retried on the next event. A full disk or a permission problem must
 *   never make the guard stop human work.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { atomicWriteJson } from './utils.mjs';
import { worktreeOwnerPath } from './worktree-plan-path.mjs';

/**
 * Lease lifetime. If the owning session does not touch the worktree for this long, the next session
 * takes it over.
 *
 * Why 2 hours: an active agent session edits, commits, and runs commands many times an hour, so two
 * idle hours effectively means "walked away from this worktree". Longer would stretch the original
 * failure (blocked by a dead owner) by the same amount. The cost of erring short is limited to a
 * human **deliberately** running a second session in the same worktree, and even then the session
 * that comes back late learns about it from the deny message.
 */
export const OWNER_LEASE_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Lease lifetime once the owner's process is confirmed gone. Not zero: a supervisor can stop an idle
 * session and restart the same conversation in a new process, and a person who closed a terminal by
 * mistake resumes within minutes.
 */
export const DEAD_OWNER_TTL_MS = 10 * 60 * 1000;

const PROCESS_LINE_RE = /^# process ([1-9]\d*)@(\S+) (\S+)( first seen by \d+)?$/;

/** Upper bound on takeover audit lines kept in the sidecar (oldest dropped first). */
const MAX_AUDIT_LINES = 5;

/**
 * Reads the lease. A missing or unreadable file reads as "no owner".
 *
 * The recorded time can be in the **future** — the clock was moved back, or the file was restored
 * from a backup. The elapsed time is then negative; it is clamped to 0, which makes the lease look
 * just renewed, so it **never expires** — the very state the lease was meant to fix. Blocking is
 * still safer than declaring it expired and taking a worktree someone is using, so the verdict stays
 * and `skewed` only exposes the fact. That keeps the deny message from promising "it frees itself".
 *
 * @param {string} worktreeRoot absolute worktree path
 * @param {string|null} [branch] inferred from the path when omitted
 * @param {string|null} [sessionId] the reading session, whose own lease always lasts the full TTL
 * @returns {{ owner: string|null, audit: string[], processLines: string[], ownerGone: boolean, ageMs: number|null, ttlMs: number, fresh: boolean, skewed: boolean, path: string }}
 */
export function readOwnerLease(worktreeRoot, branch = null, sessionId = null) {
  const path = worktreeOwnerPath(worktreeRoot, branch);
  const empty = {
    owner: null,
    audit: [],
    processLines: [],
    ownerGone: false,
    ageMs: null,
    ttlMs: OWNER_LEASE_TTL_MS,
    fresh: false,
    skewed: false,
    path,
  };
  try {
    if (!existsSync(path)) return empty;
    const lines = String(readFileSync(path, 'utf-8')).split('\n');
    const owner = (lines[0] || '').trim() || null;
    if (!owner) return empty;
    const notes = lines
      .slice(1)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('#'));
    const processLines = notes.filter((l) => PROCESS_LINE_RE.exec(l)?.[3] === owner);
    const ownerGone =
      owner !== sessionId && processLines.length > 0 && processLines.every((l) => processExists(l) === false);
    const ttlMs = ownerGone ? DEAD_OWNER_TTL_MS : OWNER_LEASE_TTL_MS;
    const rawAgeMs = Date.now() - statSync(path).mtimeMs;
    const ageMs = Math.max(0, rawAgeMs);
    return {
      owner,
      audit: notes.filter((l) => !PROCESS_LINE_RE.test(l)),
      processLines,
      ownerGone,
      ageMs,
      ttlMs,
      fresh: ageMs < ttlMs,
      // One minute of slack: some filesystems record whole-second timestamps, so a file written a
      // moment ago can read as slightly in the future. Only a real clock shift is worth flagging.
      skewed: rawAgeMs < -60_000,
      path,
    };
  } catch {
    return empty;
  }
}

/** Whether the process on a process line exists. `null` when this machine cannot tell. */
function processExists(processLine) {
  const [, pid, host, , unconfirmed] = PROCESS_LINE_RE.exec(processLine);
  if (unconfirmed || host !== hostname()) return null;
  try {
    process.kill(Number(pid), 0); // signal 0 only checks that the process exists
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/**
 * The process lines after this hook. Its parent is confirmed when an earlier hook of this session saw
 * the same one; other confirmed processes stay for as long as they exist.
 */
function nextProcessLines(current, sessionId, { parentPid = process.ppid, hookPid = process.pid } = {}) {
  const confirmed = `# process ${parentPid}@${hostname()} ${sessionId}`;
  const sighting = `${confirmed} first seen by ${hookPid}`;
  const isParent = (l) => l === confirmed || l.startsWith(`${confirmed} `);
  const others = current.filter((l) => !isParent(l) && processExists(l));
  if (!(parentPid > 1)) return others; // the CLI ended before its hook did
  const seenBefore = current.some((l) => isParent(l) && l !== sighting);
  return [...others, seenBefore ? confirmed : sighting];
}

/** Human-readable remaining lease time. Empty string when `ageMs` is not a number. */
export function formatLeaseRemaining(ageMs, ttlMs = OWNER_LEASE_TTL_MS) {
  if (!Number.isFinite(ageMs)) return '';
  const remainMs = ttlMs - ageMs;
  if (remainMs <= 0) return 'already expired';
  const mins = Math.ceil(remainMs / 60000);
  return mins >= 60
    ? `expires in about ${Math.floor(mins / 60)}h ${mins % 60}m`
    : `expires in about ${mins}m`;
}

/**
 * Writes the lease file.
 *
 * Instead of truncating the file and writing it again, the whole content goes to a temp file which
 * is then renamed over the target (`atomicWriteJson` — despite the name it is an atomic file write
 * and passes string content through unchanged). Truncate-then-write has a short "erased but not yet
 * written" moment; a session reading right then sees **no owner** and takes a live lease. A rename
 * has no such intermediate state: a reader always sees either the old owner or the new one.
 */
function writeLease(worktreeRoot, path, sessionId, processLines, audit) {
  if (!worktreeRoot || !existsSync(worktreeRoot)) return false;
  const lines = [sessionId, ...processLines, ...audit.slice(-MAX_AUDIT_LINES)];
  return atomicWriteJson(path, lines.join('\n') + '\n');
}

/**
 * Renews the lease, or adopts an expired one.
 *
 * Writes in exactly three cases: there is no owner, I am the owner, or the lease has expired.
 * **A fresh foreign lease is never taken.** Without that guarantee Layer 2 means nothing.
 *
 * Two sessions claiming at once:
 *   This function (1) reads the owner file, (2) decides whether it is empty or expired, and (3) writes
 *   my id. If another session runs (1)(2)(3) inside the gap between my (1) and (3), **both believe they
 *   own it and pass**; the file keeps whichever wrote last. The loser is denied from its next edit on —
 *   not once, but **for as long as the winner keeps working there** (each winner edit renews the lease).
 *
 *   An exclusive create ("only create if absent") would let the OS pick one winner. It is not used
 *   because the gap is milliseconds wide, hitting it requires a human to **deliberately** run two
 *   sessions in one worktree, and the cost is the loser seeing a deny message. Add it if that deny is
 *   ever actually observed.
 *
 * @param {{ parentPid?: number, hookPid?: number }} [hook] defaults to this process and its parent
 * @returns {{ written: boolean, adopted: boolean, previousOwner: string|null }}
 */
export function claimOwnerLease(worktreeRoot, branch, sessionId, hook) {
  const idle = { written: false, adopted: false, previousOwner: null };
  if (!sessionId || typeof sessionId !== 'string') return idle;

  const lease = readOwnerLease(worktreeRoot, branch);
  const mine = lease.owner === sessionId;
  if (lease.owner && !mine && lease.fresh) return { ...idle, previousOwner: lease.owner };

  const adopted = Boolean(lease.owner) && !mine;
  const audit = adopted
    ? [
        ...lease.audit,
        `# adopted ${new Date().toISOString()} from ${lease.owner} ` +
          `(lease expired after ${Math.round((lease.ageMs ?? 0) / 60000)}m idle${lease.ownerGone ? ', process gone' : ''})`,
      ]
    : lease.audit;
  const processLines = nextProcessLines(mine ? lease.processLines : [], sessionId, hook);
  const written = writeLease(worktreeRoot, lease.path, sessionId, processLines, audit);
  return { written, adopted: written && adopted, previousOwner: lease.owner };
}

/**
 * Heartbeat only: refreshes the lease when this session already holds it (fresh or expired — an
 * expired lease nobody else took is still mine). Never creates a lease and never adopts a foreign
 * one; that is reserved for `claimOwnerLease` on edit/commit/creation paths.
 *
 * @returns {boolean} whether the lease was rewritten
 */
export function renewOwnerLease(worktreeRoot, branch, sessionId, hook) {
  if (!sessionId || typeof sessionId !== 'string') return false;
  const lease = readOwnerLease(worktreeRoot, branch);
  if (lease.owner !== sessionId) return false;
  const processLines = nextProcessLines(lease.processLines, sessionId, hook);
  return writeLease(worktreeRoot, lease.path, sessionId, processLines, lease.audit);
}
