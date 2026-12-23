/* eslint-disable @typescript-eslint/no-require-imports */
const path = require('path');
const { mediapipeVersion } = require('./scripts/mediapipe-package.cjs');
const projectRoot = __dirname.includes('.worktrees')
  ? __dirname.split(`${path.sep}.worktrees`)[0]
  : __dirname;

/** @type {import('next').NextConfig} */
const nextConfig = {
  // サーバーを持たず、静的ファイルだけで配信する（映像はブラウザの外に出ない）
  output: 'export',
  // wasm の配信パスに使う（src/engine/vision.ts）
  env: { NEXT_PUBLIC_MEDIAPIPE_VERSION: mediapipeVersion(__dirname) },
  turbopack: {
    root: projectRoot,
  },
};

module.exports = nextConfig;
