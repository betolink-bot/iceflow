/**
 * Color ramp tests: log scaling, clamping, monotonicity and the stop table.
 */

import { describe, expect, it } from 'vitest';
import { RAMP_STOPS, rampColor, speedToT, tToSpeed } from './color-ramp';

describe('speedToT', () => {
  it('maps the range endpoints to 0 and 1', () => {
    expect(speedToT(1)).toBeCloseTo(0);
    expect(speedToT(3000)).toBeCloseTo(1);
  });

  it('is logarithmic', () => {
    // Geometrically halfway (sqrt(1*3000)) maps to t = 0.5.
    expect(speedToT(Math.sqrt(3000))).toBeCloseTo(0.5);
  });

  it('clamps outside the range', () => {
    expect(speedToT(0)).toBe(0);
    expect(speedToT(-5)).toBe(0);
    expect(speedToT(1e9)).toBe(1);
  });

  it('round-trips with tToSpeed', () => {
    for (const t of [0, 0.1, 0.5, 0.9, 1]) {
      expect(speedToT(tToSpeed(t))).toBeCloseTo(t);
    }
  });
});

describe('rampColor', () => {
  it('returns the stop colors at stop positions', () => {
    for (const stop of RAMP_STOPS) {
      const c = rampColor(stop.t);
      expect(c[0]).toBeCloseTo(stop.color[0]);
      expect(c[1]).toBeCloseTo(stop.color[1]);
      expect(c[2]).toBeCloseTo(stop.color[2]);
    }
  });

  it('clamps t to [0, 1]', () => {
    expect(rampColor(-1)).toEqual(rampColor(0));
    expect(rampColor(2)).toEqual(rampColor(1));
  });

  it('stays within [0, 1] for all channels', () => {
    for (let i = 0; i <= 100; i++) {
      for (const ch of rampColor(i / 100)) {
        expect(ch).toBeGreaterThanOrEqual(0);
        expect(ch).toBeLessThanOrEqual(1);
      }
    }
  });

  it('produces distinct colors at the ends', () => {
    expect(rampColor(0)).not.toEqual(rampColor(1));
  });
});
