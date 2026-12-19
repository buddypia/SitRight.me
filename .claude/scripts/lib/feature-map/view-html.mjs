/**
 * Feature-map viewer: one self-contained HTML page a person reviews — lifecycle flow, overall and
 * per-feature progress, and each feature's documents rendered in place.
 *
 * Why one file with everything inline: the same page must open from a file:// path in a generated
 * project or a transplanted repo (no server, no network) and be served by Console in brief2dev. The
 * page is a build product, never committed (ADR feature-map.md: sources only).
 *
 * Why a CSP with hashes: the page renders repository markdown. The meta policy allows exactly the
 * inline style and script this module emits, so a document cannot run script or load anything even
 * if the client's escaping were wrong. Console sends the same policy as a header (`csp`).
 *
 * Boundary-uniform: node built-ins and relative imports only.
 */

import { createHash } from 'node:crypto';
import { lstatSync, openSync, readSync, closeSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { FLOW_PHASES, compareCodePoint, STATE_LABELS, UI_APPROVAL_LABELS, PIPELINE_LABELS } from './vocab.mjs';
import { client } from './view-client.mjs';
import { readProductSources } from './sources.mjs';
import { deriveJourney } from './journey.mjs';
import { featureSteps, hasScreens } from './feature-steps.mjs';
import { buildGuide } from './guide.mjs';
import { JOURNEY_STEPS, FEATURE_STEPS, GENERATOR_STAGE_LABELS } from './steps.mjs';
import { buildWorkOrder } from './view-workorder.mjs';
import { paletteCss } from './palette.mjs';
import { enrichFeatureDossier } from './spec-human.mjs';
import { buildCodeMap } from './code-map.mjs';

/** A document larger than this is shown in part; the page is opened by a person, not a build step. */
export const DOC_BYTES_MAX = 256 * 1024;
const DOC_DEPTH_MAX = 3;

/** Markdown files under a feature directory, root-relative. Symlinks and dot/underscore entries are skipped. */
function listMarkdown(root, relDir, depth = 0) {
  let entries;
  try {
    entries = readdirSync(join(root, relDir), { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (depth < DOC_DEPTH_MAX) found.push(...listMarkdown(root, rel, depth + 1));
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      found.push(rel);
    }
  }
  return found;
}

function docKind(relPath, relDir, screens) {
  const inner = relPath.startsWith(`${relDir}/`) ? relPath.slice(relDir.length + 1) : relPath;
  if (inner === 'BRIEF.md') return 'brief';
  if (/^SPEC(-.*)?\.md$/.test(inner)) return 'spec';
  if (screens.has(relPath) || /(^|\/)screens?\//i.test(inner) || /^screen[-_.]/i.test(posix.basename(inner))) return 'screen';
  return 'doc';
}

/** Reads at most DOC_BYTES_MAX bytes; null when the path is not a regular file (a broken symlink, a directory). */
function readDoc(root, relPath) {
  const file = join(root, relPath);
  let size;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) return null;
    size = stat.size;
  } catch {
    return null;
  }
  const buffer = Buffer.alloc(Math.min(size, DOC_BYTES_MAX));
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buffer, 0, buffer.length, 0);
  } finally {
    closeSync(fd);
  }
  return { content: buffer.toString('utf8').replace(/^\uFEFF/, ''), truncated: size > DOC_BYTES_MAX };
}

/** A root-relative path from CONTEXT.json that stays inside the root, or null. */
function safeRelative(path) {
  const normalized = posix.normalize(String(path).replaceAll('\\', '/'));
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../') || /^[a-z]:/i.test(normalized)) return null;
  return normalized.replace(/^\.\//, '');
}

const KIND_ORDER = ['brief', 'spec', 'screen', 'doc'];

function collectDocs(root, feature, featuresDir) {
  const relDir = feature.relDir ?? `${featuresDir}/${feature.dirName}`;
  const screens = new Set((feature.artifactsScreens ?? []).map(safeRelative).filter(Boolean));
  // The generated index.md repeats what the viewer already shows; it is not a document to review.
  const paths = new Set(listMarkdown(root, relDir).filter((p) => p !== `${relDir}/index.md`));
  for (const screen of screens) if (/\.md$/i.test(screen)) paths.add(screen);
  return [...paths]
    .map((path) => {
      const read = readDoc(root, path);
      if (!read) return null;
      return {
        path,
        name: path.startsWith(`${relDir}/`) ? path.slice(relDir.length + 1) : path,
        kind: docKind(path, relDir, screens),
        ...read,
      };
    })
    .filter(Boolean)
    .sort(
      (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || compareCodePoint(a.path, b.path),
    );
}

const PHASE_ALIASES = {
  implementing: 'build',
  verify: 'review',
  verifying: 'review',
  releasing: 'done',
  operating: 'done',
  ship: 'done',
  approve: 'ui',
  plan: 'spec',
  stuck: 'stopped',
};

/** A state outside the vocabulary has no step on the line unless declared in feature_map.extra_states. */
function phaseOf(state, extraStates = {}) {
  const direct = FLOW_PHASES.find((p) => p.states.includes(state))?.id;
  if (direct) return direct;
  const extra = extraStates && Object.hasOwn(extraStates, state) ? extraStates[state]?.phase : null;
  if (!extra) return 'stopped';
  if (FLOW_PHASES.some((p) => p.id === extra)) return extra;
  return PHASE_ALIASES[String(extra).toLowerCase()] ?? 'stopped';
}

/**
 * Everything the page shows, as plain JSON.
 * @param {string} root project root (absolute)
 * @param {ReturnType<import('./model.mjs').loadProject>} model
 * @param {{ home?: { href: string, label: string } }} [opts] a link back to the surface that serves the page
 */
export function collectViewData(root, model, opts = {}) {
  const sources = readProductSources(root);
  const journey = deriveJourney(sources, model.features);
  const extraStates = model.featureMap?.extraStates ?? {};
  const features = model.features.map((f) => {
    const docs = collectDocs(root, f, model.project.featuresDir);
    const dossier = enrichFeatureDossier(f, docs);
    const codeMap = buildCodeMap(f.references, { frs: dossier.frs, specFiles: dossier.specFiles });
    return {
      id: f.id,
      title: f.title,
      domain: f.domain,
      state: f.state,
      phase: phaseOf(f.state, extraStates),
      percentage: f.percentage,
      frs: dossier.frs,
      progressDerived: dossier.progressDerived,
      progressDrift: dossier.progressDrift,
      whyProvenance: dossier.whyProvenance,
      successCriteria: dossier.successCriteria,
      contractsSummary: dossier.contractsSummary,
      codeMap,
      blockers: f.blockers,
      currentTask: f.currentTask,
      nextActions: f.nextActions,
      history: f.history,
      why: f.why,
      nextPipeline: f.nextPipeline,
      dir: f.relDir ?? `${model.project.featuresDir}/${f.dirName}`,
      docs,
      ...stepFields(f),
      rice: f.rice ?? null,
      priorityPhase: f.phase ?? null,
      uiApproval: f.uiApproval ?? null,
    };
  });
  const extraLabels = Object.fromEntries(
    Object.entries(extraStates).map(([k, v]) => [k, v?.label ?? k]),
  );
  const inPhase = (id) => features.filter((f) => f.phase === id);
  // Archived features are out of the plan, so they neither raise nor lower the overall figure.
  const planned = features.filter((f) => f.phase !== 'archived');
  const lifecycle = sources.lifecycle ?? {};
  return {
    project: model.project,
    // Every file:// page in a browser shares one localStorage; the page keys its verdicts by this so one
    // project's pending verdicts and launch date never land in another project's packet. Hashed so the
    // absolute path is not written into a page that may be attached to a review.
    storeScope: createHash('sha256').update(root).digest('hex').slice(0, 16),
    // What record already holds, so the page can drop pending entries that would change nothing.
    recorded: {
      launchedAt: lifecycle.launched_at ?? null,
      mode: lifecycle.mode ?? null,
      signalWindows: (Array.isArray(lifecycle.signal_reviews) ? lifecycle.signal_reviews : [])
        .map((r) => r && r.window)
        .filter(Boolean),
    },
    home: opts.home ?? null,
    totals: {
      features: features.length,
      done: inPhase('done').length,
      stopped: inPhase('stopped').length,
      archived: inPhase('archived').length,
      active: features.filter((f) => !['done', 'stopped', 'archived', 'idle'].includes(f.phase)).length,
      progress: planned.length ? Math.round(planned.reduce((sum, f) => sum + f.percentage, 0) / planned.length) : 0,
    },
    phases: FLOW_PHASES.map((p) => ({ id: p.id, track: p.track, featureIds: inPhase(p.id).map((f) => f.id) })),
    domains: model.domains,
    features,
    issues: model.issues,
    journey,
    guide: buildGuide({ journey, features: model.features, sources, commands: model.project.commands }),
    // The step wording travels with the page so the viewer never keeps its own copy (Design Principle 13).
    catalog: { journey: JOURNEY_STEPS, feature: FEATURE_STEPS, generator: GENERATOR_STAGE_LABELS },
    // Raw states stay in the data; the page shows these Korean labels beside them.
    labels: { states: { ...extraLabels, ...STATE_LABELS }, ui: UI_APPROVAL_LABELS, pipelines: PIPELINE_LABELS },
  };
}

function stepFields(feature) {
  const { steps, currentId, unrecorded } = featureSteps(feature);
  // A verdict judges screens; a feature with none is never asked for one.
  return { steps, currentStep: currentId, unrecorded, hasScreens: hasScreens(feature) };
}

// Colours come only from palette.mjs (shared with Console); the short names below are this page's aliases.
const CSS = String.raw`
${paletteCss()}
:root{--ground:var(--bg);--sheet:var(--bg-elev);--sunk:var(--bg-elev-2);--raise:var(--bg-elev-3);--hover:var(--bg-hover);--ink:var(--text);--ink2:var(--text-2);--ink3:var(--text-3);--rule:var(--border);--rule2:var(--border-2);--pencil:var(--signal);--pencilText:var(--signal-text);--wash:var(--signal-wash);--good:var(--ok);--goodText:var(--on-ok);--warnText:var(--on-warn);--bad:var(--danger);--badText:var(--on-danger);--focus:var(--signal);--shadow:var(--shadow-color);
--sans:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Pretendard','Noto Sans KR','Malgun Gothic','Segoe UI',system-ui,sans-serif;--mono:ui-monospace,'SF Mono','JetBrains Mono',Menlo,Consolas,monospace}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--ground);color:var(--ink);font:14px/1.5 var(--sans)}
a{color:var(--pencilText);text-decoration:none}
a:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
h1,h2,h3{margin:0;font-weight:650;letter-spacing:-.01em}
.mono{font-family:var(--mono);font-size:.92em}
#app{max-width:1360px;margin:0 auto;padding:20px 24px 64px}
.top{display:flex;flex-wrap:wrap;gap:16px 32px;align-items:flex-end;justify-content:space-between;padding-bottom:16px;border-bottom:1px solid var(--rule2)}
.brand{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px}
.brand .home{flex-basis:100%;font-size:12px}
.brand .name{color:var(--ink)}
.brand h1{font-size:24px}
.project{color:var(--ink3)}
.stats{display:flex;flex-wrap:wrap;gap:8px 24px;margin:0}
.stat dt{font-size:12px;color:var(--ink3)}
.stat dd{margin:0;font-size:20px;font-weight:650;font-variant-numeric:tabular-nums}
.stat.wide{min-width:180px}
.stat.wide .bar{display:block;margin-top:4px}
.bar{display:inline-block;width:100%;height:4px;background:var(--rule);border-radius:2px;overflow:hidden;vertical-align:middle}
.bar .fill{display:block;height:100%;background:var(--pencil)}
.bar[data-tone=good] .fill{background:var(--good)}
.bar[data-tone=bad] .fill{background:var(--bad)}
.bar[data-tone=mute] .fill{background:var(--rule2)}
.badge{display:inline-block;padding:0 6px;border:1px solid var(--pencil);border-radius:2px;color:var(--pencilText);font-size:12px;line-height:18px;white-space:nowrap}
.badge[data-tone=good]{border-color:var(--good);color:var(--goodText)}
.badge[data-tone=bad]{border-color:var(--bad);color:var(--badText)}
.badge[data-tone=warn]{border-color:var(--warn);color:var(--warnText)}
.badge[data-tone=mute]{border-color:var(--rule2);color:var(--ink3)}
.flow{margin:20px 0}
.flow h2,.group h3,.sheet h3{font-size:12px;color:var(--ink3);text-transform:uppercase;letter-spacing:.06em}
.track,.side{list-style:none;margin:8px 0 0;padding:0;display:grid;gap:0}
.track{grid-template-columns:repeat(7,minmax(128px,1fr));overflow-x:auto;background:var(--sheet);border:1px solid var(--rule)}
.side{grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px}
.lane{min-width:0;padding:10px;border-left:1px solid var(--rule)}
.track .lane:first-child{border-left:0}
.side .lane{background:var(--sheet);border:1px dashed var(--rule2)}
.laneHead{display:flex;justify-content:space-between;gap:8px;padding-bottom:6px;margin-bottom:8px;border-bottom:2px solid var(--ink);font-weight:650;font-size:13px}
.lane[data-empty=true] .laneHead{border-bottom-color:var(--rule);color:var(--ink3);font-weight:400}
.laneHead .n{color:var(--ink3);margin-left:auto}
.track .lane:not(:last-child) .laneHead::after{content:'→';color:var(--ink3);font-weight:400}
.chips{display:grid;gap:6px}
.chip{display:grid;grid-template-columns:auto 1fr;gap:2px 6px;align-items:baseline;padding:6px 8px;background:var(--sunk);border:1px solid var(--rule);border-radius:2px;color:var(--ink)}
.chip:hover{text-decoration:none;border-color:var(--pencil)}
.chip[aria-current]{background:var(--wash);border-color:var(--pencil);box-shadow:inset 3px 0 0 var(--pencil)}
.chip .id,.row .id{color:var(--ink3)}
.chip .label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.chip .bar{grid-column:1/-1}
.grid{display:grid;grid-template-columns:320px minmax(0,1fr);gap:20px;align-items:start}
.list{position:sticky;top:12px;max-height:calc(100vh - 24px);overflow:auto;background:var(--sheet);border:1px solid var(--rule);padding:12px}
.search{width:100%;padding:6px 8px;border:1px solid var(--rule2);border-radius:2px;background:var(--sunk);color:var(--ink);font:inherit}
.group{margin-top:16px}
.group ul{list-style:none;margin:6px 0 0;padding:0}
.row{display:grid;gap:4px;padding:8px;border-top:1px solid var(--rule);color:var(--ink)}
.row:hover{text-decoration:none;background:var(--sunk)}
.row[aria-current]{background:var(--wash);box-shadow:inset 3px 0 0 var(--pencil)}
.rowTitle{display:flex;gap:8px;align-items:baseline;font-weight:550}
.rowMeta{display:flex;justify-content:space-between;align-items:center}
.pct{color:var(--ink2);font-variant-numeric:tabular-nums}
.sheet{background:var(--sheet);border:1px solid var(--rule);padding:20px 24px;min-width:0}
.sheet h3{margin:24px 0 8px}
.lead{margin:0;color:var(--ink2);font-size:15px}
.empty{color:var(--ink3);margin:8px 0}
.detailHead{display:grid;gap:6px;padding-bottom:12px}
.detailHead .back{font-size:12px}
.detailHead h2{font-size:22px}
.detailMeta{display:flex;flex-wrap:wrap;gap:12px;align-items:center;color:var(--ink3)}
.tabs{display:flex;flex-wrap:wrap;gap:0 4px;border-bottom:1px solid var(--rule2);margin-bottom:16px}
.tab{display:flex;gap:6px;align-items:baseline;padding:8px 10px;color:var(--ink2);border-bottom:2px solid transparent;margin-bottom:-1px}
.tab:hover{text-decoration:none;color:var(--ink)}
.tab[aria-current]{color:var(--ink);border-bottom-color:var(--ink);font-weight:650}
.kind{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--pencilText)}
.fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px 24px;margin:0}
.field dt{font-size:12px;color:var(--ink3)}
.field dd{margin:2px 0 0}
.plain{margin:0;padding-left:18px}
.docList{list-style:none;margin:0;padding:0;border-top:1px solid var(--rule)}
.docList li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 16px;padding:8px 0;border-bottom:1px solid var(--rule)}
.docList a{display:flex;gap:8px;align-items:baseline;font-weight:550}
.path{color:var(--ink3);font-size:12px;margin:0 0 12px;overflow-wrap:anywhere}
.docList .path{margin:0}
.notice{margin:0 0 12px;padding:8px 12px;border-left:3px solid var(--warn);background:var(--sunk);color:var(--ink2)}
.timeline{list-style:none;margin:0;padding:0;border-left:1px solid var(--rule2)}
.timeline li{display:grid;grid-template-columns:96px 1fr;gap:2px 12px;padding:6px 0 6px 14px;position:relative}
.timeline li::before{content:'';position:absolute;left:-4px;top:13px;width:7px;height:7px;border-radius:50%;background:var(--sheet);border:1px solid var(--ink2)}
.timeline .when{color:var(--ink3)}
.timeline .move{font-weight:550}
.timeline .note{grid-column:2;color:var(--ink2)}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;vertical-align:top;padding:6px 10px;border-bottom:1px solid var(--rule)}
th{font-size:12px;color:var(--ink3);font-weight:550;border-bottom-color:var(--rule2);white-space:nowrap}
.cellBar{display:grid;grid-template-columns:minmax(80px,1fr) auto;gap:8px;align-items:center}
.md{max-width:78ch;font-size:15px;line-height:1.65;overflow-wrap:anywhere}
.md h1{font-size:24px;margin:28px 0 12px}
.md h2{font-size:19px;margin:28px 0 10px;padding-bottom:4px;border-bottom:1px solid var(--rule)}
.md h3{font-size:16px;margin:22px 0 8px;color:var(--ink);text-transform:none;letter-spacing:0}
.md h4,.md h5,.md h6{font-size:14px;margin:18px 0 6px}
.md>:first-child{margin-top:0}
.md p{margin:0 0 12px}
.md ul,.md ol{margin:0 0 12px;padding-left:22px}
.md li{margin:2px 0}
.md li.task{list-style:none;margin-left:-20px}
.box{display:inline-block;width:11px;height:11px;margin-right:8px;border:1px solid var(--ink2);border-radius:2px;vertical-align:-1px}
.box[data-on=true]{background:var(--good);border-color:var(--good)}
.md code{font-family:var(--mono);font-size:.88em;background:var(--sunk);border:1px solid var(--rule);border-radius:2px;padding:0 4px;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.md pre{margin:0 0 12px;padding:12px;background:var(--sunk);border:1px solid var(--rule);overflow-x:auto;line-height:1.5}
.md pre code{border:0;padding:0;background:none;font-size:12.5px}
.md blockquote{margin:0 0 12px;padding:2px 14px;border-left:3px solid var(--rule2);color:var(--ink2)}
.md hr{border:0;border-top:1px solid var(--rule);margin:20px 0}
.md table{margin-bottom:12px;font-size:13.5px}
.ref{border-bottom:1px dotted var(--rule2);cursor:help}
.journey{margin:20px 0 0}
.journey h2,.home h3{font-size:12px;color:var(--ink3);text-transform:uppercase;letter-spacing:.06em}
.rail{list-style:none;margin:8px 0 0;padding:0;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(112px,1fr);overflow-x:auto;background:var(--sheet);border:1px solid var(--rule)}
.rail li{display:grid;gap:2px;align-content:start;padding:8px 10px;border-left:1px solid var(--rule);border-top:3px solid var(--rule);font-size:12px;color:var(--ink3)}
.rail li:first-child{border-left:0}
.rail li[data-status=done]{border-top-color:var(--good);color:var(--ink2)}
.rail li[data-status=attention],.rail li[data-status=blocked]{border-top-color:var(--bad)}
.rail li[aria-current]{border-top-color:var(--pencil);background:var(--wash);color:var(--ink)}
.rail .slabel{font-size:13px;font-weight:550;color:inherit}
.rail .badge{justify-self:start}
.home{display:grid;gap:4px}
.stepCard{padding:16px;border:1px solid var(--pencil);background:var(--wash)}
.stepCard h2{font-size:20px;margin:2px 0 6px}
.kicker{margin:0;font-size:12px;color:var(--pencilText);font-weight:650}
.stepCard summary{cursor:pointer;margin-top:10px;color:var(--pencilText);font-weight:550}
.stepCard .fields{margin-top:10px}
.qList{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.qItem{padding:10px 12px;border:1px solid var(--rule);border-left:3px solid var(--rule2);background:var(--sunk)}
.qItem[data-owner=human]{border-left-color:var(--pencil);background:var(--sheet)}
.qItem[data-severity=block]{border-left-color:var(--bad)}
.qHead{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;font-size:12px;color:var(--ink3)}
.owner{font-weight:650;color:var(--ink2)}
.owner[data-owner=human]{color:var(--pencilText)}
.qTitle{margin:4px 0;font-weight:600;font-size:15px}
.qLine{display:grid;grid-template-columns:88px 1fr;gap:8px;font-size:13px;color:var(--ink2)}
.qKey{color:var(--ink3)}
.qFoot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-top:6px}
.qFoot .path{margin:0}
.copy{font:inherit;font-size:12px;padding:3px 10px;border:1px solid var(--pencil);border-radius:2px;background:var(--sheet);color:var(--pencilText);cursor:pointer}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:20px 0 0}
.kpis .stat{padding:10px 12px;border:1px solid var(--rule);background:var(--sunk)}
.reachList,.activeList ul{list-style:none;margin:0;padding:0}
.reachList li{display:grid;grid-template-columns:32px minmax(120px,220px) 1fr 32px;gap:10px;align-items:center;padding:4px 0;font-size:13px}
.reachList .n{text-align:right;color:var(--ink2)}
.activeList li{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--rule)}
.activeList .next{flex-basis:100%;color:var(--ink2);font-size:13px}
.sid{color:var(--ink3)}
.topNav{display:flex;gap:12px;font-size:13px}
.lenses{display:flex;flex-wrap:wrap;gap:4px;margin-top:8px}
.lenses button,.filters select{font:inherit;font-size:12px;padding:3px 8px;border:1px solid var(--rule2);border-radius:2px;background:var(--sunk);color:var(--ink2);cursor:pointer}
.lenses button[aria-pressed=true]{border-color:var(--pencil);background:var(--wash);color:var(--pencilText);font-weight:600}
.rowMeta{gap:6px}
.easy{font-weight:600;color:var(--ink)}
.frail{margin-bottom:8px}
.frail .slabel{color:inherit}
.ask{margin-top:12px}
.whyBlock p{margin:0 0 4px;white-space:pre-wrap}
.frCards{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px}
.frCards li{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;padding:8px 10px;border:1px solid var(--rule);background:var(--sunk)}
.filters{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
.filters .search{width:auto;flex:1 1 200px}
@media (max-width:900px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.qLine{grid-template-columns:1fr}}
@media (max-width:900px){#app{padding:16px 12px 48px}.grid{grid-template-columns:1fr}.list{position:static;max-height:none}.track{grid-template-columns:repeat(7,minmax(140px,1fr))}}
@media print{.list,.flow,.tabs,.back,.copy{display:none}.grid{display:block}.sheet{border:0;padding:0}body{background:var(--ground)}}

.toolsSlot .tools{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin:10px 0}
.tools button,.verdictBar button,.declareBar button,.basket button,button.add{font:inherit;font-size:12px;padding:4px 10px;border:1px solid var(--rule2);border-radius:6px;background:var(--sheet);color:var(--ink);cursor:pointer}
button.add{padding:2px 8px;color:var(--pencilText)}
button.add[aria-pressed=true],.verdictBar button[aria-pressed=true]{background:var(--wash);border-color:var(--pencil);font-weight:650}
.verdictBar{display:grid;grid-template-columns:auto auto 1fr;gap:8px 12px;align-items:center;margin:12px 0;padding:10px 12px;border:1px solid var(--rule);border-radius:8px;background:var(--sunk)}
.verdictBar .verdicts{display:flex;gap:6px}
.declareBar{display:grid;gap:8px;margin:12px 0 0;padding:10px 12px;border:1px solid var(--rule);border-radius:8px;background:var(--sunk)}
.declareBar .verdicts{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.declareBar input[type=date]{font:inherit;font-size:12px}
.declared ul{margin:4px 0 0;padding-left:18px}
.verdictBar button[data-verdict=fix][aria-pressed=true]{border-color:var(--bad);color:var(--badText)}
.verdictBar button[data-verdict=ok][aria-pressed=true]{border-color:var(--good);color:var(--goodText)}
textarea{font:inherit;width:100%;padding:6px 8px;border:1px solid var(--rule2);border-radius:6px;background:var(--sheet);color:var(--ink)}
.basket{position:fixed;top:16px;right:16px;z-index:10;width:min(420px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;display:grid;gap:10px;padding:16px;border:1px solid var(--rule2);border-radius:10px;background:var(--sheet);box-shadow:0 12px 32px var(--shadow)}
.basket[hidden]{display:none}
.basketList{margin:0;padding-left:20px}
.basketList li{display:flex;justify-content:space-between;gap:8px}
.basket label{display:flex;gap:8px;align-items:center}
.keys{margin-top:24px;font-size:12px;color:var(--ink3)}
.rail li button.add{visibility:hidden}
.rail li:hover button.add,.rail li:focus-within button.add,.rail li[aria-current] button.add,.rail li button.add[aria-pressed=true]{visibility:visible}
@media print{.tools,.basket,.verdictBar,.declareBar,button.add,.keys{display:none}}

.brand a.home{display:inline;flex-basis:auto;gap:0}
.sheet.home{display:grid;gap:16px;background:none;border:0;padding:0}
.sheet.home>section,.sheet.home .duo>section{background:var(--sheet);border:1px solid var(--rule);padding:16px 18px;border-radius:8px}
.sheet.home h3,.cardHead h3{margin:0;font-size:14px;color:var(--ink);text-transform:none;letter-spacing:0}
.cardHead{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;margin-bottom:12px}
.hint{color:var(--ink3);font-size:12px}
.top{position:sticky;top:0;z-index:5;background:var(--ground);padding:10px 0;margin-bottom:12px;align-items:center;border-bottom:1px solid var(--rule)}
.top .overall{display:flex;align-items:center;gap:8px;min-width:200px}
.top .overall .bar{width:90px}
.top .toolsSlot .tools{margin:0}
.topNav a{padding:4px 10px;border-radius:6px;color:var(--ink2)}
.topNav a[aria-current=page]{background:var(--wash);color:var(--pencilText);font-weight:650}
.topNav a:hover{text-decoration:none;background:var(--sunk)}
.sheet{border-radius:8px}
.kpis{gap:12px;margin:0}
.kpi{padding:14px 16px;background:var(--sheet);border:1px solid var(--rule);border-top:3px solid var(--rule2);border-radius:8px;min-width:0}
.kpi dt{font-size:12px;color:var(--ink3)}
.kpi dd{margin:4px 0;font-size:30px;font-weight:700;font-variant-numeric:tabular-nums}
.kpi dd small{font-size:14px;color:var(--ink3);font-weight:500;margin-left:2px}
.kpi .sub{margin:0;font-size:12px;color:var(--ink3)}
.kpi[data-kpi=done]{border-top-color:var(--good)}
.kpi[data-kpi=active]{border-top-color:var(--info)}
.kpi[data-kpi=human]{border-top-color:var(--pencil)}
.kpi[data-kpi=stopped]{border-top-color:var(--bad)}
.stages{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px}
.stageBtn{width:100%;display:grid;gap:6px;text-align:left;font:inherit;padding:10px 12px;border:1px solid var(--rule);border-radius:8px;background:var(--sunk);color:var(--ink);cursor:pointer}
.stageBtn:hover{border-color:var(--rule2);background:var(--hover)}
.stageBtn[aria-pressed=true]{border-color:var(--pencil);background:var(--wash)}
.stageBtn .sname{font-size:12px;color:var(--ink3)}
.stageBtn .big{font-size:24px;font-weight:700;font-variant-numeric:tabular-nums}
.stageBtn .sub{font-size:11px;color:var(--ink3);min-height:16px}
.stageBtn[data-stage=done] .fill{background:var(--good)}
.stageBtn[data-stage=build] .fill,.stageBtn[data-stage=verify] .fill{background:var(--info)}
.outside{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px}
.pill{font:inherit;font-size:12px;padding:3px 10px;border:1px solid var(--rule2);border-radius:999px;background:var(--sunk);color:var(--ink2);cursor:pointer}
.pill[aria-pressed=true]{border-color:var(--pencil);color:var(--pencilText);background:var(--wash)}
.duo{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;align-items:start}
.askGrid{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.askCard{padding:12px 14px;border:1px solid var(--rule);border-left:3px solid var(--pencil);border-radius:8px;background:var(--sunk)}
.askCard[data-tone=bad]{border-left-color:var(--bad)}
.askCard[data-tone=warn]{border-left-color:var(--warn)}
.askHead{display:flex;justify-content:space-between;gap:8px}
.askHead .n{font-weight:700;font-variant-numeric:tabular-nums}
.askCard .sub{margin:2px 0 6px;font-size:12px;color:var(--ink3)}
.askRows{list-style:none;margin:0;padding:0;display:grid;gap:4px;font-size:13px}
.askRows .dom{margin-left:8px;color:var(--ink3);font-size:12px}
.askRows .more{color:var(--ink3);font-size:12px}
.seeAll{margin-top:8px;font:inherit;font-size:12px;border:0;background:none;color:var(--pencilText);cursor:pointer;padding:0}
.activeList li{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;gap:4px 10px}
.activeList li .bar{grid-column:1/-1}
.activeList .next{grid-column:1/-1}
.stackList{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.stackList li{display:grid;grid-template-columns:minmax(80px,200px) 1fr 48px;gap:12px;align-items:center;font-size:13px}
.stack{display:flex;height:10px;border-radius:5px;overflow:hidden;background:var(--rule)}
.seg{display:block;min-width:4px;background:var(--rule2)}
.seg[data-stage=plan]{background:var(--trace)}
.seg[data-stage=approve]{background:var(--pencil)}
.seg[data-stage=build]{background:var(--info)}
.seg[data-stage=verify]{background:var(--warn)}
.seg[data-stage=done]{background:var(--good)}
.seg[data-stage=stopped]{background:var(--bad)}
.seg[data-stage=archived]{background:var(--rule2)}
.queue>h3,.issues>h3{margin-bottom:12px}
.list{border-radius:8px;display:grid;gap:10px;align-content:start}
.qtabs{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;background:var(--sunk);padding:3px;border-radius:8px}
.qtabs button{font:inherit;font-size:12px;padding:5px 6px;border:0;border-radius:6px;background:none;color:var(--ink2);cursor:pointer;display:flex;gap:6px;justify-content:center}
.qtabs button[aria-pressed=true]{background:var(--raise);color:var(--ink);font-weight:650}
.qtabs .n{color:var(--ink3)}
.lenses{margin:0;align-items:center}
.shown{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px;color:var(--ink3)}
.dropFilter{font:inherit;font-size:11px;padding:1px 8px;border:1px solid var(--pencil);border-radius:999px;background:var(--wash);color:var(--pencilText);cursor:pointer}
.group{margin-top:4px}
.group h3{display:flex;justify-content:space-between;gap:8px;text-transform:none;letter-spacing:0;color:var(--ink2);font-size:12px;padding:4px 8px;background:var(--sunk);border-radius:6px}
.row{border-radius:6px;border-top:0;margin-top:2px}
.row[data-judged=true] .rowTitle{color:var(--ink2)}
.rowMeta{flex-wrap:wrap;justify-content:flex-start}
.rowMeta .pct{margin-left:auto}
.badge{border-radius:999px;padding:0 8px}
.badge[data-tone=warn]{color:var(--warnText)}
.badge[data-tone=live]{border-color:var(--info);color:var(--info)}
.detailSheet{padding:0;overflow:visible}
.detailSheet>*{margin-left:24px;margin-right:24px}
.detailHead{padding-top:20px}
.crumbs{font-size:12px;color:var(--ink3)}
.verdictBar{position:sticky;bottom:0;z-index:4;margin:24px 0 0;border-radius:0 0 8px 8px;border-left:0;border-right:0;border-bottom:0;grid-template-columns:auto auto 1fr auto;background:var(--sunk);box-shadow:0 -8px 16px var(--shadow)}
.detailSheet>.verdictBar{margin-left:0;margin-right:0;padding:12px 24px}
.detailSheet>body,.detailSheet>.md,.detailSheet>.summary{padding-bottom:24px}
.verdictBar button.nextUnjudged{color:var(--pencilText);border-color:var(--pencil)}
.unrecorded{margin:8px 0 0}
html[data-embed] body{background:transparent}
html[data-embed] #app{max-width:none;padding-top:0}
html[data-embed] .top{top:0}
@media (max-width:900px){.stages{grid-template-columns:repeat(2,minmax(0,1fr))}.duo{grid-template-columns:1fr}.top{position:static}}
@media print{.kpis,.stages,.askGrid,.qtabs{break-inside:avoid}}
.driftWarn{display:inline-block;padding:0 6px;border:1px solid var(--warn);border-radius:999px;color:var(--warnText);font-size:11px;font-weight:600}
.statusLenses{display:grid;gap:6px;padding:8px;border:1px solid var(--rule);border-radius:6px;background:var(--sunk)}
.lensRow{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
.lensChip{font:inherit;font-size:11px;padding:2px 7px;border:1px solid var(--rule2);border-radius:999px;background:var(--sheet);color:var(--ink2);cursor:pointer}
.lensChip[aria-pressed=true]{border-color:var(--pencil);background:var(--wash);color:var(--pencilText);font-weight:600}
.frCardList{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.frCardItem{border:1px solid var(--rule);border-radius:6px;background:var(--sunk);padding:8px 10px}
.frCardHead{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center}
.frCardSum{margin:4px 0 0;font-size:13px;color:var(--ink2)}
.frCardBody{margin-top:8px;padding-top:8px;border-top:1px solid var(--rule);display:grid;gap:8px;font-size:13px}
.frCardBody h4{margin:0;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink3)}
.frAcList,.frEcList,.frFileList{margin:0;padding-left:18px;display:grid;gap:3px}
.frFileList li{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.codeMap{display:grid;gap:8px}
.cmLayer{border:1px solid var(--rule);border-radius:6px;background:var(--sunk);padding:6px 10px}
.cmLayer summary{cursor:pointer;display:flex;justify-content:space-between;align-items:center;font-weight:600;font-size:13px}
.cmFiles{list-style:none;margin:6px 0 0;padding:0;display:grid;gap:4px}
.cmFiles li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:center;padding:2px 0;border-top:1px solid var(--rule)}
.contractsBox{padding:10px 12px;border:1px solid var(--rule);border-radius:6px;background:var(--sunk);display:grid;gap:6px;font-size:13px}
`;

const sha256 = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

/** `<` would let document text close the data block; the line separators are not valid in every JS string parser. */
const embedJson = (data) =>
  JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/**
 * @param {ReturnType<typeof collectViewData>} data
 * @returns {{ html: string, csp: string }} the page and the policy it declares (for a server to repeat as a header)
 */
export function renderViewerHtml(data) {
  // The work-order helper is injected as source so the page and the Node tests run one function.
  const script = `${buildWorkOrder.toString()}\n(${client.toString()})();`;
  const csp = [
    "default-src 'none'",
    `script-src ${sha256(script)}`,
    `style-src ${sha256(CSS)}`,
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const html = [
    '<!doctype html>',
    '<html lang="ko">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    '<title>기능 지도</title>',
    `<style>${CSS}</style>`,
    '</head>',
    '<body>',
    '<div id="app"><noscript>기능 지도를 보려면 JavaScript 가 필요합니다.</noscript></div>',
    `<script type="application/json" id="fm-data">${embedJson(data)}</script>`,
    `<script>${script}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
  return { html, csp };
}
