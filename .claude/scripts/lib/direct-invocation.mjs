/**
 * The only answer to "was this module run as `node <file>`?" — every CLI entry check calls it.
 *
 * Node resolves `import.meta.url` through realpath but keeps `process.argv[1]` as typed, so a
 * hand-written comparison is false whenever the path crosses a symlink (`.agents` → `.claude`,
 * macOS `/tmp` → `/private/tmp`, a linked checkout) and a gate then checks nothing and exits 0.
 *
 * Leaf on purpose (node: built-ins only): self-contained surfaces that may not import utils
 * (approval-policy, feature-map, the code-constraints gate) import this file directly.
 * `import.meta.main` is not used because generated projects declare no Node floor and it is
 * undefined before Node 22.18 / 24.2 — the same silent skip.
 * Byte-identical copies, one per import boundary (enforced by tests/unit/entry-guard-contract.test.mjs):
 * .cli/lib (the CLI-shared lib, which imports nothing from .claude), .claude/scripts/lib, and
 * project-scaffolder/templates/scripts/lib.
 */

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * @param {string} importMetaUrl - the caller's `import.meta.url`
 * @returns {boolean}
 */
export function isDirectInvocation(importMetaUrl) {
  try {
    const entry = process.argv[1];
    if (!entry || typeof importMetaUrl !== 'string') return false;
    if (importMetaUrl === pathToFileURL(entry).href) return true;
    return importMetaUrl === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}
