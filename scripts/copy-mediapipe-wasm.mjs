/**
 * MediaPipe の wasm を node_modules から public/mediapipe/wasm/<version>/ にコピーする。
 * JS（npm パッケージ）と wasm のバージョンがずれると正しく動く保証がないため、
 * wasm はコミットせず、dev / build の前に毎回パッケージからコピーする。
 * パスにバージョンを入れるのは、wasm が 1 年の immutable キャッシュで配信されるため
 * （scripts/postbuild.mjs）。同じ URL のままだと、更新後も再訪者のブラウザは古い wasm を使い続ける。
 */
import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { disableThirdPartyTelemetry } from './disable-third-party-telemetry.mjs';
import { mediapipePackageDir, mediapipeVersion } from './mediapipe-package.cjs';

const root = path.resolve(import.meta.dirname, '..');
const packageDir = mediapipePackageDir(root);
const version = mediapipeVersion(root);

const src = path.join(packageDir, 'wasm');
const wasmRoot = path.join(root, 'public/mediapipe/wasm');
const dest = path.join(wasmRoot, version);

mkdirSync(dest, { recursive: true });
// 以前のバージョンのコピーを配信物に残さない（このフォルダは .gitignore 済みの生成物）
for (const entry of readdirSync(wasmRoot)) {
  if (entry !== version) rmSync(path.join(wasmRoot, entry), { recursive: true, force: true });
}
for (const file of readdirSync(src)) {
  // ES module 版（*_module_internal）は使わない
  if (file.includes('_module_')) continue;
  const s = path.join(src, file), d = path.join(dest, file);
  try { if (statSync(d).size === statSync(s).size) continue; } catch { /* copy */ }
  cpSync(s, d);
}

// Third-party telemetry must be eliminated completely per TELEMETRY_CONTRACT.md
// packageDir は <base>/node_modules/@mediapipe/tasks-vision
disableThirdPartyTelemetry(path.resolve(packageDir, '../../..'));
