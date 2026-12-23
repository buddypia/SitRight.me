import { describe, expect, it } from 'vitest';
import { isConstrainedConnection } from '@/core/connection';

describe('isConstrainedConnection', () => {
  it.each(['slow-2g', '2g', '3g'])('is true on %s', (effectiveType) => {
    expect(isConstrainedConnection({ effectiveType })).toBe(true);
  });

  it('is true with Save-Data on, whatever the speed', () => {
    expect(isConstrainedConnection({ saveData: true, effectiveType: '4g' })).toBe(true);
  });

  it('keeps the prewarm on fast connections and where the API is missing', () => {
    expect(isConstrainedConnection({ saveData: false, effectiveType: '4g' })).toBe(false);
    expect(isConstrainedConnection({})).toBe(false);
    expect(isConstrainedConnection(undefined)).toBe(false);
  });
});
