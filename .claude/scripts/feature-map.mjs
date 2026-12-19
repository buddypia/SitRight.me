#!/usr/bin/env node
/**
 * feature-map — derive docs/features/**\/index.md from each feature's CONTEXT.json, gate drift, and
 * build the page a person reviews.
 *
 *   node .claude/scripts/feature-map.mjs build [--root <dir>] [--feature <id>] [--json]
 *   node .claude/scripts/feature-map.mjs check [--root <dir>] [--feature <id>] [--json]
 *   node .claude/scripts/feature-map.mjs view  [--root <dir>] [--out <file>] [--open] [--json]
 *   node .claude/scripts/feature-map.mjs guide [--root <dir>] [--json]
 *   node .claude/scripts/feature-map.mjs record [--root <dir>] [--packet <file>] [--dry-run] [--json]
 *
 * build writes only the committed views (index.md files) and never a source. When
 * `project-config.json#feature_map.index_mode === "external"`, build skips overwriting externally
 * managed index.md files and check validates CONTEXT.json without failing on external index.md drift.
 * record is the one command that writes a source: the viewer's review packet into CONTEXT.json#ui_approval.
 * check reports source errors, warnings and drift (a committed view that differs from what build would write).
 * view writes one self-contained HTML page (flow, progress, each feature's documents) to
 * .tmp/feature-map/index.html — a build product, not committed — and shows source issues inside the
 * page instead of failing on them, so a broken CONTEXT.json can still be reviewed.
 * Exit: 0 pass · 1 error or drift · 2 usage error.
 *
 * The root defaults to the current directory, not a resolved project dir: the same file runs in
 * brief2dev (inside a worktree the worktree's own docs are the ones to check), in generated projects
 * and in transplanted repos, where no shared resolver exists. Boundary-uniform: node built-ins and
 * relative imports only (tests/unit/feature-map-boundary.test.mjs).
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { loadProject } from './lib/feature-map/model.mjs';
import { planOutputs } from './lib/feature-map/views-md.mjs';
import { collectViewData, renderViewerHtml } from './lib/feature-map/view-html.mjs';
import { readProductSources } from './lib/feature-map/sources.mjs';
import { deriveJourney } from './lib/feature-map/journey.mjs';
import { featureSteps } from './lib/feature-map/feature-steps.mjs';
import { buildGuide } from './lib/feature-map/guide.mjs';
import { stepWarnings } from './lib/feature-map/checks.mjs';
import { applyRecord, planRecord } from './lib/feature-map/record.mjs';
import { isDirectInvocation } from './lib/direct-invocation.mjs';

const COMMANDS = ['build', 'check', 'view', 'guide', 'record'];
const VIEW_OUT = '.tmp/feature-map/index.html';
const BUILD_HINT = 'node .claude/scripts/feature-map.mjs build';

class UsageError extends Error {}

/**
 * The model plus the views it plans, narrowed to one feature (and the root index) when asked.
 * A missing features directory means nothing to map: no views are planned, so build does not
 * invent docs/features in a repository that never had one.
 */
function plan(root, opts) {
  const model = loadProject(root, { featuresDir: opts.featuresDir, featureLayout: opts.featureLayout });
  const dir = model.project.featuresDir;
  const externalIndex = model.featureMap?.indexMode === 'external';
  // Product sources and step judgments only warn: check still fails on drift and errors alone.
  const sources = readProductSources(root);
  const issues = [
    ...model.issues,
    ...sources.issues.map((i) => ({ featureId: null, ...i })),
    ...stepWarnings(deriveJourney(sources, model.features)),
  ];
  let outputs = [];
  if (existsSync(join(root, dir)) || model.features.length > 0) {
    if (!externalIndex) {
      outputs = planOutputs(model);
    }
  } else {
    issues.push({
      severity: 'warning',
      code: 'FEATURES_DIR_MISSING',
      featureId: null,
      path: dir,
      message: `${dir} does not exist; nothing to map`,
    });
  }
  if (!opts.feature) return { outputs, issues, externalIndex };

  const known = new Set([
    ...model.features.map((f) => f.id),
    ...model.issues.map((i) => i.featureId).filter(Boolean),
  ]);
  if (!known.has(opts.feature)) throw new UsageError(`unknown feature: ${opts.feature}`);
  const targetFeature = model.features.find((f) => f.id === opts.feature);
  const featureIndexPath = targetFeature
    ? `${targetFeature.relDir}/index.md`
    : `${dir}/${opts.feature}/index.md`;
  const keep = new Set([`${dir}/index.md`, featureIndexPath]);
  return {
    outputs: outputs.filter((o) => keep.has(o.path)),
    issues: issues.filter((i) => i.featureId === null || i.featureId === opts.feature),
    externalIndex,
  };
}

/**
 * The committed view with CRLF read as LF. build renders LF; a checkout with core.autocrlf=true
 * holds CRLF for the same committed bytes, and that is not drift.
 */
const readCommitted = (file) => (existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null);

/** @returns {{ written: string[], unchanged: string[] }} root-relative paths */
export function runBuild(root, opts = {}) {
  const written = [];
  const unchanged = [];
  for (const { path, content } of plan(root, opts).outputs) {
    const file = join(root, path);
    if (readCommitted(file) === content) {
      unchanged.push(path);
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    written.push(path);
  }
  return { written, unchanged };
}

/** @returns {{ ok: boolean, errors: object[], warnings: object[], drift: string[] }} */
export function runCheck(root, opts = {}) {
  const { outputs, issues } = plan(root, opts);
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  const drift = outputs.filter((o) => readCommitted(join(root, o.path)) !== o.content).map((o) => o.path);
  return { ok: errors.length === 0 && drift.length === 0, errors, warnings, drift };
}

/**
 * Writes the viewer page. `--feature` does not apply: the page is the whole map, and one feature is a link inside it.
 * @returns {{ path: string, features: number, documents: number, errors: number, warnings: number }} path is absolute
 */
export function runView(root, opts = {}) {
  const model = loadProject(root, { featuresDir: opts.featuresDir, featureLayout: opts.featureLayout });
  const data = collectViewData(root, model);
  const { html } = renderViewerHtml(data);
  const path = resolve(root, opts.out ?? VIEW_OUT);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, html);
  return {
    path,
    features: model.features.length,
    documents: data.features.reduce((n, f) => n + f.docs.length, 0),
    errors: model.issues.filter((i) => i.severity === 'error').length,
    warnings: model.issues.filter((i) => i.severity === 'warning').length,
  };
}

/**
 * The "what to do now" queue: where the builder is on the journey, each feature's step, and the
 * merged guide items. Read-only.
 * @returns {{ journey: object, features: { id: string, title: string, currentStep: string|null, steps: object[] }[], items: object[] }}
 */
export function runGuide(root, opts = {}) {
  const model = loadProject(root, { featuresDir: opts.featuresDir, featureLayout: opts.featureLayout });
  const sources = readProductSources(root);
  const journey = deriveJourney(sources, model.features);
  const features = model.features.map((f) => {
    const { steps, currentId } = featureSteps(f);
    return { id: f.id, title: f.title, currentStep: currentId, steps };
  });
  const items = buildGuide({ journey, features: model.features, sources, commands: model.project.commands });
  return { journey, features, items };
}

/**
 * Writes the viewer's review packet into ui_approval, then rebuilds the views so check sees no drift.
 * Nothing is written when any item is invalid or on a dry run.
 * @param {string} root
 * @param {{ packet: unknown, dryRun?: boolean, now?: string, featuresDir?: string }} opts
 */
export function runRecord(root, opts) {
  const result = planRecord(root, opts.packet, opts);
  const dryRun = Boolean(opts.dryRun);
  if (!result.ok || dryRun) return { ...result, dryRun };
  try {
    applyRecord(root, result);
  } catch (err) {
    return { ok: false, errors: [err.message], dryRun };
  }
  return { ...result, dryRun, build: runBuild(root, opts), check: runCheck(root, opts) };
}

/**
 * Hands the page to the platform's opener and does not wait for it; a missing opener is not a failure of `view`.
 * `FEATURE_MAP_NO_OPEN=1` keeps it from launching anything (test runs, CI, headless shells).
 */
function openInBrowser(file) {
  if (process.env.FEATURE_MAP_NO_OPEN === '1') return;
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [file]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', file]]
        : ['xdg-open', [file]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => process.stderr.write(`feature-map: could not run ${command}; open ${file} yourself\n`));
  child.unref();
}

/** Which commands take each flag. A flag on a command that does not take it is a usage error, not ignored. */
const SWITCHES = { '--json': COMMANDS, '--open': ['view'], '--dry-run': ['record'] };
const VALUE_FLAGS = {
  '--root': COMMANDS,
  '--feature': ['build', 'check', 'view'],
  '--out': ['view'],
  '--packet': ['record'],
};

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) {
    throw new UsageError(command ? `unknown command: ${command}` : 'missing command');
  }
  const opts = { command, root: process.cwd(), feature: null, json: false, out: null, open: false, packet: null, dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const key = flag.slice(2);
    if (SWITCHES[flag]?.includes(command)) {
      opts[flag === '--dry-run' ? 'dryRun' : key] = true;
      continue;
    }
    if (!VALUE_FLAGS[flag]?.includes(command)) throw new UsageError(`unknown flag: ${flag}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    opts[key] = flag === '--root' ? resolve(value) : value;
  }
  return opts;
}

const issueLine = (i) => `  ${i.severity.padEnd(7)} ${i.code}  ${i.featureId ?? '-'}  ${i.path}  ${i.message}`;

function buildCommand(opts) {
  const result = runBuild(opts.root, opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`feature-map build: wrote ${result.written.length}, unchanged ${result.unchanged.length}\n`);
    for (const p of result.written) process.stdout.write(`  wrote ${p}\n`);
  }
  return 0;
}

function viewCommand(opts) {
  if (opts.feature) throw new UsageError('view takes no --feature: the page holds every feature');
  const result = runView(opts.root, opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const shown = relative(process.cwd(), result.path) || result.path;
    process.stdout.write(
      `feature-map view: ${result.features} feature(s), ${result.documents} document(s), ${result.errors} error(s), ${result.warnings} warning(s)\n  wrote ${shown}\n`,
    );
    if (!opts.open) process.stdout.write('  open it in a browser, or rerun with --open\n');
  }
  if (opts.open) openInBrowser(result.path);
  return 0;
}

const text = (v) => v;
const HUMAN_LIMIT = 5;
const AI_LIMIT = 3;

/** Text mode: one journey line, then the top human items, then the top AI items. JSON has them all. */
function guideCommand(opts) {
  const result = runGuide(opts.root, opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  const { journey, items } = result;
  const lines = [];
  if (journey.kind !== 'none') {
    const label = journey.currentId ?? 'all steps done';
    lines.push(`feature-map guide: journey step ${label}${journey.decidePhase ? ` (${journey.decidePhase})` : ''}`);
  } else {
    lines.push('feature-map guide');
  }
  const line = (i) => {
    const where = i.featureId ? ` [${i.featureId}]` : '';
    const badge = i.badge ? ` (${i.badge})` : '';
    return `  ${i.severity.padEnd(5)} ${i.step ?? '-'}${where} ${text(i.title)}${badge}`;
  };
  const human = items.filter((i) => i.owner === 'human').slice(0, HUMAN_LIMIT);
  const ai = items.filter((i) => i.owner === 'ai').slice(0, AI_LIMIT);
  lines.push(human.length ? 'You:' : 'You: nothing waiting on you', ...human.map(line));
  if (ai.length) lines.push('AI:', ...ai.map(line));
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

/** The packet comes from --packet <file>, or from stdin so the copied text can be piped in. */
function recordCommand(opts) {
  const source = opts.packet ? resolve(opts.packet) : 0;
  let packet;
  try {
    packet = JSON.parse(readFileSync(source, 'utf8'));
  } catch (err) {
    throw new UsageError(`could not read the packet as JSON: ${err.message}`);
  }
  const result = runRecord(opts.root, { packet, dryRun: opts.dryRun });
  if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) {
    process.stderr.write(`feature-map record: nothing written\n${result.errors.map((e) => `  ${e}`).join('\n')}\n`);
    return 1;
  }
  if (!opts.json) {
    const verb = result.dryRun ? 'would write' : 'wrote';
    const lines = [`feature-map record: ${verb} ${result.writes.length}, unchanged ${result.skipped.length}`];
    for (const w of result.writes) {
      const what = w.field ? `${w.field}.status ${w.after.status}` : 'journey declarations';
      lines.push(`  ${verb} ${w.path} → ${what}`);
    }
    if (result.check && !result.check.ok) lines.push(`  check failed after record: run ${BUILD_HINT} and check`);
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return result.check && !result.check.ok ? 1 : 0;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (opts.command === 'build') return buildCommand(opts);
    if (opts.command === 'view') return viewCommand(opts);
    if (opts.command === 'guide') return guideCommand(opts);
    if (opts.command === 'record') return recordCommand(opts);
    const result = runCheck(opts.root, opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const { errors, warnings, drift } = result;
      process.stdout.write(
        `feature-map check: ${errors.length} error(s), ${warnings.length} warning(s), ${drift.length} drift\n`,
      );
      for (const i of [...errors, ...warnings]) process.stdout.write(`${issueLine(i)}\n`);
      for (const p of drift) process.stdout.write(`  drift   ${p}  (run: ${BUILD_HINT})\n`);
    }
    return result.ok ? 0 : 1;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(
      `feature-map: ${err.message}\nusage: node .claude/scripts/feature-map.mjs <build|check|view|guide|record> [--root <dir>] [--json]\n       build, check and view take [--feature <id>]; view also takes [--out <file>] [--open]\n       record takes [--packet <file>] (default stdin) [--dry-run]\n`,
    );
    return 2;
  }
}

if (isDirectInvocation(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
