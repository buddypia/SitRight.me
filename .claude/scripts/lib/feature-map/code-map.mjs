/**
 * Stack-agnostic Code Layer Map for feature-map (ported & adapted from learn_korean code_map.mjs).
 *
 * Groups CONTEXT.json#references.related_code, FR files[], and @contract:files paths into
 * architectural layers (`UI / Pages`, `State / Hooks / ViewModel`, `Domain / Services`,
 * `API / Contracts`, `Data / DB / Schema`, `Scripts / Hooks`, `Tests`, `Docs`).
 *
 * Boundary-uniform: Node built-ins and relative imports inside lib/feature-map/ only.
 */

import { compareCodePoint } from './vocab.mjs';

export const CODE_LAYERS = Object.freeze([
  { key: 'ui', label: 'UI / Pages' },
  { key: 'state', label: 'State / Hooks / ViewModel' },
  { key: 'domain', label: 'Domain / Services' },
  { key: 'api', label: 'API / Contracts' },
  { key: 'data', label: 'Data / DB / Schema' },
  { key: 'scripts', label: 'Scripts / Hooks' },
  { key: 'tests', label: 'Tests' },
  { key: 'docs', label: 'Docs' },
  { key: 'other', label: 'Other' },
]);

const CODE_LAYER_RULES = [
  {
    layer: 'tests',
    prefixes: ['test/', 'tests/'],
    includes: ['/__tests__/'],
    baseRegex: /(?:\.test\.|\.spec\.|_test\.)/,
  },
  {
    layer: 'scripts',
    includes: ['/.claude/scripts/', '/.claude/hooks/', '/.cli/', '/scripts/'],
  },
  {
    layer: 'api',
    includes: [
      '/docs/api/contracts/',
      '/infra/supabase/contracts/',
      '/docs/contracts/',
      '/contracts/',
      '/api/',
      '/routes/',
      '/routing/',
      'infra/supabase/functions/',
    ],
    baseExact: ['route.ts', 'route.js'],
    baseSuffixes: ['routes.dart', 'router.dart'],
  },
  {
    layer: 'data',
    includes: [
      'infra/supabase/migrations/',
      '/schemas/',
      '/migrations/',
      '/db/',
      '/data/',
      '/infrastructure/',
      '/models/',
      '/types/',
    ],
    baseSuffixes: ['.schema.json', '.sql'],
  },
  {
    layer: 'state',
    includes: ['/hooks/', '/stores/', '/state/', '/viewmodels/', '/providers/', '/di/'],
    baseSuffixes: ['_viewmodel.dart', '_provider.dart'],
    baseRegex: /^use[A-Z]/,
  },
  {
    layer: 'ui',
    includes: ['/ui/', '/webui/', '/components/', '/pages/', '/screens/', '/widgets/', '/app/'],
    baseSuffixes: ['.tsx', '.jsx', '.vue', '.svelte', '.css'],
  },
  {
    layer: 'domain',
    includes: ['/domain/', '/services/', '/application/', '/usecases/', '/lib/'],
  },
  {
    layer: 'docs',
    prefixes: ['docs/'],
    baseSuffixes: ['.md'],
  },
];

function matchesLayerRule(rule, normalized, asSlash, base) {
  if (rule.prefixes?.some((pre) => normalized.startsWith(pre))) return true;
  if (rule.includes?.some((inc) => asSlash.includes(inc))) return true;
  if (rule.baseExact?.includes(base)) return true;
  if (rule.baseSuffixes?.some((suf) => base.endsWith(suf))) return true;
  if (rule.baseRegex?.test(base)) return true;
  return false;
}

export function classifyCodePath(p) {
  if (typeof p !== 'string') return 'other';
  const normalized = p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const base = normalized.split('/').pop() ?? '';
  const asSlash = `/${normalized.endsWith('/') ? normalized : `${normalized}/`}`;
  const matched = CODE_LAYER_RULES.find((rule) => matchesLayerRule(rule, normalized, asSlash, base));
  return matched ? matched.layer : 'other';
}

function cleanPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cutIndex = trimmed.search(/[\s#(]/);
  const target = cutIndex >= 0 ? trimmed.slice(0, cutIndex) : trimmed;
  const normalized = target.replaceAll('\\', '/').replace(/^\.\//, '');
  return normalized || null;
}

function collectStrings(node, acc = []) {
  if (!node) return acc;
  if (typeof node === 'string') {
    acc.push(node);
  } else if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, acc);
  } else if (typeof node === 'object') {
    for (const val of Object.values(node)) collectStrings(val, acc);
  }
  return acc;
}

export function buildCodeMap(references, { frs = [], specFiles = [] } = {}) {
  const refObj = references && typeof references === 'object' ? references : {};
  const rawStrings = [
    ...collectStrings(refObj.related_code),
    ...collectStrings(refObj.tests),
    ...collectStrings(refObj.contracts),
    ...collectStrings(refObj.migrations),
    ...frs.flatMap((fr) => (Array.isArray(fr.files) ? fr.files : [])),
    ...(Array.isArray(specFiles) ? specFiles : []),
  ];

  const allPaths = new Set();
  for (const raw of rawStrings) {
    const cleaned = cleanPath(raw);
    if (cleaned) allPaths.add(cleaned);
  }

  const layerPaths = {};
  for (const layer of CODE_LAYERS) layerPaths[layer.key] = [];
  for (const p of allPaths) {
    const key = classifyCodePath(p);
    layerPaths[key].push(p);
  }

  const groups = [];
  for (const layer of CODE_LAYERS) {
    const paths = layerPaths[layer.key];
    if (paths.length > 0) {
      groups.push({
        key: layer.key,
        label: layer.label,
        paths: paths.slice().sort(compareCodePoint),
      });
    }
  }

  const total = groups.reduce((acc, g) => acc + g.paths.length, 0);
  const edgeFunctions = Array.isArray(refObj.edge_functions)
    ? refObj.edge_functions.map((e) => (typeof e === 'string' ? e : e?.name || e?.path)).filter(Boolean)
    : [];
  const dbTables = Array.isArray(refObj.db_tables)
    ? refObj.db_tables.map((e) => (typeof e === 'string' ? e : e?.name)).filter(Boolean)
    : [];

  return {
    total,
    groups,
    edge_functions: [...new Set(edgeFunctions)].sort(compareCodePoint),
    db_tables: [...new Set(dbTables)].sort(compareCodePoint),
  };
}
