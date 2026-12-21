/**
 * Data-support fade tests: 1 inside valid data, 0 where local support is 0,
 * and a monotone smoothstep in between. The shader test pins that the GLSL
 * uses the same threshold and smoothstep shape.
 */

import { describe, expect, it } from 'vitest';
import { SUPPORT_FADE_FULL, supportFadeFactor } from './edge-fade';

describe('supportFadeFactor', () => {
  it('is 1 where the neighbourhood is fully valid', () => {
    expect(supportFadeFactor(1)).toBe(1);
    expect(supportFadeFactor(SUPPORT_FADE_FULL)).toBe(1);
    expect(supportFadeFactor(0.9)).toBe(1);
  });

  it('is 0 with no valid support (outside data)', () => {
    expect(supportFadeFactor(0)).toBe(0);
    expect(supportFadeFactor(-0.1)).toBe(0);
    expect(supportFadeFactor(NaN)).toBe(0);
  });

  it('ramps monotonically with support', () => {
    let previous = 0;
    for (let s = 0; s <= SUPPORT_FADE_FULL; s += SUPPORT_FADE_FULL / 20) {
      const f = supportFadeFactor(s);
      expect(f).toBeGreaterThanOrEqual(previous);
      expect(f).toBeLessThanOrEqual(1);
      previous = f;
    }
    // Half-way to full support: smoothstep(0.5) = 0.5.
    expect(supportFadeFactor(SUPPORT_FADE_FULL / 2)).toBeCloseTo(0.5, 10);
  });

  it('honours a custom full-support threshold', () => {
    expect(supportFadeFactor(0.2, 0.4)).toBeCloseTo(0.5, 10);
    expect(supportFadeFactor(0.4, 0.4)).toBe(1);
  });
});
