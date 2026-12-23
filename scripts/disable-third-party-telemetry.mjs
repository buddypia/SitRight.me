/**
 * Third-Party Telemetry Eliminator.
 * 
 * MediaPipe Tasks Vision (@mediapipe/tasks-vision) contains an internal Google ODML
 * telemetry logger that periodically attempts to post logs to 'https://odml.pa.googleapis.com/v1/log'.
 * 
 * In accordance with TELEMETRY_CONTRACT.md (Rule 1: Strict Zero Third-Party Trackers):
 * "All telemetry MUST be first-party (/api/telemetry)."
 * 
 * This script strips and disables third-party telemetry in MediaPipe bundles so that:
 * 1. Periodic setInterval timers (60s flush) are neutered (zero CPU/battery waste).
 * 2. Log entries are never buffered (a no-op flush would let the buffer grow forever).
 * 3. The remote endpoint URL is removed.
 *
 * The bundles are minified, so local variable names change between releases (1.1.1 had `t.m`,
 * 1.4.0 has `t.l`). Each patch matches on shape rather than exact names, and throws when it can find
 * neither the original nor the patched form. A dependency bump that this script no longer
 * understands then fails the build instead of quietly shipping half of the protection.
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PATCHES = [
  {
    name: 'remote ODML logging URL',
    from: /https:\/\/odml\.pa\.googleapis\.com\/v1\/log/g,
    to: '',
    done: /\.send\(\{url:"",/,
  },
  {
    name: '60s periodic flush timer',
    from: /setInterval\(\(\)=>\{this\.flush\(\)\},6e4\)/g,
    to: 'void 0',
    done: /this\.[\w$]+=void 0\}close\(\)\{/,
  },
  {
    name: 'log entry buffering',
    from: /(\(([\w$]+)=\2\.[\w$]+\))\.error\|\|\2\.[\w$]+\.push\([\w$]+\)/g,
    to: '$1',
    done: /,\(([\w$]+)=\1\.[\w$]+\)\}function /,
  },
];

/** Patches one bundle. Safe to run again on its own output. */
export function patchBundle(content, label = 'bundle') {
  let patched = content;
  for (const { name, from, to, done } of PATCHES) {
    const next = patched.replace(from, to);
    if (next === patched && !done.test(patched)) {
      throw new Error(
        `[telemetry] ${label}: could not find the ${name}. @mediapipe/tasks-vision has changed; ` +
          'update PATCHES in scripts/disable-third-party-telemetry.mjs (docs/TELEMETRY_CONTRACT.md Rule 1).'
      );
    }
    patched = next;
  }
  return patched;
}

export function disableThirdPartyTelemetry(baseDir = process.cwd()) {
  const bundles = [
    'vision_bundle.mjs',
    'vision_bundle.js',
    'vision_bundle.cjs',
  ];

  let patchedCount = 0;

  let projectRoot = baseDir;
  try {
    const commonDir = execSync('git rev-parse --path-format=absolute --git-common-dir', {
      cwd: baseDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) projectRoot = path.dirname(commonDir);
  } catch {
    // fallback
  }

  const candidateDirs = [
    path.join(baseDir, 'node_modules'),
    path.join(projectRoot, 'node_modules'),
  ];
  const nodeModulesDir =
    candidateDirs.find((dir) =>
      existsSync(path.join(dir, '@mediapipe/tasks-vision'))
    ) ?? path.join(baseDir, 'node_modules');

  for (const bundle of bundles) {
    const filePath = path.resolve(nodeModulesDir, '@mediapipe/tasks-vision', bundle);
    let content;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }

    const patched = patchBundle(content, bundle);
    if (patched !== content) {
      writeFileSync(filePath, patched, 'utf8');
      patchedCount++;
    }
  }

  return patchedCount;
}

// Run directly if invoked from CLI
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const count = disableThirdPartyTelemetry();
  if (count > 0) {
    console.log(`[telemetry] Disabled third-party telemetry in ${count} MediaPipe bundle(s).`);
  }
}
