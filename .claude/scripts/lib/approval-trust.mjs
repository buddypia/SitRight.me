/**
 * approval-trust.mjs — Earned autonomy for the ship gate: escapes demote an area, prevention restores it.
 *
 * Why: auto-approval is only as trustworthy as its measured miss rate. An *escape* is a defect that
 * reached the trunk through an auto-approved ship and had to be fixed or reverted afterwards. Each
 * escape takes the areas it touched back to human approval (per-area demotion, user decision
 * 2026-09-25) until a recurrence-prevention guard — a test, hook or audit that would have caught it —
 * is on the trunk. That is the fix → prevent-recurrence loop, made the only way back to autonomy.
 * Sources: SRE error budgets as an autonomy throttle; blameless postmortem → poka-yoke.
 *
 * Detection is derived from trunk history, not self-report: a `fix:` / `revert` landing is an escape of
 * every auto-approved ship within the window that had a part in the code it repairs: it wrote those lines,
 * it changed, deleted or added something in the same place, or it moved the file they stand in. The code a
 * fix repairs is the lines it changed or deleted, and the lines on either side of what it inserted. A file
 * it only added to is blamed on the previous toucher as well, wherever that one worked: the omission may be
 * anywhere in it. It over-counts (a reworded comment next to a real repair counts) — the allowed direction, since a
 * false escape costs one human approval and a missed one costs trust in every later auto-approval. What it
 * no longer counts is a ship that merely touched the file last, elsewhere (on one transplant target two fixes
 * changed 274 lines, three ships had written none of them, and two areas were demoted for all three). The
 * price, missed: a ship that breaks a distant line of the same file without touching it, when the
 * fix edits only that line; and one whose code a later ship moved within the file, or whose file a later
 * ship renamed.
 *
 * Escapes are persisted as found so they outlive the scan window; the exit is `prevent`. There is
 * deliberately no dismiss: an AI that can dismiss its own escapes grades its own work. Two exits are
 * nobody's claim about their own work. A human ruling that a fix commit repaired no defect
 * (`escape.not_defect` in the trunk policy, a trust_boundary file, so only a human-approved T2 change
 * adds one) — without it a mislabelled removal could only be cleared by inventing a guard for a defect
 * that never existed. And history itself: a stored escape is held to the attribution above again on
 * every run, and is `misattributed` once git says the ship had no part in the code the fix repaired.
 *
 * Boundary (R-CM-028): Perspective 1 only (ship gate); the store lives in `.brief2dev/system/`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeJsonAtomicSync } from './atomic-fs.mjs';
import { areaOf } from './change-risk.mjs';
import { matchesAny } from './approval-policy.mjs';
import { resolveSystemFile } from '../../../.cli/lib/layout-resolver.mjs';

export const TRUST_STORE_FILENAME = 'approval-trust.json';
export const BLAME_CACHE_FILENAME = 'approval-blame-cache.json';

const DAY_MS = 86_400_000;
const RS = '\x1e';
const US = '\x1f';

export function trustStorePath(projectDir) {
  return resolveSystemFile(TRUST_STORE_FILENAME, projectDir);
}

/**
 * Paths as they are on disk: by default git prints `한글.md` as `"\355\225…"`, a file and an area nothing
 * matches. A tab, a quote or a newline in a name is escaped even so; git then names no author for that file,
 * and `suspectsFor` takes every ship that touched it.
 */
const RAW_PATHS = ['-c', 'core.quotePath=false'];

/**
 * Trunk log with changed files, one git call (R-CM-008 Rule 9: record separator, never blank-line guessing).
 * `--numstat` so a fix's guard can be told from a guard it merely touched or deleted; `--no-renames`
 * keeps every row a plain path (a rename is its delete + add).
 */
export function trustLogArgs(baseBranch, depth) {
  return [...RAW_PATHS, 'log', '--first-parent', '-n', String(depth), `--format=${RS}%H${US}%cI${US}%s`, '--numstat', '--no-renames', `origin/${baseBranch}`];
}

const NUMSTAT_ROW = /^(\d+|-)\t(\d+|-)\t(.+)$/;

/**
 * `grown`: files the commit added lines to. A bare path row (no counts) or a binary row counts as
 * not grown — unknown growth never resolves an escape. `shrunk`: files it deleted lines from; only
 * these are blamed.
 *
 * @returns {Array<{sha:string, at:string, subject:string, files:string[], grown:string[], shrunk:string[]}>} oldest first
 */
export function parseTrustLog(text) {
  const commits = [];
  for (const block of String(text ?? '').split(RS)) {
    const [header, ...rest] = block.split('\n');
    const [sha, at, subject] = header.split(US);
    if (!sha || !at) continue;
    const files = [];
    const grown = [];
    const shrunk = [];
    for (const line of rest.map((l) => l.trim()).filter(Boolean)) {
      const m = NUMSTAT_ROW.exec(line);
      files.push(m ? m[3] : line);
      if (m && Number(m[1]) > 0) grown.push(m[3]);
      if (m && Number(m[2]) > 0) shrunk.push(m[3]);
    }
    commits.push({ sha: sha.trim(), at: at.trim(), subject: subject ?? '', files, grown, shrunk });
  }
  return commits.reverse();
}

/** merge_sha → ledger row, restricted to auto-approved ships (candidates for a later escape). */
function indexAutoApprovedShips(ledger) {
  const auto = new Map();
  for (const row of ledger ?? []) {
    if (row?.approval === 'auto' && typeof row.merge_sha === 'string' && row.merge_sha) auto.set(row.merge_sha, row);
  }
  return auto;
}

/**
 * Records one file touched by a `fix:`/`revert` commit as an escape of a suspect that is an
 * auto-approved ship within the escape window. Mutates `found` in place (shared accumulator across
 * files/commits keeps `detectEscapes` itself a single pass).
 */
function recordEscapeIfWithinWindow({ file, commit, suspect, auto, windowMs, found, guardPaths }) {
  if (!suspect || suspect.sha === commit.sha || !auto.has(suspect.sha)) return;
  if (Date.parse(commit.at) - Date.parse(suspect.at) > windowMs) return;
  const id = `${suspect.sha.slice(0, 12)}..${commit.sha.slice(0, 12)}`;
  const e = found.get(id) ?? {
    id,
    auto_sha: suspect.sha,
    auto_pr: auto.get(suspect.sha)?.pr ?? null,
    fix_sha: commit.sha,
    fix_subject: commit.subject,
    fixed_at: commit.at,
    // Grown, not touched: deleting or trimming a test is not a guard against the defect.
    fix_guards: (commit.grown ?? []).filter((f) => matchesAny(guardPaths, f)),
    files: [],
    areas: [],
  };
  if (!e.files.includes(file)) e.files.push(file);
  found.set(id, e);
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;

/**
 * `-U0` diff → its hunks as [old line, old count, new line, new count]. An empty side (a pure insertion or
 * deletion) stands at the line after the gap.
 */
export function diffHunks(diffText) {
  const side = (start, count = '1') => (Number(count) > 0 ? [Number(start), Number(count)] : [Number(start) + 1, 0]);
  return [...String(diffText ?? '').matchAll(HUNK)].map((m) => [...side(m[1], m[2]), ...side(m[3], m[4])]);
}

/** A gap → the lines on either side of it; git blame stops at the last line by itself. */
const linesAt = ([start, count]) => (count > 0 ? [start, count] : start > 1 ? [start - 1, 2] : [1, 1]);

/** Two places meet when they share a line or stand next to each other. */
const meet = ([i, n], [j, m]) => i <= j + m && j <= i + n;

/**
 * Where a place in a file stands after `hunks` changed the file. A line that was rewritten since is found in
 * what replaced it, and a gap that was filled since is all of what filled it.
 */
function carry([start, count], hunks) {
  const boundary = (at, pastInsertion, insideHunk) => {
    let shift = 0;
    for (const [a, an, b, bn] of hunks) {
      if (a < at && at < a + an) return insideHunk(b, bn);
      if (a + an < at || (a + an === at && (an > 0 || pastInsertion))) shift += bn - an;
    }
    return at + shift;
  };
  const from = boundary(start, count > 0, (b) => b);
  return [from, boundary(start + count, count === 0, (b, bn) => b + bn) - from];
}

/** A multi-file `git diff` → old path → that file's section (`--- a/<path>` names it; quoted paths are skipped). */
export function splitDiffByOldPath(diffText) {
  const out = new Map();
  for (const section of String(diffText ?? '').split(/^(?=diff --git )/m)) {
    const m = /^--- a\/(.+)$/m.exec(section);
    if (m) out.set(m[1], section);
  }
  return out;
}

/** `git blame --porcelain` → the commits that wrote the blamed lines (content lines start with a tab). */
export function blameAuthors(porcelain) {
  const shas = new Set();
  for (const m of String(porcelain ?? '').matchAll(/^([0-9a-f]{40}) \d+ \d+(?: \d+)?$/gm)) shas.add(m[1]);
  return shas;
}

/**
 * True when a ship had a part in the repaired places of a file that blame does not credit it with: blame
 * cannot name who deleted a line, and names the original author of a line in a file that was moved.
 *
 * @param {{landed: string, since: string, repaired: number[][]}} input the ship's own diff of the file, the
 *   diff from the ship to the fix's parent, and the places the fix repaired there
 */
function changedOrMoved({ landed, since, repaired }) {
  const later = diffHunks(since);
  if (/^--- \/dev\/null$/m.test(landed)) {
    // It brought the whole file, so every line nobody has rewritten since is where the ship put it.
    const rewritten = (line) => later.some(([, , b, bn]) => b <= line && line < b + bn);
    return repaired.map(linesAt).some(([start, count]) => Array.from({ length: count }, (_, i) => start + i).some((line) => !rewritten(line)));
  }
  return diffHunks(landed).some(([, , start, count]) => repaired.some((place) => meet(carry([start, count], later), place)));
}

/**
 * Git-backed `repairedLineAuthors` for `detectEscapes`: the trunk commits that had a part in the code a
 * commit repaired in a file — whoever wrote it, by blame, and of `ships` also whoever changed or moved it.
 * `--first-parent` keeps authors to trunk (squash-merge) commits, the ones the ledger knows. Throws on a git
 * error; the caller then rules out none of the ships.
 */
export function gitRepairedLineAuthors(runGit) {
  const diff = (from, to, paths) => runGit([...RAW_PATHS, 'diff', '-U0', '--no-ext-diff', '--no-color', '--no-renames', from, to, '--', ...paths]);
  const byCommit = new Map();
  // One diff per commit, split by file; a new file or a path git quoted (unusual characters) gets its own call.
  const diffOf = (sha, file) => {
    if (!byCommit.has(sha)) byCommit.set(sha, splitDiffByOldPath(diff(`${sha}^`, sha, [])));
    return byCommit.get(sha).get(file) ?? diff(`${sha}^`, sha, [file]);
  };
  return (commit, file, ships = []) => {
    const repaired = diffHunks(diffOf(commit.sha, file)).map(([start, count]) => [start, count]);
    if (!repaired.length) return new Set();
    const lines = repaired.map(linesAt).flatMap(([start, count]) => ['-L', `${start},+${count}`]);
    const authors = blameAuthors(runGit(['blame', '--porcelain', '--first-parent', ...lines, `${commit.sha}^`, '--', file]));
    if (!authors.size) return authors;
    for (const { sha } of ships) {
      if (authors.has(sha)) continue;
      if (changedOrMoved({ landed: diffOf(sha, file), since: diff(sha, `${commit.sha}^`, [file]), repaired })) authors.add(sha);
    }
    return authors;
  };
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** Version 1 answers named only who wrote the deleted lines. */
const BLAME_CACHE_VERSION = 2;

/** A remembered answer holds only while it was given about every ship that is asked about now. */
const answersFor = (saved, ships) =>
  Array.isArray(saved?.authors) && saved.authors.length > 0 && saved.authors.every((a) => COMMIT_SHA.test(a)) &&
  Array.isArray(saved.ships) && ships.every(({ sha }) => saved.ships.includes(sha));

/** Fix sha → file → { authors, ships asked about }, as earlier runs found them. Only a shortcut: missing or damaged means empty. */
function readBlameCache(path, { readFn = readFileSync } = {}) {
  try {
    const raw = JSON.parse(String(readFn(path, 'utf-8')));
    return raw?.version === BLAME_CACHE_VERSION && raw.commits && typeof raw.commits === 'object' ? raw.commits : {};
  } catch {
    return {};
  }
}

/**
 * `gitRepairedLineAuthors`, remembered in the file at `path`. Who wrote the lines a commit repaired never
 * changes, yet every ship step asked git again for each fix in the scan window: 47 diffs and 261 blames,
 * which took 3 to 12 minutes on a loaded machine. Each answer is saved as it arrives, so a run
 * that is cut off still helps the next one. Not saved, and so asked for again: a call that failed, an
 * answer that names nobody, and anything from a shallow clone, where blame stops at the wrong commit.
 *
 * Whoever can edit this file can hide an escape, as with the ledger and the store next to it.
 */
export function rememberedLineAuthors({ runGit, commits, path, io }) {
  const authorsOf = gitRepairedLineAuthors(runGit);
  const known = readBlameCache(path, io);
  let complete = null;
  const remember = (sha, file, answer) => {
    try {
      complete ??= runGit(['rev-parse', '--is-shallow-repository']).trim() === 'false';
      if (!complete) return;
      // Read again: another session may have saved its answers. Commits the scan has left behind are dropped.
      const saved = readBlameCache(path, io);
      saved[sha] = { ...saved[sha], [file]: answer };
      const kept = commits.filter((c) => saved[c.sha]).map((c) => [c.sha, saved[c.sha]]);
      writeJsonAtomicSync(path, { version: BLAME_CACHE_VERSION, commits: Object.fromEntries(kept) });
    } catch {
      // The next run asks git again.
    }
  };
  return (commit, file, ships = []) => {
    const saved = known[commit.sha]?.[file];
    if (answersFor(saved, ships)) return new Set(saved.authors);
    const authors = authorsOf(commit, file, ships);
    if (authors.size) remember(commit.sha, file, { authors: [...authors], ships: ships.map(({ sha }) => sha) });
    return authors;
  };
}

/** The commits that had a part in the code a fix repaired in one file, or null: git failed or named nobody. */
function knownAuthors({ file, commit, ships, repairedLineAuthors }) {
  try {
    const authors = repairedLineAuthors(commit, file, ships);
    return authors?.size ? authors : null;
  } catch {
    return null;
  }
}

/** Whether a fix changed code in this file, rather than only adding to it. */
const repairs = (commit, file) => (commit.shrunk ?? []).includes(file);

/** Ignored unconditionally, or listed in `ignore_add_only_paths` when the commit only added lines. */
const isIgnoredEscapeFile = (esc, commit, file) =>
  matchesAny(esc.ignorePaths, file) ||
  (matchesAny(esc.ignoreAddOnlyPaths ?? [], file) && !repairs(commit, file));

/** The auto-approved ships that worked on a file within the window before `commit`. */
const shipsBefore = ({ file, commit, autoCommits, windowMs }) =>
  autoCommits.filter((a) => a.sha !== commit.sha && a.files.includes(file) && isWithinWindow(a, commit, windowMs));

/** Who a fix repaired in one file. When history does not say, everyone it could be — never nobody. */
function suspectsFor({ file, commit, previous, ships, bySha, repairedLineAuthors }) {
  const addedOnly = !repairs(commit, file);
  if (!repairedLineAuthors || (addedOnly && !ships.length)) return [previous];
  const authors = knownAuthors({ file, commit, ships, repairedLineAuthors });
  if (!authors) return [previous, ...ships];
  return [...(addedOnly ? [previous] : []), ...[...authors].map((sha) => bySha.get(sha)).filter(Boolean)];
}

/**
 * True when history says the ship an escape blames has no part in the code its fix repaired. Files the
 * policy ignores do not count, as in `detectEscapes`. Kept as an escape: one whose ship or fix the scan (or
 * a shallow clone) does not reach, and one with a single file for which the answer is not known.
 */
function blamesWrongShip({ escape, commits, ledger, policy, repairedLineAuthors }) {
  const commit = commits.find((c) => c.sha === escape.fix_sha);
  if (!commit || !escape.files?.length) return false;
  const autoCommits = autoApprovedCommits(commits, ledger);
  const windowMs = policy.escape.windowDays * DAY_MS;
  return escape.files.every((file) => {
    if (isIgnoredEscapeFile(policy.escape, commit, file)) return true;
    const ships = shipsBefore({ file, commit, autoCommits, windowMs });
    if (!repairs(commit, file) || !ships.some((s) => s.sha === escape.auto_sha)) return false;
    const authors = knownAuthors({ file, commit, ships, repairedLineAuthors });
    return authors !== null && !authors.has(escape.auto_sha);
  });
}

const autoApprovedCommits = (commits, ledger) => {
  const auto = indexAutoApprovedShips(ledger);
  return (commits ?? []).filter((c) => auto.has(c.sha));
};

/** True when `earlier` landed before `commit`, no longer than the window ago. */
function isWithinWindow(earlier, commit, windowMs) {
  const age = Date.parse(commit.at) - Date.parse(earlier.at);
  return age >= 0 && age <= windowMs;
}

/** True when an auto-approved ship landed within the window before `commit` (blame is only worth it then). */
const autoShipWithinWindow = (commit, autoCommits, windowMs) =>
  autoCommits.some((a) => a.sha !== commit.sha && isWithinWindow(a, commit, windowMs));

/**
 * @param {{commits: ReturnType<typeof parseTrustLog>, ledger: object[], policy: object,
 *          repairedLineAuthors?: (commit: object, file: string, ships: object[]) => Set<string>}} input
 *   `repairedLineAuthors` (see `gitRepairedLineAuthors`) enables line attribution; without it every
 *   file is attributed to its previous toucher.
 * @returns {Array<{id:string, auto_sha:string, auto_pr:number|null, fix_sha:string, fix_subject:string, fixed_at:string, files:string[], areas:string[]}>}
 */
export function detectEscapes({ commits, ledger, policy, repairedLineAuthors }) {
  const esc = policy?.escape;
  if (!esc) return [];
  const auto = indexAutoApprovedShips(ledger);
  const windowMs = esc.windowDays * DAY_MS;
  const notDefect = esc.notDefect ?? new Map();
  const bySha = new Map((commits ?? []).map((c) => [c.sha, { sha: c.sha, at: c.at }]));
  const autoCommits = autoApprovedCommits(commits, ledger);
  const lastToucher = new Map();
  const found = new Map();
  for (const c of commits ?? []) {
    if (esc.fixSubject.test(c.subject) && !notDefect.has(c.sha.toLowerCase()) && autoShipWithinWindow(c, autoCommits, windowMs)) {
      for (const file of c.files) {
        if (isIgnoredEscapeFile(esc, c, file)) continue;
        const ships = shipsBefore({ file, commit: c, autoCommits, windowMs });
        for (const suspect of suspectsFor({ file, commit: c, previous: lastToucher.get(file), ships, bySha, repairedLineAuthors })) {
          recordEscapeIfWithinWindow({ file, commit: c, suspect, auto, windowMs, found, guardPaths: esc.guardPaths });
        }
      }
    }
    for (const file of c.files) lastToucher.set(file, { sha: c.sha, at: c.at });
  }
  for (const e of found.values()) e.areas = [...new Set(e.files.map(areaOf).filter(Boolean))].sort();
  return [...found.values()];
}

export function readTrustStore(path, { existsFn = existsSync, readFn = readFileSync } = {}) {
  if (!existsFn(path)) return { version: 1, escapes: [], preventions: [] };
  const raw = JSON.parse(String(readFn(path, 'utf-8')));
  return {
    version: 1,
    escapes: Array.isArray(raw?.escapes) ? raw.escapes : [],
    preventions: Array.isArray(raw?.preventions) ? raw.preventions : [],
  };
}

/**
 * Store ∪ live escapes (by id). Pure — the caller decides whether to persist. A stored escape
 * recorded before `fix_guards` existed takes it from the live scan, so it can resolve on its own.
 * One that `isMisattributed` says blames the wrong ship is marked, so it stays judged after its fix has
 * left the scan window; one the live scan finds again loses the mark.
 */
export function mergeEscapes(store, live, isMisattributed = () => false) {
  const liveById = new Map((live ?? []).map((e) => [e.id, e]));
  const known = new Set(store.escapes.map((e) => e.id));
  const added = (live ?? []).filter((e) => !known.has(e.id));
  const rejudged = [];
  const escapes = store.escapes.map((stored) => {
    const found = liveById.get(stored.id);
    const e = stored.fix_guards === undefined && found?.fix_guards ? { ...stored, fix_guards: found.fix_guards } : stored;
    const misattributed = !found && (e.misattributed === true || isMisattributed(e));
    if (misattributed === (e.misattributed === true)) return e;
    const judged = { ...e, misattributed };
    rejudged.push(judged);
    return judged;
  });
  return { store: { ...store, escapes: [...escapes, ...added] }, added, rejudged };
}

/**
 * An escape whose fix grew its own guard (a test, hook or audit in `escape.guard_paths`) is
 * prevented by that fix — the same evidence `prevent` accepts ("changed by the fix or after"), read
 * from trunk history, so no one self-reports it. Only a fix that landed without a guard keeps the
 * area demoted: the automated review is known to have missed there, and nothing yet plugs the hole.
 *
 * A stored escape whose fix commit the trunk policy rules not a defect (`escape.not_defect`) is
 * `reclassified`: kept in the store for the record, but neither an escape (rate) nor a demotion. The
 * same goes for a `misattributed` one (see `mergeEscapes`).
 *
 * @param {object} store
 * @param {object} [policy] compiled approval policy (its `escape.notDefect`)
 * @returns {{escapes: object[], unresolved: object[], demotedAreas: string[], reclassified: object[], misattributed: object[]}}
 */
export function trustState(store, policy) {
  const notDefect = policy?.escape?.notDefect ?? new Map();
  const reclassified = store.escapes.filter((e) => notDefect.has(String(e.fix_sha ?? '').toLowerCase()));
  const misattributed = store.escapes.filter((e) => e.misattributed === true && !reclassified.includes(e));
  const escapes = store.escapes.filter((e) => !reclassified.includes(e) && !misattributed.includes(e));
  const prevented = new Set(store.preventions.map((p) => p.escape_id));
  for (const e of escapes) if (e.fix_guards?.length) prevented.add(e.id);
  const unresolved = escapes.filter((e) => !prevented.has(e.id));
  const demotedAreas = [...new Set(unresolved.flatMap((e) => e.areas ?? []))].sort();
  return { escapes, unresolved, demotedAreas, reclassified, misattributed };
}

/** Areas of this diff that are demoted, with the escape that demoted each. */
export function demotionsFor(areas, state) {
  const out = [];
  for (const area of areas ?? []) {
    const by = state.unresolved.find((e) => (e.areas ?? []).includes(area));
    if (by) out.push({ area, escape: by.id });
  }
  return out;
}

/**
 * A prevention counts only when the guard is on the trunk and changed by the fix or after it —
 * a guard that predates the escape evidently did not catch it.
 *
 * @param {{escape: object, guardPath: string, policy: object, baseBranch: string, runGit: (args: string[]) => string}} input
 * @returns {{ok: true, guard_sha: string} | {ok: false, error: string}}
 */
export function verifyPreventionGuard({ escape, guardPath, policy, baseBranch, runGit }) {
  const guard = String(guardPath ?? '').replace(/^\.\//, '');
  if (!guard) return { ok: false, error: '--guard is required' };
  if (!matchesAny(policy.escape.guardPaths, guard)) {
    return { ok: false, error: `${guard} is not a guard location (escape.guard_paths in the approval policy)` };
  }
  const trunk = `origin/${baseBranch}`;
  try {
    runGit(['cat-file', '-e', `${trunk}:${guard}`]);
  } catch {
    return { ok: false, error: `${guard} is not on ${trunk} — land the guard first, then register it` };
  }
  let sha = '';
  try {
    sha = String(runGit(['log', '-1', '--format=%H', `${escape.fix_sha}^..${trunk}`, '--', guard])).trim();
  } catch (e) {
    return { ok: false, error: `could not read ${guard} history: ${e?.message ?? e}` };
  }
  if (!sha) return { ok: false, error: `${guard} has not changed since the fix ${escape.fix_sha.slice(0, 12)} — it cannot be what prevents a recurrence` };
  return { ok: true, guard_sha: sha };
}

/** Ledger → approval counts. Rows written before this mechanism have no `approval` field. */
export function approvalCounts(ledger) {
  const counts = { auto: 0, human: 0, unrecorded: 0 };
  for (const row of ledger ?? []) {
    if (row?.approval === 'auto') counts.auto += 1;
    else if (row?.approval === 'human') counts.human += 1;
    else counts.unrecorded += 1;
  }
  return counts;
}

export function formatTrustStatus({ counts, state, added = [] }) {
  const escapedShips = new Set(state.escapes.map((e) => e.auto_sha || e.id)).size;
  const rate = counts.auto
    ? `${((escapedShips / counts.auto) * 100).toFixed(1)}%`
    : 'n/a (no auto-approved ships yet)';
  const shipSummary = counts.auto ? ` (${escapedShips}/${counts.auto} auto ships)` : '';
  const lines = [
    `Approvals: auto ${counts.auto} / human ${counts.human} (${counts.unrecorded} ledger rows record no approval)`,
    `Escapes: ${state.escapes.length} total${shipSummary}, ${state.unresolved.length} unresolved — escape rate ${rate}`,
    `Demoted areas (human approval until a guard is registered): ${state.demotedAreas.length ? state.demotedAreas.join(', ') : 'none'}`,
  ];
  if (state.reclassified?.length) {
    lines.push(`Not a defect (escape.not_defect in the trunk policy, a human ruling): ${state.reclassified.map((e) => e.id).join(', ')}`);
  }
  if (state.misattributed?.length) {
    lines.push(`Not that ship's defect (it had no part in the code the fix repaired): ${state.misattributed.map((e) => e.id).join(', ')}`);
  }
  for (const e of state.unresolved) {
    lines.push(`  - ${e.id}: auto PR ${e.auto_pr ?? '?'} → "${e.fix_subject}" [${(e.areas ?? []).join(', ')}]`);
    lines.push(`    restore: node .claude/scripts/approval-trust.mjs prevent --escape ${e.id} --guard <test|hook|audit path> --note "<what it catches>"`);
  }
  if (added.length) lines.push(`New escapes recorded this run: ${added.map((e) => e.id).join(', ')}`);
  return lines.join('\n');
}

/**
 * One call for consumers: trunk log → live escapes → merged with the store → state.
 * Throws when the trunk or store cannot be read; the ship gate turns that into "human approval".
 */
export function loadTrust({ projectDir, baseBranch, ledger, policy, runGit, storePath = trustStorePath(projectDir), io }) {
  const commits = parseTrustLog(runGit(trustLogArgs(baseBranch, policy.escape.scanDepth)));
  const repairedLineAuthors = rememberedLineAuthors({ runGit, commits, path: join(dirname(storePath), BLAME_CACHE_FILENAME), io });
  const live = detectEscapes({ commits, ledger, policy, repairedLineAuthors });
  const isMisattributed = (escape) => blamesWrongShip({ escape, commits, ledger, policy, repairedLineAuthors });
  const { store, added, rejudged } = mergeEscapes(readTrustStore(storePath, io), live, isMisattributed);
  return { store, added, rejudged, state: trustState(store, policy), storePath };
}

export function saveTrustStore(path, store) {
  writeJsonAtomicSync(path, store);
}

/**
 * The ship gate's auto-approval verdict (pure). Every "no" names what a human must decide instead,
 * so the Panel shows why this ship needs them — not just that it does.
 *
 * @param {{risk: {tier:string, reasons:object[], areas:string[]}, qualityLabel: string|null,
 *          policy: object|null, trust: {state?: object, error?: string}}} input
 * @returns {{auto: boolean, tier: string, why: string, demotions: object[]}}
 */
/** T2 one-way doors always need a human — nothing else to check. */
function checkOneWayDoor(tier, risk, no) {
  if (tier !== 'T2') return null;
  return no(`T2 one-way door — ${(risk?.reasons ?? []).map((r) => r.detail).join('; ')}`);
}

/** The tier's required independent review label must be present on the PROOF ledger row. */
function checkReviewLabel(tier, qualityLabel, policy, no) {
  const accepted = policy?.ship?.reviewLabels?.[tier];
  if (accepted?.has(qualityLabel)) return null;
  return no(`${tier} needs an independent review label (${[...(accepted ?? [])].join(' | ')}); PROOF has ${qualityLabel ?? 'none'}`);
}

/** Areas touched by this diff must not currently be demoted by an unresolved escape. */
function checkDemotedAreas(risk, trust, no) {
  if (!trust?.state) return no(`escape history unreadable (${trust?.error ?? 'unknown'}) — cannot rule out a demoted area`);
  const demotions = demotionsFor(risk.areas, trust.state);
  if (!demotions.length) return null;
  return no(`demoted area(s) after an escape: ${demotions.map((d) => `${d.area} (${d.escape})`).join(', ')}`, demotions);
}

export function assessAutoApproval({ risk, qualityLabel, policy, trust }) {
  const tier = risk?.tier ?? 'T2';
  const no = (why, demotions = []) => ({ auto: false, tier, why, demotions });
  const denial =
    checkOneWayDoor(tier, risk, no) ?? checkReviewLabel(tier, qualityLabel, policy, no) ?? checkDemotedAreas(risk, trust, no);
  if (denial) return denial;
  return { auto: true, tier, why: `${tier} ${(risk.reasons ?? []).map((r) => r.code).join('+')}, label ${qualityLabel}, no demoted area`, demotions: [] };
}
