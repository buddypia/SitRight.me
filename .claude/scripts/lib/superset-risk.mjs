/**
 * superset-risk.mjs — Multi-worktree superset risk detection with hunk-level disambiguation for hub files.
 *
 * Phase 1 keeps the original 2-git-call contract (`diff --name-only` + `log --name-only`).
 * Phase 2 runs only when the filename intersection includes a path matching `ignoreDisjointPaths`
 * (e.g. `AGENTS.md`, `.gitignore`), comparing `-U0` unified diff hunks in a shared base coordinate
 * system so disjoint edits to different sections no longer raise false warnings while same-line /
 * nearby / identical / binary / add / delete / rename / unprojectable edits keep warning.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withoutInheritedRepository } from '../../../.cli/lib/utils.mjs';

export const SUPERSET_MAX_FILES = 5;
export const SUPERSET_MAX_SUBJECT = 80;
export const SUPERSET_HUNK_MARGIN = 3;

export const DEFAULT_SUPERSET_IGNORE_DISJOINT_PATHS = Object.freeze([
  '^(AGENTS|CLAUDE|README|CHANGELOG)\\.md$',
  '^\\.gitignore$',
]);

const CONSERVATIVE_HEADER_RE =
  /^(Binary files |GIT binary patch$|new file mode |deleted file mode |rename from |copy from )/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_HEADER_RE = /^diff --git a\/(.+) b\/(.+)$/;

const splitNonEmptyLines = (s) =>
  String(s)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

function defaultGit(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: opts.cwd,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...withoutInheritedRepository(), LANGUAGE: 'en' },
  }).trim();
}

function parseNameOnlyLog(logOutput) {
  const blocks = [];
  for (const raw of String(logOutput).split('\0')) {
    const lines = splitNonEmptyLines(raw);
    if (lines.length === 0) continue;
    blocks.push({ fields: lines[0].split('\t'), files: lines.slice(1) });
  }
  return blocks;
}

function truncateSubject(subject) {
  return subject.length > SUPERSET_MAX_SUBJECT
    ? subject.slice(0, SUPERSET_MAX_SUBJECT) + '…'
    : subject;
}

function myChangedFiles(absWtPath, baseBranch, gitFn, tip = 'HEAD') {
  return splitNonEmptyLines(
    gitFn(['diff', '--name-only', `origin/${baseBranch}...${tip}`], { cwd: absWtPath }),
  );
}

/**
 * `superset_check_local_branches` in create-pr/config.json (default true). Only an explicit `false`
 * turns the unpushed-local-branch check off; the trunk-side check always runs.
 */
export function localBranchSupersetCheckEnabled(cfg) {
  return cfg?.superset_check_local_branches !== false;
}

function compilePatterns(patterns) {
  const compiled = [];
  for (const p of patterns) {
    if (typeof p !== 'string' || !p) continue;
    try {
      compiled.push(new RegExp(p));
    } catch {
      // Fail-open: ignore malformed patterns rather than breaking ship or pre-ship checks.
    }
  }
  return compiled;
}

/**
 * `superset_ignore_disjoint_paths` in create-pr/config.json.
 * - Omitted / non-array: defaults to `DEFAULT_SUPERSET_IGNORE_DISJOINT_PATHS`.
 * - Explicit array (including `[]`): overrides the defaults (`[]` disables hunk filtering).
 */
export function resolveSupersetIgnoreDisjointPaths(cfg) {
  const raw = Array.isArray(cfg?.superset_ignore_disjoint_paths)
    ? cfg.superset_ignore_disjoint_paths
    : DEFAULT_SUPERSET_IGNORE_DISJOINT_PATHS;
  return compilePatterns(raw);
}

/** Loads superset settings from `<projectDir>/.claude/skills/create-pr/config.json` (fail-open). */
export function loadCreatePrSupersetConfig(projectDir) {
  const cfgPath = join(projectDir, '.claude', 'skills', 'create-pr', 'config.json');
  let cfg = {};
  try {
    if (existsSync(cfgPath)) cfg = JSON.parse(readFileSync(cfgPath, 'utf-8'));
  } catch {
    cfg = {};
  }
  return {
    checkLocalBranches: localBranchSupersetCheckEnabled(cfg),
    ignoreDisjointPaths: resolveSupersetIgnoreDisjointPaths(cfg),
  };
}

const matchesDisjointPolicy = (file, patterns) => patterns.some((re) => re.test(file));

function headerPathOf(headerLines) {
  for (const line of headerLines) {
    if (line.startsWith('--- a/')) return line.slice('--- a/'.length);
  }
  for (const line of headerLines) {
    if (line.startsWith('+++ b/')) return line.slice('+++ b/'.length);
  }
  const m = DIFF_HEADER_RE.exec(headerLines[0] ?? '');
  return m ? m[2] : null;
}

function parseHunkLine(line) {
  const m = HUNK_HEADER_RE.exec(line);
  if (!m) return null;
  const oldStart = Number(m[1]);
  const oldCount = m[2] === undefined ? 1 : Number(m[2]);
  const newStart = Number(m[3]);
  const newCount = m[4] === undefined ? 1 : Number(m[4]);
  const end = oldCount === 0 ? oldStart : oldStart + oldCount - 1;
  return { start: oldStart, end, oldStart, oldCount, newStart, newCount };
}

function splitHeaderAndBody(blockLines) {
  const firstHunk = blockLines.findIndex((line) => line.startsWith('@@ '));
  return firstHunk === -1
    ? { headerLines: blockLines, hunkLines: [] }
    : { headerLines: blockLines.slice(0, firstHunk), hunkLines: blockLines.slice(firstHunk) };
}

function parseFileDiffBlock(rawBlock) {
  const lines = rawBlock.split('\n');
  const { headerLines, hunkLines } = splitHeaderAndBody(lines);
  const path = headerPathOf(headerLines);
  if (!path) return null;
  const isConservativeHeader = headerLines.some((line) => CONSERVATIVE_HEADER_RE.test(line));
  const hunks = hunkLines.map(parseHunkLine).filter(Boolean);
  return { path, entry: { conservative: isConservativeHeader || hunks.length === 0, hunks } };
}

/**
 * Parses a `-U0 --no-renames` unified diff into per-file base-coordinate hunk ranges.
 * Binary/add/delete/rename/copy/hunkless entries are flagged `conservative: true`.
 */
export function parseDiffHunksByFile(diffText) {
  const map = new Map();
  const text = String(diffText ?? '');
  if (!text) return map;
  const blocks = text.split(/(?=^diff --git )/m).filter((b) => b.startsWith('diff --git '));
  for (const block of blocks) {
    const parsed = parseFileDiffBlock(block);
    if (parsed) map.set(parsed.path, parsed.entry);
  }
  return map;
}

/** True when two parsed file hunk entries overlap within `margin` lines (or either is conservative). */
export function hunksOverlap(aEntry, bEntry, margin = SUPERSET_HUNK_MARGIN) {
  if (aEntry?.conservative || bEntry?.conservative) return true;
  const aHunks = aEntry?.hunks ?? [];
  const bHunks = bEntry?.hunks ?? [];
  if (aHunks.length === 0 || bHunks.length === 0) return false;
  return aHunks.some((a) =>
    bHunks.some((b) => a.start - margin <= b.end && b.start - margin <= a.end),
  );
}

function betweenHitsHunk(b, r) {
  if (b.oldCount === 0) return b.oldStart >= r.start && b.oldStart <= r.end;
  return b.start <= r.end && r.start <= b.end;
}

function betweenPrecedesHunk(b, r) {
  return b.oldCount === 0 ? b.oldStart < r.start : b.end < r.start;
}

/**
 * Projects `hunks` from an older base coordinate system across `betweenEntry` (`olderBase..newerBase`)
 * into the newer base coordinate system. Returns `conservative: true` if any intermediate hunk hits one.
 */
export function projectHunksForward(hunks, betweenEntry) {
  if (betweenEntry?.conservative) return { conservative: true, hunks: [] };
  const betweenHunks = betweenEntry?.hunks ?? [];
  if (betweenHunks.length === 0) return { conservative: false, hunks };
  const projected = [];
  for (const r of hunks) {
    let delta = 0;
    for (const b of betweenHunks) {
      if (betweenHitsHunk(b, r)) return { conservative: true, hunks: [] };
      if (betweenPrecedesHunk(b, r)) delta += b.newCount - b.oldCount;
    }
    projected.push({ ...r, start: r.start + delta, end: r.end + delta });
  }
  return { conservative: false, hunks: projected };
}

function diffHunksFor(absWtPath, range, files, gitFn) {
  const out = gitFn(['-c', 'core.quotePath=false', 'diff', '-U0', '--no-renames', range, '--', ...files], {
    cwd: absWtPath,
  });
  return parseDiffHunksByFile(out);
}

function isCommitAncestor(absWtPath, older, newer, gitFn) {
  try {
    gitFn(['merge-base', '--is-ancestor', older, newer], { cwd: absWtPath });
    return true;
  } catch {
    return false;
  }
}

function collectCandidateFiles(overlaps, ignoreDisjointPaths) {
  if (!ignoreDisjointPaths?.length) return [];
  const candidates = new Set();
  for (const overlap of overlaps) {
    for (const file of overlap.files) {
      if (matchesDisjointPolicy(file, ignoreDisjointPaths)) candidates.add(file);
    }
  }
  return [...candidates];
}

function filterExternalDisjoint(overlaps, absWtPath, baseBranch, gitFn, ignoreDisjointPaths) {
  const candidateFiles = collectCandidateFiles(overlaps, ignoreDisjointPaths);
  if (candidateFiles.length === 0) {
    return overlaps.map((o) => ({ ...o, files: o.files.slice(0, SUPERSET_MAX_FILES) }));
  }
  try {
    const myMap = diffHunksFor(absWtPath, `origin/${baseBranch}...HEAD`, candidateFiles, gitFn);
    const trunkMap = diffHunksFor(absWtPath, `HEAD...origin/${baseBranch}`, candidateFiles, gitFn);
    const disjoint = new Set();
    for (const file of candidateFiles) {
      const myEntry = myMap.get(file) ?? { conservative: true, hunks: [] };
      const trunkEntry = trunkMap.get(file) ?? { conservative: false, hunks: [] };
      if (!hunksOverlap(myEntry, trunkEntry)) disjoint.add(file);
    }
    return overlaps
      .map((o) => ({ ...o, files: o.files.filter((f) => !disjoint.has(f)).slice(0, SUPERSET_MAX_FILES) }))
      .filter((o) => o.files.length > 0);
  } catch {
    return overlaps;
  }
}

function entriesOverlapAcrossBases({ absWtPath, myBase, otherBase, myEntry, otherEntry, file, gitFn }) {
  if (myEntry?.conservative || otherEntry?.conservative) return true;
  if (myBase === otherBase) return hunksOverlap(myEntry, otherEntry);
  if (isCommitAncestor(absWtPath, myBase, otherBase, gitFn)) {
    const between = diffHunksFor(absWtPath, `${myBase}..${otherBase}`, [file], gitFn);
    return hunksOverlap(projectHunksForward(myEntry.hunks, between.get(file)), otherEntry);
  }
  if (isCommitAncestor(absWtPath, otherBase, myBase, gitFn)) {
    const between = diffHunksFor(absWtPath, `${otherBase}..${myBase}`, [file], gitFn);
    return hunksOverlap(myEntry, projectHunksForward(otherEntry.hunks, between.get(file)));
  }
  return true;
}

function branchDisjointFiles({ absWtPath, baseBranch, branch, files, myBase, myMap, gitFn }) {
  const disjoint = new Set();
  try {
    const otherBase = gitFn(['merge-base', `origin/${baseBranch}`, branch], { cwd: absWtPath }).trim();
    const otherMap = diffHunksFor(absWtPath, `origin/${baseBranch}...${branch}`, files, gitFn);
    for (const file of files) {
      const myEntry = myMap.get(file) ?? { conservative: true, hunks: [] };
      const otherEntry = otherMap.get(file) ?? { conservative: false, hunks: [] };
      const overlaps = entriesOverlapAcrossBases({
        absWtPath,
        myBase,
        otherBase,
        myEntry,
        otherEntry,
        file,
        gitFn,
      });
      if (!overlaps) disjoint.add(file);
    }
  } catch {
    return new Set();
  }
  return disjoint;
}

function groupBranchCandidates(overlaps, ignoreDisjointPaths) {
  const byBranch = new Map();
  for (const overlap of overlaps) {
    for (const file of overlap.files) {
      if (!matchesDisjointPolicy(file, ignoreDisjointPaths)) continue;
      if (!byBranch.has(overlap.branch)) byBranch.set(overlap.branch, new Set());
      byBranch.get(overlap.branch).add(file);
    }
  }
  return byBranch;
}

function filterLocalDisjoint(overlaps, absWtPath, baseBranch, gitFn, ignoreDisjointPaths) {
  const candidateFiles = collectCandidateFiles(overlaps, ignoreDisjointPaths);
  if (candidateFiles.length === 0) {
    return overlaps.map((o) => ({ ...o, files: o.files.slice(0, SUPERSET_MAX_FILES) }));
  }
  try {
    const myBase = gitFn(['merge-base', `origin/${baseBranch}`, 'HEAD'], { cwd: absWtPath }).trim();
    const myMap = diffHunksFor(absWtPath, `origin/${baseBranch}...HEAD`, candidateFiles, gitFn);
    const byBranch = groupBranchCandidates(overlaps, ignoreDisjointPaths);
    const disjointByBranch = new Map();
    for (const [branch, fileSet] of byBranch) {
      disjointByBranch.set(
        branch,
        branchDisjointFiles({ absWtPath, baseBranch, branch, files: [...fileSet], myBase, myMap, gitFn }),
      );
    }
    return overlaps
      .map((o) => {
        const drop = disjointByBranch.get(o.branch);
        const files = drop?.size ? o.files.filter((f) => !drop.has(f)) : o.files;
        return { ...o, files: files.slice(0, SUPERSET_MAX_FILES) };
      })
      .filter((o) => o.files.length > 0);
  } catch {
    return overlaps;
  }
}

/**
 * Detects whether recently landed commits on origin/<baseBranch> touched the same files.
 * Only commits HEAD does not already contain count: a merge the branch was cut after is its
 * base, not something it could supersede.
 */
export function detectExternalSupersetRisk(absWtPath, baseBranch, gitFn = defaultGit, opts = {}) {
  try {
    const myFiles = myChangedFiles(absWtPath, baseBranch, gitFn);
    if (myFiles.length === 0) return null;

    const blocks = parseNameOnlyLog(
      gitFn(
        [
          'log',
          `HEAD..origin/${baseBranch}`,
          '--since=24.hours.ago',
          '--name-only',
          '--format=%x00%H%x09%s',
        ],
        { cwd: absWtPath },
      ),
    );
    if (blocks.length === 0) return null;

    const myFileSet = new Set(myFiles);
    const rawOverlaps = [];
    for (const { fields, files } of blocks) {
      const [sha, ...subjectParts] = fields;
      const subject = subjectParts.join('\t');
      if (!sha || !subject) continue;
      const intersection = files.filter((f) => myFileSet.has(f));
      if (intersection.length > 0) {
        rawOverlaps.push({
          sha: sha.slice(0, 7),
          subject: truncateSubject(subject),
          files: intersection,
        });
      }
    }
    if (rawOverlaps.length === 0) return null;
    const patterns = opts.ignoreDisjointPaths ?? resolveSupersetIgnoreDisjointPaths();
    const filtered = filterExternalDisjoint(rawOverlaps, absWtPath, baseBranch, gitFn, patterns);
    return filtered.length > 0 ? filtered : null;
  } catch {
    return null;
  }
}

/**
 * Detects whether unpushed local branches touched the same files.
 */
export function detectLocalBranchSupersetRisk(absWtPath, baseBranch, gitFn = defaultGit, opts = {}) {
  try {
    const myFiles = myChangedFiles(absWtPath, baseBranch, gitFn);
    if (myFiles.length === 0) return null;

    const blocks = parseNameOnlyLog(
      gitFn(
        [
          'log',
          '--branches',
          '--not',
          `origin/${baseBranch}`,
          'HEAD',
          '--source',
          '--name-only',
          '--format=%x00%S%x09%H%x09%s',
        ],
        { cwd: absWtPath },
      ),
    );
    if (blocks.length === 0) return null;

    const myFileSet = new Set(myFiles);
    const rawOverlaps = [];
    for (const { fields, files } of blocks) {
      const [branch, sha, ...subjectParts] = fields;
      const subject = subjectParts.join('\t');
      if (!branch || !sha || !subject) continue;
      const intersection = files.filter((f) => myFileSet.has(f));
      if (intersection.length > 0) {
        rawOverlaps.push({
          branch,
          sha: sha.slice(0, 7),
          subject: truncateSubject(subject),
          files: intersection,
        });
      }
    }
    if (rawOverlaps.length === 0) return null;
    const patterns = opts.ignoreDisjointPaths ?? resolveSupersetIgnoreDisjointPaths();
    const filtered = filterLocalDisjoint(rawOverlaps, absWtPath, baseBranch, gitFn, patterns);
    return filtered.length > 0 ? filtered : null;
  } catch {
    return null;
  }
}

export function formatSupersetWarning(overlaps, baseBranch) {
  if (!overlaps || overlaps.length === 0) return null;
  const lines = overlaps
    .map((o) => `  ${o.sha} ${o.subject} (${o.files.join(', ')})`)
    .join('\n');
  return `multi-worktree superset risk: ${overlaps.length} recent 24h merge(s) on origin/${baseBranch} touched files modified in this worktree. This PR may be redundant or silently superset-absorbed — verify your intent before proceeding.\n${lines}`;
}

export function formatLocalSupersetWarning(overlaps, baseBranch) {
  if (!overlaps || overlaps.length === 0) return null;
  const branches = [...new Set(overlaps.map((o) => o.branch))];
  const lines = overlaps
    .map((o) => `  ${o.branch} ${o.sha} ${o.subject} (${o.files.join(', ')})`)
    .join('\n');
  return `multi-worktree superset risk (${branches.length} unpushed local branch(es)): ${overlaps.length} local commit(s) not yet on origin/${baseBranch} touched the same files as this worktree. Merging this PR may silently absorb or conflict with that work — decide whether to reconcile with the worktree owner before proceeding.\n${lines}`;
}

/**
 * Ship-time / pre-ship superset warnings: trunk-side (always) + unpushed local branches (opt-out via config).
 */
export function collectSupersetWarnings(
  absWtPath,
  baseBranch,
  { checkLocalBranches = true, ignoreDisjointPaths, gitFn = defaultGit } = {},
) {
  const opts = { ignoreDisjointPaths };
  const warnings = [
    formatSupersetWarning(detectExternalSupersetRisk(absWtPath, baseBranch, gitFn, opts), baseBranch),
  ];
  if (checkLocalBranches) {
    warnings.push(
      formatLocalSupersetWarning(
        detectLocalBranchSupersetRisk(absWtPath, baseBranch, gitFn, opts),
        baseBranch,
      ),
    );
  }
  return warnings.filter(Boolean);
}
