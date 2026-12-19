/**
 * Human Dossier projection for feature-map (ported & adapted from learn_korean spec_human.mjs).
 *
 * Extracts structured FR cards (summary, BDD Acceptance Criteria, Edge Cases, Exception Flows,
 * implementation files), @contract:* summary, Why/Success provenance, and progress_drift.
 *
 * Boundary-uniform: Node built-ins and relative imports inside lib/feature-map/ only.
 */

import { compareCodePoint } from './vocab.mjs';

const MAX_CELL = 240;
const MAX_TABLE_ROWS = 30;
const MAX_TABLES_PER_SECTION = 6;
const MAX_NOTE_LEN = 300;
const MAX_SUMMARY = 400;
const MAX_AC = 16;
const MAX_EC = 10;
const MAX_EF = 10;
export const PROGRESS_DRIFT_TOLERANCE_PP = 10;

export function cleanInline(value, maxLen = MAX_CELL) {
  const text = String(value || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\\\|/g, '|')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '\\|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  return cells.map((c) => cleanInline(c));
}

const isTableLine = (line) => /^\s*\|.*\|\s*$/.test(line);
const isSeparator = (line) => /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes('-');

function collectTableRows(lines, startIdx, maxRows) {
  const rows = [];
  let j = startIdx;
  let total = 0;
  for (; j < lines.length && isTableLine(lines[j]); j += 1) {
    total += 1;
    if (rows.length < maxRows) rows.push(splitTableRow(lines[j]));
  }
  return { rows, nextIdx: j, truncated: total > rows.length ? total - rows.length : 0 };
}

function updateCaptionPara(line, lastPara) {
  const t = line.trim();
  if (/^#/.test(t)) return '';
  if (t) return cleanInline(t.replace(/^(?:[-*]\s+|>\s*)/, ''), 160);
  return lastPara;
}

export function parseMarkdownTables(
  text,
  { maxTables = MAX_TABLES_PER_SECTION, maxRows = MAX_TABLE_ROWS } = {},
) {
  if (!text) return [];
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const tables = [];
  let inFence = false;
  let lastPara = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (isTableLine(line) && i + 1 < lines.length && isSeparator(lines[i + 1])) {
      const { rows, nextIdx, truncated } = collectTableRows(lines, i + 2, maxRows);
      tables.push({ caption: lastPara, headers: splitTableRow(line), rows, truncated });
      lastPara = '';
      i = nextIdx - 1;
      if (tables.length >= maxTables) break;
      continue;
    }
    lastPara = updateCaptionPara(line, lastPara);
  }
  return tables;
}

export function extractSpecSections(specText, sectionPrefix) {
  if (!specText || !sectionPrefix) return '';
  const escaped = String(sectionPrefix).replace(/\./g, '\\.');
  const startRe = new RegExp(`^#{2,4}\\s*${escaped}(?:\\.\\d+)*\\b`);
  const anyHeadingRe = /^#{1,6}\s/;
  const out = [];
  let collecting = false;
  for (const line of String(specText).replace(/\r\n?/g, '\n').split('\n')) {
    if (anyHeadingRe.test(line)) {
      collecting = startRe.test(line);
      continue;
    }
    if (collecting) out.push(line);
  }
  return out.join('\n');
}

function extractNotes(text, limit = 3) {
  if (!text) return [];
  const out = [];
  let inFence = false;
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const t = raw.trim();
    if (!t || /^#/.test(t) || isTableLine(t) || /^---+$/.test(t)) continue;
    const cleaned = cleanInline(
      t.replace(/^>\s*/, '').replace(/^[-*]\s+/, '').replace(/^⚠️\s*/, ''),
      MAX_NOTE_LEN,
    );
    if (cleaned && !/^(\*\*)?(수용 기준|Acceptance|Edge Cases|Exception Flows|Logic)/i.test(cleaned)) {
      out.push(cleaned);
    }
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Normalize an FR key to match CONTEXT.json progress.details keys when possible, or canonical FR-NNN.
 */
export function normalizeFrKey(featureId, rawKey, knownIds = []) {
  const raw = String(rawKey ?? '').trim().toUpperCase();
  if (!raw) return null;
  if (knownIds.includes(raw)) return raw;
  const m = raw.match(/^FR[-_]?(\d+)(?:[-_](.+))?$/i);
  if (!m) return null;
  const digits = m[1];
  const featNum = String(featureId || '').match(/^\d+/)?.[0] ?? '';
  const feat3 = featNum ? featNum.padStart(3, '0') : '';
  const candidates = [
    `FR-${digits}`,
    feat3 && !digits.startsWith(feat3) ? `FR-${feat3}${digits.padStart(2, '0')}` : null,
  ].filter(Boolean);
  for (const c of candidates) {
    if (knownIds.includes(c)) return c;
  }
  return `FR-${digits}${m[2] ? `-${m[2].replace(/_/g, '-')}` : ''}`;
}

const FR_HEADING_RE = /^(#{2,4})\s*(FR-[\w-]+)\s*(?:[:：]|\(([^)]+)\)\s*[:：]?)\s*(.*)$/;
const FR_BULLET_RE = /^\s*[-*]\s+\*\*(FR-[\w-]+)(?:\s*\(([^)]+)\))?\*\*\s*[:：]\s*(.+)$/;
const FILE_PATH_RE =
  /`([^`\s]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|dart|sql|json|md|css|scss|yaml|yml))`/g;

/**
 * Split SPEC text into FR blocks keyed by FR id.
 * Supports both heading blocks (`### FR-001: Name`) and bullet definitions (`- **FR-00801 (Name)**: summary`).
 */
function openFrHeadingBlock(hm, featureId, knownIds, blocks) {
  const id = normalizeFrKey(featureId, hm[2], knownIds);
  if (!id || blocks.has(id)) return null;
  const block = {
    id,
    name: cleanInline(hm[3] || hm[4] || '', 120),
    level: hm[1].length,
    lines: [],
  };
  blocks.set(id, block);
  return block;
}

function openFrBulletBlock(bm, featureId, knownIds, blocks) {
  const id = normalizeFrKey(featureId, bm[1], knownIds);
  if (!id || blocks.has(id)) return null;
  const block = {
    id,
    name: cleanInline(bm[2] || '', 120),
    level: 99,
    lines: [`**설명**: ${bm[3].trim()}`],
  };
  blocks.set(id, block);
  return block;
}

function handleFrLine(line, featureId, knownIds, blocks, cur) {
  const hm = line.match(FR_HEADING_RE);
  if (hm) return openFrHeadingBlock(hm, featureId, knownIds, blocks);
  const bm = line.match(FR_BULLET_RE);
  if (bm) return openFrBulletBlock(bm, featureId, knownIds, blocks) || cur;
  const anyHeading = line.match(/^(#{1,6})\s/);
  if (anyHeading && cur && anyHeading[1].length <= cur.level) return null;
  if (cur) cur.lines.push(line);
  return cur;
}

export function splitFrBlocks(specText, featureId = '', knownIds = []) {
  const blocks = new Map();
  if (!specText) return blocks;
  const lines = String(specText).replace(/\r\n?/g, '\n').split('\n');
  let cur = null;
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      if (cur) cur.lines.push(line);
      continue;
    }
    if (inFence) {
      if (cur) cur.lines.push(line);
      continue;
    }
    cur = handleFrLine(line, featureId, knownIds, blocks, cur);
  }

  return new Map([...blocks].map(([id, b]) => [id, { name: b.name, body: b.lines.join('\n') }]));
}

const col = (headers, re, skip = []) => headers.findIndex((h, i) => !skip.includes(i) && re.test(h));
const DESC_LABEL = '\\*\\*(?:설명|Description|목적|개요)\\*\\*';
const DRAFT_RE = '(\\s*_\\(AI 초안(?: · 반려: ([^)]*))?\\)_)?';
const DESC_ROW_RE = new RegExp(`^\\|\\s*${DESC_LABEL}${DRAFT_RE}\\s*\\|\\s*(.+?)\\s*\\|\\s*$`, 'm');
const DESC_INLINE_RE = new RegExp(`^${DESC_LABEL}${DRAFT_RE}\\s*[:：]\\s*(.+)$`, 'm');

/**
 * Parse a single FR markdown body into `{ summary, desc_state, desc_reject_reason?, acceptance[], edge_cases[], exceptions[], files[] }`.
 */
function parseFrDescription(body, detail) {
  const labeled = body.match(DESC_ROW_RE) || body.match(DESC_INLINE_RE);
  if (labeled) {
    detail.summary = cleanInline(labeled[3], MAX_SUMMARY);
    if (!detail.summary) return;
    if (labeled[2] !== undefined) {
      detail.desc_state = 'ai_rejected';
      detail.desc_reject_reason = cleanInline(labeled[2], 200);
    } else {
      detail.desc_state = labeled[1] ? 'ai_draft' : 'human';
    }
    return;
  }
  const para = body
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !/^[|#`>\-*]/.test(l) && !/^\*\*/.test(l) && !/^\d+\.\s/.test(l));
  if (para) {
    detail.summary = cleanInline(para, MAX_SUMMARY);
    detail.desc_state = 'human';
  }
}

function appendAcceptanceRowsFromTable(table, acceptance) {
  const h = table.headers;
  const gi = col(h, /given|사전조건|전제/i);
  const ti = col(h, /then|기대|결과/i, [gi]);
  if (gi < 0 || ti < 0) return false;
  const wi = col(h, /when|행동|트리거|입력/i, [gi, ti]);
  const ai = col(h, /^ac$|^id$/i);
  const oi = col(h, /관측점|observation|observability|verification/i, [gi, wi, ti, ai]);
  for (const r of table.rows) {
    if (acceptance.length >= MAX_AC) break;
    const entry = {
      id: ai >= 0 ? r[ai] || '' : '',
      given: r[gi] || '',
      when: wi >= 0 ? r[wi] || '' : '',
      then: r[ti] || '',
    };
    if (oi >= 0 && r[oi]) entry.observation = r[oi].replace(/^`+|`+$/g, '').trim();
    acceptance.push(entry);
  }
  return true;
}

function appendExceptionRowsFromTable(table, exceptions) {
  const h = table.headers;
  const tri = col(h, /트리거|trigger/i);
  if (tri < 0) return;
  const fi = col(h, /사용자\s*피드백|feedback|사용자/i);
  const si = col(h, /시스템|처리|동작|system/i);
  const ri = col(h, /복구|recovery/i);
  for (const r of table.rows) {
    if (exceptions.length >= MAX_EF) break;
    exceptions.push({
      trigger: r[tri] || '',
      system: si >= 0 ? r[si] || '' : '',
      feedback: fi >= 0 ? r[fi] || '' : '',
      recovery: ri >= 0 ? r[ri] || '' : '',
    });
  }
}

export function parseFrDetail(body) {
  const detail = {
    summary: '',
    desc_state: 'missing',
    acceptance: [],
    edge_cases: [],
    exceptions: [],
    files: [],
  };
  if (!body) return detail;

  parseFrDescription(body, detail);
  detail.files = [...new Set([...body.matchAll(FILE_PATH_RE)].map((m) => m[1]))];

  for (const table of parseMarkdownTables(body, { maxTables: 8, maxRows: 20 })) {
    if (!appendAcceptanceRowsFromTable(table, detail.acceptance)) {
      appendExceptionRowsFromTable(table, detail.exceptions);
    }
  }

  if (!detail.acceptance.length) {
    for (const m of body.matchAll(/^\s*[-*]\s*\[[ xX]\]\s*(.+)$/gm)) {
      if (detail.acceptance.length >= MAX_AC) break;
      detail.acceptance.push({ id: '', given: '', when: '', then: cleanInline(m[1]) });
    }
  }
  for (const m of body.matchAll(/^\s*[-*]\s*(EC-?\d+)\s*[:：]\s*(.+)$/gm)) {
    if (detail.edge_cases.length >= MAX_EC) break;
    detail.edge_cases.push(`${m[1]}: ${cleanInline(m[2])}`);
  }
  return detail;
}

function parseContractAttrs(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z_][a-zA-Z0-9_-]*)=(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  let m;
  while ((m = re.exec(String(attrStr || ''))) !== null) {
    attrs[m[1]] = m[2] ?? m[3] ?? m[4];
  }
  return attrs;
}

/**
 * Self-contained parser for `<!-- @contract:* -->` blocks inside feature-map boundary.
 */
const CONTRACT_OPEN_RE = /<!--\s*@contract:([a-z-]+)\s+((?:[^>"']|"[^"]*"|'[^']*')*?)-->/;
const CONTRACT_CLOSE_RE = /<!--\s*@endcontract\s*-->/;

function applyContractFiles(summary, body) {
  for (const fm of body.matchAll(FILE_PATH_RE)) {
    if (!summary.files.includes(fm[1])) summary.files.push(fm[1]);
  }
  for (const f of parseFrDetail(body).files) {
    if (!summary.files.includes(f)) summary.files.push(f);
  }
}

const CONTRACT_BLOCK_HANDLERS = {
  traceability(summary, attrs) {
    if (attrs.mode) summary.traceabilityMode = attrs.mode;
  },
  files(summary, _attrs, body) {
    applyContractFiles(summary, body);
  },
  'json-schema'(summary, attrs) {
    if (!attrs.href) return;
    summary.schemas.push({
      id: attrs.id || '',
      href: attrs.href,
      direction: attrs.direction || 'both',
      fingerprint: attrs.fingerprint || attrs.sha1 || null,
    });
  },
  invariant(summary, attrs) {
    if (!attrs.id) return;
    summary.invariants.push({
      id: attrs.id,
      scope: attrs.scope || '',
      severity: attrs.severity || 'error',
    });
  },
  ac(summary, attrs, body) {
    if (!attrs.fr) return;
    const key = attrs.fr.toUpperCase();
    const list = summary.acContracts.get(key) ?? [];
    list.push(...parseFrDetail(body).acceptance);
    summary.acContracts.set(key, list);
  },
  'out-of-scope'(summary, _attrs, body) {
    for (const item of body.matchAll(/^\s*[-*]\s+(.+)$/gm)) {
      summary.outOfScope.push(cleanInline(item[1], 180));
    }
  },
};

function recordParsedContractBlock(summary, kind, attrs, body) {
  summary.totalBlocks += 1;
  CONTRACT_BLOCK_HANDLERS[kind]?.(summary, attrs, body);
}

function extractInlineContractBody(rawLine, fallback) {
  const rawOpen = rawLine.match(CONTRACT_OPEN_RE);
  if (!rawOpen) return fallback;
  const rawAfter = rawLine.slice(rawOpen.index + rawOpen[0].length);
  const rawClose = rawAfter.match(CONTRACT_CLOSE_RE);
  return rawClose ? rawAfter.slice(0, rawClose.index).trim() : fallback;
}

export function parseSpecContractsSummary(specText) {
  const summary = {
    traceabilityMode: null,
    files: [],
    schemas: [],
    invariants: [],
    acContracts: new Map(),
    outOfScope: [],
    totalBlocks: 0,
  };
  if (!specText) return summary;
  const lines = String(specText).replace(/\r\n?/g, '\n').split('\n');
  let open = null;
  let bodyLines = [];
  let inFence = false;

  for (const rawLine of lines) {
    if (/^\s*(```|~~~)/.test(rawLine)) {
      inFence = !inFence;
      if (open) bodyLines.push(rawLine);
      continue;
    }
    if (inFence) {
      if (open) bodyLines.push(rawLine);
      continue;
    }
    const stripped = rawLine.replace(/`[^`]*`/g, '');
    if (open) {
      if (CONTRACT_CLOSE_RE.test(stripped)) {
        recordParsedContractBlock(summary, open.kind, open.attrs, bodyLines.join('\n'));
        open = null;
        bodyLines = [];
      } else {
        bodyLines.push(rawLine);
      }
      continue;
    }
    const m = stripped.match(CONTRACT_OPEN_RE);
    if (!m) continue;
    const attrs = parseContractAttrs(m[2]);
    const afterOpen = stripped.slice(m.index + m[0].length);
    const sameClose = afterOpen.match(CONTRACT_CLOSE_RE);
    if (sameClose) {
      const body = extractInlineContractBody(rawLine, afterOpen.slice(0, sameClose.index).trim());
      recordParsedContractBlock(summary, m[1], attrs, body);
      continue;
    }
    open = { kind: m[1], attrs };
    bodyLines = [];
  }
  return summary;
}

function buildNormalizedAcMap(contracts, featureId, allKnownIds) {
  const acByNormalizedFr = new Map();
  for (const [frKey, acs] of contracts.acContracts) {
    const normalized = normalizeFrKey(featureId, frKey, allKnownIds) ?? frKey;
    const list = acByNormalizedFr.get(normalized) ?? [];
    list.push(...acs);
    acByNormalizedFr.set(normalized, list);
  }
  return acByNormalizedFr;
}

function mergeContractAcsIntoDetail(detail, contractAcs) {
  if (!contractAcs?.length) return;
  const existingIds = new Set(detail.acceptance.map((a) => a.id).filter(Boolean));
  for (const ac of contractAcs) {
    if (!ac.id || !existingIds.has(ac.id)) detail.acceptance.push(ac);
  }
}

export function parseSpecFrDetails(specText, featureId = '', knownIds = []) {
  const out = new Map();
  const blocks = splitFrBlocks(specText, featureId, knownIds);
  const contracts = parseSpecContractsSummary(specText);
  const allKnownIds = [...new Set([...blocks.keys(), ...knownIds])];
  const acByNormalizedFr = buildNormalizedAcMap(contracts, featureId, allKnownIds);

  for (const [id, blk] of blocks) {
    const detail = parseFrDetail(blk.body);
    detail.name = blk.name || '';
    const contractAcs = acByNormalizedFr.get(id.toUpperCase()) ?? acByNormalizedFr.get(id);
    mergeContractAcsIntoDetail(detail, contractAcs);
    out.set(id, detail);
  }

  for (const [normalized, acs] of acByNormalizedFr) {
    if (out.has(normalized)) continue;
    out.set(normalized, {
      name: '',
      summary: '',
      desc_state: 'missing',
      acceptance: acs,
      edge_cases: [],
      exceptions: [],
      files: [],
    });
  }

  return out;
}

export function deriveWhy(contextWhy, briefText, specText) {
  const own = cleanInline(contextWhy, 800);
  if (own) return { text: own, source: 'CONTEXT.json' };
  const goal = briefText && briefText.match(/^\s*[-*]\s*\*\*Core Goal\*\*\s*[:：]\s*(.+)$/m);
  if (goal) return { text: cleanInline(goal[1], 800), source: 'BRIEF.md' };
  if (briefText) {
    const briefWhy = extractSpecSections(briefText, '1');
    const bNotes = extractNotes(briefWhy, 2);
    if (bNotes.length) return { text: cleanInline(bNotes.join(' '), 800), source: 'BRIEF.md' };
  }
  const s11 = extractSpecSections(specText, '1.1');
  const notes = extractNotes(s11, 2);
  if (notes.length) return { text: cleanInline(notes.join(' '), 800), source: 'SPEC.md §1.1' };
  return { text: '', source: null };
}

export function deriveSuccessCriteria(own, briefText, specText) {
  const list = Array.isArray(own) ? own.filter(Boolean) : [];
  if (list.length) return { items: list, source: 'CONTEXT.json' };
  const s14 = extractSpecSections(specText, '1.4');
  const goals = [];
  for (const m of s14.matchAll(/^\s*[-*]\s+(?:\[[ xX]\]\s*)?(.+)$/gm)) {
    goals.push(cleanInline(m[1], 200));
  }
  if (!goals.length) {
    for (const t of parseMarkdownTables(s14)) {
      const gi = t.headers.findIndex((h) => /goal|목표/i.test(h));
      if (gi >= 0) for (const r of t.rows) if (r[gi]) goals.push(r[gi]);
    }
  }
  if (goals.length) return { items: goals.slice(0, 6), source: 'SPEC.md §1.4' };
  const sc = briefText ? (briefText.split(/^##\s*3\./m)[1] || '').split(/^##\s/m)[0] : '';
  const items = [...sc.matchAll(/^\s*[-*]\s*\[[ xX]\]\s*(.+)$/gm)].map((m) => cleanInline(m[1], 200));
  if (items.length) return { items: items.slice(0, 6), source: 'BRIEF.md §3' };
  return { items: [], source: null };
}

const EXCLUDED_FR_STATUSES = new Set(['deferred', 'archived']);

export function computeProgressDrift(percentage, frs) {
  const list = Array.isArray(frs) ? frs : [];
  const counted = list.filter((fr) => !EXCLUDED_FR_STATUSES.has(String(fr.status || '').toLowerCase()));
  if (counted.length === 0) {
    return { progressDerived: null, progressDrift: false };
  }
  const completed = counted.filter((fr) => String(fr.status || '').toLowerCase() === 'completed').length;
  const progressDerived = Math.round((completed / counted.length) * 100);
  const recorded = Number(percentage) || 0;
  const progressDrift = Math.abs(recorded - progressDerived) > PROGRESS_DRIFT_TOLERANCE_PP;
  return { progressDerived, progressDrift };
}

/**
 * Enrich a model feature + its loaded markdown docs for viewer rendering.
 */
function buildTrackedFrCard(fr, det) {
  const d = det || {};
  return {
    ...fr,
    name: fr.name || d.name || '',
    summary: d.summary || '',
    descState: d.desc_state || 'missing',
    acceptance: d.acceptance || [],
    edgeCases: d.edge_cases || [],
    exceptions: d.exceptions || [],
    files: [...new Set([...(fr.files || []), ...(d.files || [])])],
    tracked: true,
    inSpec: Boolean(det),
  };
}

function buildUntrackedFrCard(id, det) {
  return {
    id,
    status: 'unknown',
    weight: 1,
    name: det.name || '',
    summary: det.summary || '',
    descState: det.desc_state || 'missing',
    acceptance: det.acceptance || [],
    edgeCases: det.edge_cases || [],
    exceptions: det.exceptions || [],
    files: det.files || [],
    tracked: false,
    inSpec: true,
  };
}

function buildContractsSummaryView(contracts) {
  if (contracts.totalBlocks <= 0) return null;
  return {
    traceabilityMode: contracts.traceabilityMode,
    files: contracts.files,
    schemas: contracts.schemas,
    invariants: contracts.invariants,
    outOfScope: contracts.outOfScope,
    totalBlocks: contracts.totalBlocks,
  };
}

export function enrichFeatureDossier(feature, docs) {
  const briefDoc = (docs || []).find((d) => d.kind === 'brief');
  const specDocs = (docs || []).filter((d) => d.kind === 'spec');
  const specText = specDocs.map((d) => d.content).join('\n\n');
  const briefText = briefDoc ? briefDoc.content : '';

  const knownIds = (feature.frs || []).map((f) => f.id);
  const frDetailMap = parseSpecFrDetails(specText, feature.id, knownIds);
  const contracts = parseSpecContractsSummary(specText);

  const seen = new Set();
  const enrichedFrs = [];
  for (const fr of feature.frs || []) {
    seen.add(fr.id);
    enrichedFrs.push(buildTrackedFrCard(fr, frDetailMap.get(fr.id)));
  }
  for (const [id, det] of [...frDetailMap.entries()].sort((a, b) => compareCodePoint(a[0], b[0]))) {
    if (!seen.has(id)) enrichedFrs.push(buildUntrackedFrCard(id, det));
  }

  const { progressDerived, progressDrift } = computeProgressDrift(feature.percentage, feature.frs);
  return {
    frs: enrichedFrs,
    progressDerived,
    progressDrift,
    whyProvenance: deriveWhy(feature.why, briefText, specText),
    successCriteria: deriveSuccessCriteria(feature.successCriteria, briefText, specText),
    contractsSummary: buildContractsSummaryView(contracts),
    specFiles: contracts.files,
  };
}
