import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mediapipePackageDir, mediapipeVersion } from '../../scripts/mediapipe-package.cjs';

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8');

/** _headers のテンプレートを「パス → Cache-Control」にする */
const cacheRules = () =>
  new Map(
    [...read('scripts/postbuild.mjs').matchAll(/^(\/\S+)\n {2}Cache-Control: (.+)$/gm)].map(
      ([, route, value]) => [route, value] as const
    )
  );

describe('long-lived asset caching', () => {
  it('marks only versioned paths as immutable', () => {
    const immutable = [...cacheRules()].filter(([, v]) => v.includes('immutable')).map(([r]) => r);
    expect(immutable).toEqual(['/mediapipe/wasm/*']);
    expect(read('src/engine/vision.ts')).toContain(
      '/mediapipe/wasm/${process.env.NEXT_PUBLIC_MEDIAPIPE_VERSION}'
    );
  });

  it('gives fixed-name assets a cache that expires', () => {
    for (const route of ['/mediapipe/models/*', '/avatars/*', '/sounds/*']) {
      expect(cacheRules().get(route)).toBe('${unversionedAssetCache}');
    }
  });

  it('reads the version of the installed package', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sitright-mediapipe-'));
    try {
      const dir = path.join(root, 'node_modules/@mediapipe/tasks-vision');
      mkdirSync(path.join(dir, 'wasm'), { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
      expect(mediapipePackageDir(root)).toBe(dir);
      expect(mediapipeVersion(root)).toBe('9.8.7');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
