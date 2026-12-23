import { describe, expect, it } from 'vitest';
import { patchBundle } from '../../scripts/disable-third-party-telemetry.mjs';

/** Shape of the ODML logger in vision_bundle.*; only the minified names differ between releases. */
const logger = (field: string) =>
  'class L{constructor(){this.i=[],this.h=setInterval(()=>{this.flush()},6e4)}close(){this.flush()}' +
  'flush(){this.u.send({url:"https://odml.pa.googleapis.com/v1/log",Fa:"POST"})}}' +
  `function E(t,e){e=f(e),(t=t.${field}).error||t.i.push(e)}function W(t,e){E(t,e)}`;

describe('patchBundle', () => {
  it.each([
    ['1.1.1', 'm'],
    ['1.4.0', 'l'],
  ])('removes the URL, the timer and the buffering in the %s shape', (_version, field) => {
    const patched = patchBundle(logger(field));
    expect(patched).not.toContain('odml.pa.googleapis.com');
    expect(patched).not.toContain('setInterval');
    expect(patched).not.toContain('.push(');
  });

  it('is a no-op on its own output', () => {
    const once = patchBundle(logger('l'));
    expect(patchBundle(once)).toBe(once);
  });

  it('throws when a new release no longer matches, instead of patching half of it', () => {
    const changed = logger('l').replace('.error||t.i.push(e)', '.error?0:t.i.add(e)');
    expect(() => patchBundle(changed, 'vision_bundle.mjs')).toThrow(/log entry buffering/);
  });
});
