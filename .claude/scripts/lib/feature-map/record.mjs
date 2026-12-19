/**
 * record: the viewer's review packet written into CONTEXT.json#ui_approval (DESIGN builder-step-map §5.7).
 *
 * Why this is the only write path: the viewer page cannot write files, and a skill that edits
 * ui_approval by hand drifts from what the builder judged on screen. The packet is validated whole
 * before anything is written: one bad item (unknown feature, fix without a note) aborts every write,
 * so a builder never ends up with half a review recorded and the rest silently dropped.
 *
 * What it never does: transition state (approval is a record, the pipeline owns state), write a
 * hash key (the blueprint hashes are not computed here, so they stay null rather than guessed), or
 * add a deprecated wireframe-era key (one already present is kept, so an old record still validates).
 *
 * Journey declarations (packet.journey[]) go to docs/brief2dev/product-lifecycle.json: the facts no
 * evidence file can supply (launch date, D7/D30 signal reviews, phase transitions, builder/startup
 * mode). A declared launch date is never moved: a second, different date is an error, because the
 * journey's D7/D30 windows are counted from it. The file is created from an empty seed when absent.
 *
 * Writes go through temp + rename in the same directory: a crash mid-write leaves the old file, not
 * a truncated one. atomic-fs is not imported because this module ships alone to generated projects
 * and transplant targets (boundary-uniform: node built-ins and relative imports only).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { loadProject } from './model.mjs';
import { PRODUCT_PATHS, parseLifecycle } from './sources.mjs';

export const PACKET_VERSION = 'feature-map-review/v1';
const RECORDED_BY = 'feature-map record';
const VERDICT_STATUS = { ok: 'approved', fix: 'rejected', hold: 'in_review' };
const DECLARATIONS = new Set(['launched', 'signal_review', 'phase', 'mode']);
const SIGNAL_WINDOWS = new Set(['D7', 'D30']);
const MODES = new Set(['builder', 'startup']);
// Who approved, from approval-policy decide: T1 = the policy auto-approved, T2 = a person judged it.
const TIERS = new Set(['T1', 'T2']);
const EMPTY_LIFECYCLE = { schema_version: '1.0', launched_at: null, mode: null, signal_reviews: [], phase_history: [] };

const noteOf = (item) => (typeof item.note === 'string' && item.note.trim() ? item.note.trim() : null);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.length > 0;

function approvalAfter(ui, { status, verdict, note, now, tier }) {
  const revisions = typeof ui.revision_count === 'number' ? ui.revision_count : 0;
  return {
    ...ui,
    status,
    approved_ui_hash: ui.approved_ui_hash ?? null,
    approved_screens: ui.approved_screens ?? null,
    approved_nav_hash: ui.approved_nav_hash ?? null,
    approved_at: verdict === 'ok' ? now : null,
    rejected_reason: verdict === 'fix' ? note : null,
    revision_count: revisions + (verdict === 'fix' ? 1 : 0),
    last_updated_at: now,
    evidence: { recorded_by: RECORDED_BY, note, ...(tier ? { tier } : {}) },
  };
}

/** The new ui_approval, or null when the record already says this verdict with this note. */
function nextApproval(current, verdict, note, now, packetTier) {
  const ui = isObject(current) ? current : {};
  const status = VERDICT_STATUS[verdict];
  const recordedNote = ui.evidence?.note ?? null;
  const recordedTier = ui.evidence?.tier ?? null;
  const sameStatus = ui.status === status;
  // A packet without a tier (every viewer packet) says nothing about who approved: keep the recorded one,
  // so a stale re-send neither erases the tier nor counts as a new approval.
  const tier = packetTier ?? (sameStatus ? recordedTier : null);
  if (sameStatus && recordedNote === note && recordedTier === tier) return null;
  return approvalAfter(ui, { status, verdict, note, now, tier });
}

function readJson(file) {
  try {
    return { value: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (err) {
    return { error: err.message };
  }
}

function itemErrors(items, byId) {
  const errors = [];
  const seen = new Set();
  for (const [i, item] of items.entries()) {
    const id = item?.feature_id;
    const where = `items[${i}] ${id ?? '(no feature_id)'}`;
    if (!byId.has(id)) errors.push(`${where}: unknown feature`);
    if (!Object.hasOwn(VERDICT_STATUS, item?.verdict)) errors.push(`${where}: unknown verdict ${item?.verdict}`);
    else if (item.verdict === 'fix' && !noteOf(item)) errors.push(`${where}: a fix verdict needs a note`);
    if (isObject(item) && 'tier' in item && !TIERS.has(item.tier)) errors.push(`${where}: tier must be T1 or T2, got ${item.tier}`);
    if (seen.has(id)) errors.push(`${where}: appears twice`);
    seen.add(id);
  }
  return errors;
}

/** Checks that depend on which kind of declaration it is; launched carries nothing beyond `at`. */
const KIND_ERRORS = {
  launched: () => null,
  signal_review(d, where) {
    if (!SIGNAL_WINDOWS.has(d.window)) return `${where}: window must be D7 or D30, got ${d.window}`;
    if ('metrics' in d && !isObject(d.metrics)) return `${where}: metrics must be an object`;
    return null;
  },
  phase(d, where) {
    if (!isText(d.to)) return `${where}: a phase declaration needs to`;
    if (!(d.from == null || typeof d.from === 'string')) return `${where}: from must be a string or null`;
    return null;
  },
  mode: (d, where) => (MODES.has(d.mode) ? null : `${where}: mode must be builder or startup, got ${d.mode}`),
};

function declarationError(d, i) {
  const where = `journey[${i}]`;
  if (!isObject(d)) return `${where} is not an object`;
  if (!DECLARATIONS.has(d.declare)) return `${where}: unknown declare ${d.declare}`;
  if (!isText(d.at)) return `${where}: at must be a non-empty date`;
  if ('note' in d && typeof d.note !== 'string') return `${where}: note must be a string`;
  return KIND_ERRORS[d.declare](d, where);
}


/**
 * Applies the declarations to a copy of the lifecycle. Returns the copy (null when nothing changed),
 * the declarations already recorded, and the ones that contradict the record.
 */
function nextLifecycle(current, declarations) {
  const doc = structuredClone(current);
  const skipped = [];
  const errors = [];
  let changed = false;
  for (const [i, d] of declarations.entries()) {
    const note = d.note ?? '';
    const label = `journey[${i}] ${d.declare}`;
    if (d.declare === 'launched') {
      if (doc.launched_at === d.at) skipped.push(label);
      else if (doc.launched_at) errors.push(`${label}: launch is already declared at ${doc.launched_at}`);
      else {
        doc.launched_at = d.at;
        changed = true;
      }
    } else if (d.declare === 'signal_review') {
      if (doc.signal_reviews.some((r) => r.window === d.window)) skipped.push(label);
      else {
        doc.signal_reviews.push({ at: d.at, window: d.window, note, ...(d.metrics ? { metrics: d.metrics } : {}) });
        changed = true;
      }
    } else if (d.declare === 'phase') {
      const entry = { at: d.at, from: d.from ?? null, to: d.to, note };
      const same = (p) => p.at === entry.at && p.from === entry.from && p.to === entry.to;
      if (doc.phase_history.some(same)) skipped.push(label);
      else {
        doc.phase_history.push(entry);
        changed = true;
      }
    } else if (doc.mode === d.mode) skipped.push(label);
    else {
      doc.mode = d.mode;
      changed = true;
    }
  }
  return { doc: changed ? doc : null, skipped, errors };
}

function packetError(packet) {
  if (!isObject(packet) || packet.packet !== PACKET_VERSION) return `packet must be ${PACKET_VERSION}`;
  if (!Array.isArray(packet.items)) return 'packet.items must be an array';
  if (!Array.isArray(packet.journey ?? [])) return 'packet.journey must be an array';
  return null;
}

function approvalWrites(root, model, byId, items, now) {
  const out = { writes: [], skipped: [], errors: [] };
  for (const item of items) {
    const feat = byId.get(item.feature_id);
    const featDir = feat.relDir ?? `${model.project.featuresDir}/${feat.dirName}`;
    const path = `${featDir}/CONTEXT.json`;
    const { value: ctx, error } = readJson(join(root, path));
    if (!isObject(ctx)) {
      out.errors.push(`${path}: ${error ?? 'not a JSON object'}`);
      continue;
    }
    const before = ctx.ui_approval ?? null;
    const after = nextApproval(before, item.verdict, noteOf(item), now, item.tier ?? null);
    if (after) out.writes.push({ path, field: 'ui_approval', before, after });
    else out.skipped.push(item.feature_id);
  }
  return out;
}

/** The recorded lifecycle (null when the file does not exist yet), or the reason it cannot be read. */
function readLifecycle(root) {
  const file = join(root, PRODUCT_PATHS.lifecycle);
  if (!existsSync(file)) return { before: null };
  const { value, error } = readJson(file);
  const parsed = error ? { ok: false, error } : parseLifecycle(value);
  return parsed.ok ? { before: parsed.value } : { error: `${PRODUCT_PATHS.lifecycle}: ${parsed.error}` };
}

/**
 * @param {string} root project root
 * @param {unknown} packet parsed review packet
 * @param {{ now?: string, featuresDir?: string, featureLayout?: string }} [opts]
 * @returns {{ ok: true, writes: { path: string, field: string|null, before: object|null, after: object }[], skipped: string[] }
 *          | { ok: false, errors: string[] }}
 *   field names the CONTEXT.json key a write replaces; null replaces the whole file.
 */
export function planRecord(root, packet, opts = {}) {
  const now = opts.now ?? new Date().toISOString();
  const invalid = packetError(packet);
  if (invalid) return { ok: false, errors: [invalid] };
  const declarations = packet.journey ?? [];
  const model = loadProject(root, {
    featuresDir: opts.featuresDir,
    featureLayout: opts.featureLayout,
  });
  const byId = new Map(model.features.map((f) => [f.id, f]));
  const errors = [...itemErrors(packet.items, byId), ...declarations.map(declarationError).filter(Boolean)];
  if (errors.length) return { ok: false, errors };

  const { writes, skipped, errors: readErrors } = approvalWrites(root, model, byId, packet.items, now);
  errors.push(...readErrors);
  if (declarations.length) {
    const { before, error } = readLifecycle(root);
    if (error) errors.push(error);
    if (!errors.length) {
      const next = nextLifecycle(before ?? EMPTY_LIFECYCLE, declarations);
      errors.push(...next.errors);
      skipped.push(...next.skipped);
      if (next.doc) writes.push({ path: PRODUCT_PATHS.lifecycle, field: null, before, after: next.doc });
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, writes, skipped };
}


/**
 * Writes each planned change; inside a CONTEXT.json every other key keeps its value and order.
 * All or nothing across files: every temp file is written before any rename, and a failed rename puts back
 * the files already replaced. Throws an Error whose message starts with "write failed" after cleaning up.
 */
export function applyRecord(root, plan) {
  const staged = [];
  const dropTemps = () => staged.forEach(({ tmp }) => rmSync(tmp, { force: true }));
  try {
    for (const { path, field, after } of plan.writes) {
      const file = join(root, path);
      const original = existsSync(file) ? readFileSync(file) : null;
      let doc = after;
      if (field) {
        doc = JSON.parse(original.toString('utf8'));
        doc[field] = after;
      }
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      staged.push({ file, tmp, original });
      writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
    }
  } catch (err) {
    dropTemps();
    throw new Error(`write failed, nothing changed: ${err.message}`);
  }
  const done = [];
  try {
    for (const entry of staged) {
      renameSync(entry.tmp, entry.file);
      done.push(entry);
    }
  } catch (err) {
    dropTemps();
    for (const { file, original } of done) {
      if (original === null) rmSync(file, { force: true });
      else writeFileSync(file, original);
    }
    throw new Error(`write failed, earlier writes restored: ${err.message}`);
  }
}
