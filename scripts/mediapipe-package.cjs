/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * インストール済みの @mediapipe/tasks-vision の場所とバージョン。
 * wasm の配信パス（/mediapipe/wasm/<version>）を、コピーする側（copy-mediapipe-wasm.mjs）と
 * 読み込む側（next.config.js の env → src/engine/vision.ts）で必ず同じ値にするため、ここだけで決める。
 */
const { execSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const PACKAGE = 'node_modules/@mediapipe/tasks-vision';

/** node_modules を持たない worktree では、メインのチェックアウトのものを使う */
function mainCheckout(root) {
  try {
    const commonDir = execSync('git rev-parse --path-format=absolute --git-common-dir', {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) return path.dirname(commonDir);
  } catch {
    // git の外（配布物の展開先など）では root だけを見る
  }
  return root;
}

function mediapipePackageDir(root = path.resolve(__dirname, '..')) {
  const hasWasm = (dir) => existsSync(path.join(dir, PACKAGE, 'wasm'));
  const base = hasWasm(root) ? root : mainCheckout(root);
  return path.join(base, PACKAGE);
}

/** package.json は exports で公開されていないため、require ではなくファイルとして読む */
function mediapipeVersion(root) {
  const manifest = path.join(mediapipePackageDir(root), 'package.json');
  return JSON.parse(readFileSync(manifest, 'utf8')).version;
}

module.exports = { mediapipePackageDir, mediapipeVersion };
