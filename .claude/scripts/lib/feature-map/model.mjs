/**
 * Feature-map model: reads CONTEXT.json (the only state source) across both flat
 * `docs/features/<dir>/` and hierarchical `docs/domains/<domain>/capabilities/<dir>/`
 * layouts plus optional `domain-map.json` into one plain object every view renders from.
 *
 * Lenient read, strict report: an unreadable CONTEXT becomes an error issue and the remaining
 * features still load, so one broken file never hides the rest of the map (DESIGN §6.9.1). Only the
 * fields the feature map reads are checked; other CONTEXT keys are ignored.
 *
 * Feature identity is the directory name, not CONTEXT.feature_id: links and output paths are
 * directory paths, and the filesystem cannot hold two features under one name.
 *
 * Paths in the model are root-relative with `/` separators so committed views never carry a
 * machine path. Boundary-uniform: node built-ins and relative imports only.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { FEATURE_STATES, recommendPipeline, compareCodePoint } from './vocab.mjs';

const DEFAULT_FEATURES_DIR = 'docs/features';
const DEFAULT_DOMAINS_DIR = 'docs/domains';

/**
 * A leading UTF-8 BOM (Windows editors save JSON with one) is dropped: JSON.parse rejects it, and a
 * CONTEXT that reads fine everywhere else must not fail the gate as CONTEXT_PARSE.
 * @returns {{ ok: true, value: any } | { ok: false, error: string } | null} null when absent
 */
function readJson(file) {
  if (!existsSync(file)) return null;
  try {
    return { ok: true, value: JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyString = (v) => (typeof v === 'string' && v.trim() !== '' ? v : null);
const toPosix = (p) => p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');

function readProjectConfig(root, issues) {
  const read = readJson(join(root, 'project-config.json'));
  if (read && !read.ok) {
    issues.push({
      severity: 'error',
      code: 'PROJECT_CONFIG_PARSE',
      featureId: null,
      path: 'project-config.json',
      message: `project-config.json 이 올바른 JSON 이 아닙니다: ${read.error}`,
    });
  }
  return read?.ok && isObject(read.value) ? read.value : {};
}

function readExtraStates(config) {
  const raw = config?.feature_map?.extra_states;
  if (!isObject(raw)) return {};
  const out = {};
  for (const [state, meta] of Object.entries(raw)) {
    if (!nonEmptyString(state)) continue;
    if (typeof meta === 'string' && nonEmptyString(meta)) {
      out[state] = { phase: meta.trim(), label: state };
    } else if (isObject(meta)) {
      out[state] = {
        phase: nonEmptyString(meta.phase) ?? 'stopped',
        label: nonEmptyString(meta.label) ?? state,
      };
    } else {
      out[state] = { phase: 'stopped', label: state };
    }
  }
  return out;
}

function readIndexMode(config) {
  return config?.feature_map?.index_mode === 'external' ? 'external' : 'managed';
}

function readDomainMap(root, baseDir, issues) {
  const path = `${baseDir}/domain-map.json`;
  const read = readJson(join(root, path));
  if (!read) return { domains: [], placement: new Map() };
  if (!read.ok || !isObject(read.value)) {
    issues.push({
      severity: 'error',
      code: 'DOMAIN_MAP_PARSE',
      featureId: null,
      path,
      message: read.ok ? 'domain-map.json 이 JSON 객체가 아닙니다' : `domain-map.json 이 올바른 JSON 이 아닙니다: ${read.error}`,
    });
    return { domains: [], placement: new Map() };
  }
  const domains = (Array.isArray(read.value.domains) ? read.value.domains : [])
    .filter((d) => isObject(d) && nonEmptyString(d.id))
    .map((d) => ({ id: d.id, name: nonEmptyString(d.name) ?? d.id }));
  const placement = new Map();
  for (const entry of Array.isArray(read.value.features) ? read.value.features : []) {
    if (!isObject(entry) || !nonEmptyString(entry.id)) continue;
    if (nonEmptyString(entry.domain)) placement.set(entry.id, entry.domain);
    if (Object.hasOwn(entry, 'status')) {
      issues.push({
        severity: 'warning',
        code: 'DOMAIN_MAP_STATUS_DEPRECATED',
        featureId: entry.id,
        path,
        message: 'domain-map.json 의 features[].status 는 더 이상 쓰지 않습니다. 상태는 CONTEXT.json 의 quick_resume.current_state 가 기준이니 이 필드를 지우세요.',
      });
    }
  }
  return { domains, placement };
}

function listFeatureDirs(absFeaturesDir) {
  if (!existsSync(absFeaturesDir)) return [];
  return readdirSync(absFeaturesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
    .map((e) => e.name)
    .filter((name) => existsSync(join(absFeaturesDir, name, 'CONTEXT.json')))
    .sort(compareCodePoint);
}

function listDomainCapabilityEntries(root, domainsDir) {
  const absDomains = join(root, domainsDir);
  if (!existsSync(absDomains)) return [];
  const entries = [];
  for (const domEnt of readdirSync(absDomains, { withFileTypes: true })) {
    if (!domEnt.isDirectory() || domEnt.name.startsWith('.') || domEnt.name.startsWith('_')) continue;
    const capsAbs = join(absDomains, domEnt.name, 'capabilities');
    if (!existsSync(capsAbs)) continue;
    for (const capEnt of readdirSync(capsAbs, { withFileTypes: true })) {
      if (!capEnt.isDirectory() || capEnt.name.startsWith('.') || capEnt.name.startsWith('_')) continue;
      if (!existsSync(join(capsAbs, capEnt.name, 'CONTEXT.json'))) continue;
      entries.push({
        dirName: capEnt.name,
        relDir: `${domainsDir}/${domEnt.name}/capabilities/${capEnt.name}`,
        inferredDomain: domEnt.name,
      });
    }
  }
  return entries.sort((a, b) => compareCodePoint(a.dirName, b.dirName) || compareCodePoint(a.relDir, b.relDir));
}

function readFrs(progress) {
  const details = isObject(progress?.details) ? progress.details : {};
  return Object.keys(details)
    .sort(compareCodePoint)
    .map((id) => {
      const d = isObject(details[id]) ? details[id] : {};
      const entry = {
        id,
        status: nonEmptyString(d.status) ?? 'unknown',
        weight: typeof d.weight === 'number' ? d.weight : 1,
      };
      if (nonEmptyString(d.name)) entry.name = d.name;
      if (Array.isArray(d.files)) {
        const files = d.files.filter((f) => nonEmptyString(f));
        if (files.length > 0) entry.files = files;
      }
      if (nonEmptyString(d.note)) entry.note = d.note;
      return entry;
    });
}

function readDocs(absDir, relDir) {
  const files = readdirSync(absDir).filter((f) => statSync(join(absDir, f)).isFile());
  return {
    brief: files.includes('BRIEF.md') ? `${relDir}/BRIEF.md` : null,
    // SPEC-<id>.md (feature-spec-generator) and bare SPEC.md (scaffold seed, production-seed-contract).
    specs: files
      .filter((f) => /^SPEC(-.*)?\.md$/.test(f))
      .sort(compareCodePoint)
      .map((f) => `${relDir}/${f}`),
    context: `${relDir}/CONTEXT.json`,
  };
}

/** quick_resume fields. A missing or out-of-vocabulary state is an error; the raw value is kept. */
function readQuickResume(qr, issue, extraStates = {}) {
  const rawState = qr?.current_state;
  let state = null;
  if (!nonEmptyString(rawState)) {
    issue('error', 'CONTEXT_MISSING_STATE', 'quick_resume.current_state 가 없습니다');
  } else {
    state = rawState;
    if (!FEATURE_STATES.includes(rawState) && !Object.hasOwn(extraStates, rawState)) {
      issue(
        'error',
        'STATE_UNKNOWN',
        `quick_resume.current_state "${rawState}" 는 허용된 상태가 아닙니다: ${FEATURE_STATES.join(', ')}`,
      );
    }
  }
  return {
    state,
    blockers: (Array.isArray(qr?.blockers) ? qr.blockers : []).filter((b) => nonEmptyString(b)),
    currentTask: nonEmptyString(qr?.current_task),
    nextActions: (Array.isArray(qr?.next_actions) ? qr.next_actions : []).filter((a) => nonEmptyString(a)),
  };
}

/** CONTEXT.history as the viewer's timeline: entries without a target state are dropped, order is kept as written. */
function readHistory(history) {
  return (Array.isArray(history) ? history : [])
    .filter((h) => isObject(h) && nonEmptyString(h.to_state))
    .map((h) => ({
      at: nonEmptyString(h.at),
      from: nonEmptyString(h.from_state),
      to: h.to_state,
      note: nonEmptyString(h.note),
    }));
}

/** ui_approval as the step engine reads it; deprecated wireframe-era keys are not surfaced. */
function readUiApproval(ui) {
  if (!isObject(ui) || !nonEmptyString(ui.status)) return null;
  return {
    status: ui.status,
    approvedAt: nonEmptyString(ui.approved_at),
    rejectedReason: nonEmptyString(ui.rejected_reason),
    revisionCount: typeof ui.revision_count === 'number' ? ui.revision_count : 0,
    note: nonEmptyString(ui.evidence?.note),
  };
}

/**
 * Every state the feature has been in, as far as its CONTEXT says: history targets plus the current
 * state. Feature steps read F5/F6 from it, because a Done state alone does not say a review happened.
 */
function readReachedStates(history, state) {
  return [...new Set([...history.map((h) => h.to), ...(state ? [state] : [])])].sort(compareCodePoint);
}

/** A state its own CONTEXT contradicts: a warning, not an error, because the state is still shown as written. */
function warnInconsistentState({ state, percentage, blockers }, issue) {
  if (state === 'Done' && percentage < 100) {
    issue('warning', 'DONE_INCOMPLETE', `상태는 Done 인데 progress.percentage 가 ${percentage} 입니다`);
  }
  if (state === 'Blocked' && blockers.length === 0) {
    issue('warning', 'BLOCKED_NO_BLOCKERS', '상태는 Blocked 인데 quick_resume.blockers 가 비어 있습니다');
  }
}

/** Artifact fields the feature steps read; a missing or malformed artifacts block reads as nothing recorded. */
function readArtifacts(artifacts) {
  const screens = artifacts?.screens;
  const specValidation = artifacts?.spec_validation;
  return {
    artifactsScreens: Array.isArray(screens) ? screens.filter((s) => typeof s === 'string') : null,
    artifactsSpec: nonEmptyString(artifacts?.spec),
    specLockedAt: nonEmptyString(artifacts?.spec_locked_at),
    specValidation: nonEmptyString(isObject(specValidation) ? specValidation.verdict : specValidation),
  };
}

function readReferences(references) {
  if (!isObject(references)) return null;
  const out = {};
  if (references.related_code !== undefined) out.related_code = references.related_code;
  if (Array.isArray(references.tests)) out.tests = references.tests;
  if (Array.isArray(references.contracts)) out.contracts = references.contracts;
  if (Array.isArray(references.migrations)) out.migrations = references.migrations;
  if (Array.isArray(references.edge_functions)) out.edge_functions = references.edge_functions;
  if (Array.isArray(references.db_tables)) out.db_tables = references.db_tables;
  return Object.keys(out).length > 0 ? out : null;
}

function readPriority(priority) {
  return {
    rice: typeof priority?.adjusted_score === 'number' ? priority.adjusted_score : null,
    phase: nonEmptyString(priority?.phase),
  };
}

function resolveFeatureDomain(dirName, ctxDomain, inferredDomain, placement) {
  return placement.get(dirName) ?? nonEmptyString(ctxDomain) ?? inferredDomain ?? null;
}

function readSuccessCriteria(raw) {
  return Array.isArray(raw) ? raw.filter((s) => nonEmptyString(s)) : [];
}

function formatContextReadError(read) {
  if (read && read.ok) return 'CONTEXT.json 이 JSON 객체가 아닙니다';
  return `CONTEXT.json 이 올바른 JSON 이 아닙니다: ${read?.error ?? 'not found'}`;
}

function loadFeature(root, entry, placement, issues, extraStates) {
  const { dirName, relDir, inferredDomain } = entry;
  const contextPath = `${relDir}/CONTEXT.json`;
  const issue = (severity, code, message) =>
    issues.push({ severity, code, featureId: dirName, path: contextPath, message });

  const read = readJson(join(root, contextPath));
  if (!read?.ok || !isObject(read.value)) {
    issue('error', 'CONTEXT_PARSE', formatContextReadError(read));
    return null;
  }
  const ctx = read.value;
  const { state, blockers, currentTask, nextActions } = readQuickResume(
    isObject(ctx.quick_resume) ? ctx.quick_resume : null,
    issue,
    extraStates,
  );
  const percentage = typeof ctx.progress?.percentage === 'number' ? ctx.progress.percentage : 0;
  warnInconsistentState({ state, percentage, blockers }, issue);

  const history = readHistory(ctx.history);
  return {
    id: dirName,
    dirName,
    relDir,
    title: nonEmptyString(ctx.title) ?? dirName,
    domain: resolveFeatureDomain(dirName, ctx.domain, inferredDomain, placement),
    state,
    percentage,
    frs: readFrs(ctx.progress),
    blockers,
    currentTask,
    nextActions,
    history,
    why: nonEmptyString(ctx.why),
    successCriteria: readSuccessCriteria(ctx.success_criteria),
    docs: readDocs(join(root, relDir), relDir),
    references: readReferences(ctx.references),
    ...readArtifacts(ctx.artifacts),
    nextPipeline: recommendPipeline({ state, percentage }),
    uiApproval: readUiApproval(ctx.ui_approval),
    completionVerdict: nonEmptyString(ctx.completion_contract?.verdict),
    reachedStates: readReachedStates(history, state),
    // RICE from priority-analyzer: the guide orders feature work by it (DESIGN builder-step-map §5.4).
    ...readPriority(ctx.priority),
  };
}

function resolveDiscoveryLayout(root, config, opts) {
  const explicitDir = nonEmptyString(opts.featuresDir);
  const configFeaturesDir = nonEmptyString(config.paths?.docs_features);
  const configDomainsDir = nonEmptyString(config.paths?.docs_domains);
  const explicitLayout = nonEmptyString(opts.featureLayout) ?? nonEmptyString(config.feature_layout);

  if (explicitDir) {
    const featuresDir = toPosix(explicitDir);
    return {
      layout: explicitLayout === 'domain-capabilities' ? 'domain-capabilities' : 'flat',
      featuresDir,
      domainsDir: explicitLayout === 'domain-capabilities' ? featuresDir : null,
    };
  }

  if (explicitLayout === 'domain-capabilities' || configDomainsDir) {
    const domainsDir = toPosix(configDomainsDir ?? DEFAULT_DOMAINS_DIR);
    return { layout: 'domain-capabilities', featuresDir: domainsDir, domainsDir };
  }

  const featuresDir = toPosix(configFeaturesDir ?? DEFAULT_FEATURES_DIR);
  if (listFeatureDirs(join(root, featuresDir)).length > 0) {
    return { layout: 'flat', featuresDir, domainsDir: null };
  }

  // Auto-detect hierarchical docs/domains/*/capabilities/* when flat docs/features/ has no features.
  if (!configFeaturesDir && listDomainCapabilityEntries(root, DEFAULT_DOMAINS_DIR).length > 0) {
    return {
      layout: 'domain-capabilities',
      featuresDir: DEFAULT_DOMAINS_DIR,
      domainsDir: DEFAULT_DOMAINS_DIR,
    };
  }

  return { layout: 'flat', featuresDir, domainsDir: null };
}

/**
 * @param {string} root project root (absolute)
 * @param {{ featuresDir?: string, featureLayout?: string }} [opts] featuresDir overrides project-config paths.docs_features
 */
export function loadProject(root, opts = {}) {
  const issues = [];
  const config = readProjectConfig(root, issues);
  const extraStates = readExtraStates(config);
  const indexMode = readIndexMode(config);
  const { layout, featuresDir, domainsDir } = resolveDiscoveryLayout(root, config, opts);

  const { domains: mapDomains, placement } = readDomainMap(root, featuresDir, issues);

  let entries =
    layout === 'domain-capabilities'
      ? listDomainCapabilityEntries(root, domainsDir ?? featuresDir)
      : listFeatureDirs(join(root, featuresDir)).map((dirName) => ({
          dirName,
          relDir: `${featuresDir}/${dirName}`,
          inferredDomain: null,
        }));

  if (layout === 'flat' && !nonEmptyString(opts.featuresDir) && !nonEmptyString(config.feature_layout)) {
    const capEntries = listDomainCapabilityEntries(root, DEFAULT_DOMAINS_DIR);
    if (capEntries.length > 0) {
      const seen = new Set(entries.map((e) => e.dirName));
      entries = [...entries, ...capEntries.filter((e) => !seen.has(e.dirName))].sort((a, b) =>
        compareCodePoint(a.dirName, b.dirName),
      );
    }
  }

  const features = entries
    .map((entry) => loadFeature(root, entry, placement, issues, extraStates))
    .filter(Boolean);

  const known = new Set(mapDomains.map((d) => d.id));
  const extra = [...new Set(features.map((f) => f.domain).filter((d) => d && !known.has(d)))]
    .sort(compareCodePoint)
    .map((id) => ({ id, name: id }));
  const domains = [...mapDomains, ...extra].map((d) => ({
    ...d,
    featureIds: features.filter((f) => f.domain === d.id).map((f) => f.id),
  }));

  return {
    project: {
      name: nonEmptyString(config.project_name) ?? basename(root),
      platform: nonEmptyString(config.platform),
      featuresDir,
      commands: isObject(config.commands) ? config.commands : {},
    },
    featureMap: {
      layout,
      indexMode,
      extraStates,
      domainsDir,
    },
    domains,
    features,
    // Sorted so `check --json` output is identical for identical sources, whatever the read order.
    issues: issues.sort(
      (a, b) =>
        compareCodePoint(a.path, b.path) ||
        compareCodePoint(a.code, b.code) ||
        compareCodePoint(String(a.featureId), String(b.featureId)),
    ),
  };
}
