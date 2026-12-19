/**
 * Product sources: the files the journey steps (J1–J9) are derived from, read as plain data.
 *
 * Lenient read, warning report: a missing file is simply null (that step is not reached yet), and a
 * broken one becomes a SOURCE_PARSE warning so one bad file never hides the rest of the journey
 * (DESIGN builder-step-map §5.3). Warnings, not errors: these files belong to the product, not to
 * the feature map, so `check` must not fail a project for them.
 *
 * parseLifecycle is a hand-written twin of data/schemas/product-lifecycle.schema.json because this
 * module may only import node built-ins (bundle boundary); a test runs both over the same samples.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PRODUCT_PATHS = Object.freeze({
  brief: 'project-brief.json',
  dashboard: 'docs/brief2dev/decision-dashboard.json',
  validationPlan: 'docs/VALIDATION-PLAN.md',
  postLaunch: 'docs/analysis/post-launch-decision.json',
  lifecycle: 'docs/brief2dev/product-lifecycle.json',
  active: '.brief2dev/run/active.json', // @layout-resolver-allow: lib/feature-map is node-only and portable (P2/P3 have no layout-resolver)
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.length > 0;
const isTextOrNull = (v) => v === null || isText(v);
const SIGNAL_WINDOWS = new Set(['D7', 'D30']);
// Template literals on purpose: the bundle boundary test scans for a quoted from-string as an import specifier.
const PHASE_ENTRY_KEYS = [`at`, `from`, `to`, `note`];
const LIFECYCLE_KEYS = ['schema_version', 'launched_at', 'mode', 'signal_reviews', 'phase_history'];

function onlyKeys(obj, allowed, where) {
  const extra = Object.keys(obj).find((k) => !allowed.includes(k));
  return extra ? `${where} has unknown key "${extra}"` : null;
}

function signalReviewError(r, i) {
  const where = `signal_reviews[${i}]`;
  if (!isObject(r)) return `${where} is not an object`;
  const extra = onlyKeys(r, ['at', 'window', 'note', 'metrics'], where);
  if (extra) return extra;
  if (!isText(r.at)) return `${where}.at must be a non-empty string`;
  if (!SIGNAL_WINDOWS.has(r.window)) return `${where}.window must be D7 or D30`;
  if (typeof r.note !== 'string') return `${where}.note must be a string`;
  if ('metrics' in r && !isObject(r.metrics)) return `${where}.metrics must be an object`;
  return null;
}

function phaseEntryError(p, i) {
  const where = `phase_history[${i}]`;
  if (!isObject(p)) return `${where} is not an object`;
  const extra = onlyKeys(p, PHASE_ENTRY_KEYS, where);
  if (extra) return extra;
  if (!isText(p.at)) return `${where}.at must be a non-empty string`;
  if (!(p.from === null || typeof p.from === 'string')) return `${where}.from must be a string or null`;
  if (!isText(p.to)) return `${where}.to must be a non-empty string`;
  if (typeof p.note !== 'string') return `${where}.note must be a string`;
  return null;
}

/** @returns {{ ok: true, value: object } | { ok: false, error: string }} */
export function parseLifecycle(value) {
  const fail = (error) => ({ ok: false, error });
  if (!isObject(value)) return fail('lifecycle is not a JSON object');
  const missing = LIFECYCLE_KEYS.find((k) => !(k in value));
  if (missing) return fail(`lifecycle is missing "${missing}"`);
  const extra = onlyKeys(value, LIFECYCLE_KEYS, 'lifecycle');
  if (extra) return fail(extra);
  if (typeof value.schema_version !== 'string' || !/^1\.\d+(\.\d+)?$/.test(value.schema_version))
    return fail('schema_version must be a 1.x semver string');
  if (!isTextOrNull(value.launched_at)) return fail('launched_at must be a non-empty string or null');
  if (!isTextOrNull(value.mode)) return fail('mode must be a non-empty string or null');
  if (!Array.isArray(value.signal_reviews)) return fail('signal_reviews must be an array');
  if (!Array.isArray(value.phase_history)) return fail('phase_history must be an array');
  const error =
    value.signal_reviews.map(signalReviewError).find(Boolean) ?? value.phase_history.map(phaseEntryError).find(Boolean);
  return error ? fail(error) : { ok: true, value };
}

function readJsonSource(root, path, issues) {
  const file = join(root, path);
  if (!existsSync(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    if (isObject(value)) return value;
    issues.push({ severity: 'warning', code: 'SOURCE_PARSE', path, message: `${path} 가 JSON 객체가 아닙니다` });
  } catch (err) {
    issues.push({ severity: 'warning', code: 'SOURCE_PARSE', path, message: `${path} 가 올바른 JSON 이 아닙니다: ${err.message}` });
  }
  return null;
}

/**
 * @param {string} root project root
 * @returns {{ brief: object|null, dashboard: object|null, validationPlan: boolean,
 *   postLaunchDecision: object|null, lifecycle: object|null, active: object|null, issues: object[] }}
 */
export function readProductSources(root) {
  const issues = [];
  const read = (key) => readJsonSource(root, PRODUCT_PATHS[key], issues);
  const brief = read('brief');
  const dashboard = read('dashboard');
  const postLaunchDecision = read('postLaunch');
  const rawLifecycle = read('lifecycle');
  const active = read('active');

  let lifecycle = null;
  if (rawLifecycle) {
    const parsed = parseLifecycle(rawLifecycle);
    if (parsed.ok) lifecycle = parsed.value;
    else
      issues.push({
        severity: 'warning',
        code: 'LIFECYCLE_INVALID',
        path: PRODUCT_PATHS.lifecycle,
        message: `${PRODUCT_PATHS.lifecycle}: ${parsed.error}`,
      });
  }

  return {
    brief,
    dashboard,
    validationPlan: existsSync(join(root, PRODUCT_PATHS.validationPlan)),
    postLaunchDecision,
    lifecycle,
    active,
    issues,
  };
}
