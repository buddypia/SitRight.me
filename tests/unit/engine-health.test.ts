import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ENGINE_HEALTH_SQL, evaluateEngineHealth } from '../../scripts/check-engine-health.mjs';

const rows = (loaded: number, failed: number) => [
  // Analytics Engine は UInt64 を文字列で返す
  { event: 'model_loaded', sessions: String(loaded) },
  { event: 'error', sessions: String(failed) },
];

describe('evaluateEngineHealth', () => {
  it('fails only when enough sessions failed and they are over 10% of the total', () => {
    expect(evaluateEngineHealth(rows(40, 5)).healthy).toBe(false);
    expect(evaluateEngineHealth(rows(45, 5)).healthy).toBe(true);
    expect(evaluateEngineHealth(rows(0, 5)).healthy).toBe(false);
  });

  it('does not alarm on a couple of failures in a quiet week', () => {
    expect(evaluateEngineHealth(rows(2, 2)).healthy).toBe(true);
  });

  it('separates "no records" from "healthy"', () => {
    expect(evaluateEngineHealth([])).toEqual({ hasData: false, failureRate: 0, healthy: true });
  });

  it('asks for the error code the engine actually reports', () => {
    expect(readFileSync('src/engine/controller.ts', 'utf8')).toContain("errorCode: 'vision_init_failed'");
    expect(ENGINE_HEALTH_SQL).toContain("blob3 = 'vision_init_failed'");
  });
});
