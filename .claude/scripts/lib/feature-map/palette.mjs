/**
 * The one colour palette of brief2dev's review surfaces: Console (webui/console) and the feature-map viewer.
 *
 * Why here: the feature-map viewer ships to generated projects and transplanted repos and must open from a
 * file:// path with no build step, so the palette has to travel with it. Console is built in this repository
 * and takes the same values through a generated stylesheet (webui/console/src/styles/palette.generated.css,
 * written by `node .claude/scripts/console-palette.mjs --write`). Before this module each surface kept its own
 * copy, the copies drifted, and the framed map rendered dark inside a light Console.
 *
 * Rules the tests hold (tests/unit/theme-palette.test.mjs):
 * - both themes define the same names; values are colours, never references;
 * - every text pair in TEXT_PAIRS meets WCAG 2.x AA (4.5:1) in both themes;
 * - no other stylesheet of either surface writes a colour literal — they reference these names.
 *
 * Meaning: gold (signal) is "your turn / next"; trace blue-grey is an AI proposal; green / amber / red are
 * status only. Boundary-uniform: no imports.
 */

export const THEMES = /** @type {const} */ (['dark', 'light']);

/** The theme a surface shows when nothing chose one (the graphite console the builder picked). */
export const DEFAULT_THEME = 'dark';

export const PALETTE = {
  dark: {
    // Surfaces
    bg: '#0e0f11',
    'bg-elev': '#16181c',
    'bg-elev-2': '#1c1f24',
    'bg-elev-3': '#23272e',
    'bg-hover': '#242831',
    // Borders
    border: '#2a2e36',
    'border-2': '#383d47',
    'border-3': '#474d59',
    // Ink ladder
    text: '#eceef1',
    'text-2': '#a6acb6',
    'text-3': '#8a909a',
    'text-faint': '#6b717b',
    // Accent
    accent: '#f2f4f7',
    'accent-soft': 'rgba(242, 244, 247, 0.1)',
    'accent-line': 'rgba(242, 244, 247, 0.28)',
    'on-accent': '#0e0f11',
    // Signal (gold: your turn / next)
    signal: '#e6bf58',
    'signal-strong': '#f0cd6e',
    'signal-text': '#e6bf58',
    'signal-soft': 'rgba(230, 191, 88, 0.14)',
    'signal-wash': '#2a2618',
    'signal-line': 'rgba(230, 191, 88, 0.55)',
    'on-signal': '#1a1406',
    // Trace (AI proposals)
    trace: '#93a4bd',
    'trace-soft': 'rgba(147, 164, 189, 0.13)',
    'trace-text': '#b4c2d6',
    strike: '#7d8aa0',
    // Status
    ok: '#4ade80',
    'ok-soft': 'rgba(74, 222, 128, 0.13)',
    warn: '#fbbf24',
    'warn-soft': 'rgba(251, 191, 36, 0.14)',
    danger: '#f87171',
    'danger-soft': 'rgba(248, 113, 113, 0.13)',
    info: '#7cb3f5',
    'info-soft': 'rgba(124, 179, 245, 0.13)',
    'on-ok': '#8df0b3',
    'on-warn': '#ffd287',
    'on-danger': '#ff9b96',
    // Effects
    selection: 'rgba(230, 191, 88, 0.3)',
    'shadow-color': 'rgba(0, 0, 0, 0.5)',
    scrim: 'rgba(0, 0, 0, 0.62)',
    // Self-contained review HTML is authored on white paper in both themes.
    paper: '#ffffff',
  },
  light: {
    bg: '#f7f7f8',
    'bg-elev': '#ffffff',
    'bg-elev-2': '#f1f1f3',
    'bg-elev-3': '#e7e7ea',
    'bg-hover': '#efeff1',
    border: '#e4e4e7',
    'border-2': '#d4d4d8',
    'border-3': '#c7c7cc',
    text: '#18181b',
    'text-2': '#52525b',
    'text-3': '#63636b',
    'text-faint': '#8e8e96',
    accent: '#18181b',
    'accent-soft': 'rgba(24, 24, 27, 0.06)',
    'accent-line': 'rgba(24, 24, 27, 0.2)',
    'on-accent': '#ffffff',
    signal: '#b98113',
    'signal-strong': '#7d560a',
    'signal-text': '#8a5f0c',
    'signal-soft': 'rgba(185, 129, 19, 0.12)',
    'signal-wash': '#fbf3df',
    'signal-line': 'rgba(185, 129, 19, 0.5)',
    // Dark ink on gold: white on #b98113 is 3.2:1, below AA for a button label.
    'on-signal': '#1a1406',
    trace: '#4a5970',
    'trace-soft': 'rgba(74, 89, 112, 0.1)',
    'trace-text': '#3b4a61',
    strike: '#6b7a90',
    ok: '#15803d',
    'ok-soft': 'rgba(21, 128, 61, 0.1)',
    warn: '#b45309',
    'warn-soft': 'rgba(180, 83, 9, 0.1)',
    danger: '#b91c1c',
    'danger-soft': 'rgba(185, 28, 28, 0.1)',
    info: '#1d5fb4',
    'info-soft': 'rgba(29, 95, 180, 0.1)',
    'on-ok': '#166534',
    'on-warn': '#92400e',
    'on-danger': '#991b1b',
    selection: 'rgba(185, 129, 19, 0.22)',
    'shadow-color': 'rgba(24, 24, 27, 0.14)',
    scrim: 'rgba(0, 0, 0, 0.62)',
    paper: '#ffffff',
  },
};

/**
 * Foreground / background pairs a reader has to read, checked against WCAG AA in both themes.
 * `min` 3 marks large or non-text marks (WCAG 1.4.11); the rest are body text (1.4.3).
 */
export const TEXT_PAIRS = [
  ...['bg', 'bg-elev', 'bg-elev-2', 'bg-elev-3'].flatMap((bg) =>
    ['text', 'text-2', 'text-3'].map((fg) => ({ fg, bg, min: 4.5 })),
  ),
  ...['bg-elev', 'bg-elev-2', 'signal-wash'].flatMap((bg) =>
    ['signal-text', 'signal-strong'].map((fg) => ({ fg, bg, min: 4.5 })),
  ),
  ...['bg-elev', 'bg-elev-2'].flatMap((bg) =>
    ['trace-text', 'on-ok', 'on-warn', 'on-danger', 'info'].map((fg) => ({ fg, bg, min: 4.5 })),
  ),
  { fg: 'on-accent', bg: 'accent', min: 4.5 },
  { fg: 'on-signal', bg: 'signal', min: 4.5 },
  ...['ok', 'warn', 'danger', 'signal', 'trace', 'info'].map((fg) => ({ fg, bg: 'bg-elev', min: 3 })),
];

/**
 * The only palette names a `color:` declaration may resolve to: every one is checked as body text above.
 * Fill tokens (signal, ok, warn, danger, trace, text-faint …) are for borders, bars and dots; their `*-text`
 * or `on-*` partner carries the same meaning in readable contrast.
 */
export const TEXT_TOKENS = [...new Set(TEXT_PAIRS.filter((p) => p.min >= 4.5).map((p) => p.fg))];

/** `#rgb` / `#rrggbb` / `rgba(r, g, b, a)` → [r, g, b, a] (0–255, alpha 0–1); null for anything else. */
export function parseColor(value) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(1);
  }
  const rgb = /^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/.exec(value);
  return rgb ? [+rgb[1], +rgb[2], +rgb[3], rgb[4] === undefined ? 1 : +rgb[4]] : null;
}

const luminance = ([r, g, b]) => {
  const lin = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};

/** WCAG contrast ratio of two opaque colours. */
export function contrastRatio(fg, bg) {
  const [a, b] = [luminance(parseColor(fg)), luminance(parseColor(bg))].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

const declarations = (theme) =>
  Object.entries(PALETTE[theme])
    .map(([name, value]) => `--${name}:${value}`)
    .join(';');

/**
 * The palette as CSS custom properties: the default theme on `:root`, the other on `:root[data-theme=…]`,
 * and print always on light paper.
 */
export function paletteCss() {
  const other = THEMES.find((t) => t !== DEFAULT_THEME);
  return [
    `:root{color-scheme:${DEFAULT_THEME};${declarations(DEFAULT_THEME)}}`,
    `:root[data-theme=${other}]{color-scheme:${other};${declarations(other)}}`,
    `@media print{:root,:root[data-theme]{color-scheme:light;${declarations('light')}}}`,
  ].join('\n');
}
