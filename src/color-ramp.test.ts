/**
 * Color ramp tests: log scaling, clamping, monotonicity and the stop table.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SPEED_CAP,
  DEFAULT_SPEED_FLOOR,
  RAMP_STOPS,
  formatSpeed,
  rampColor,
  rampTicks,
  speedToT,
  tToSpeed,
} from './color-ramp';

describe('speedToT', () => {
  it('maps the range endpoints to 0 and 1', () => {
    expect(speedToT(DEFAULT_SPEED_FLOOR)).toBeCloseTo(0);
    expect(speedToT(DEFAULT_SPEED_CAP)).toBeCloseTo(1);
  });

  it('is logarithmic', () => {
    // Geometrically halfway between floor and cap maps to t = 0.5.
    expect(speedToT(Math.sqrt(DEFAULT_SPEED_FLOOR * DEFAULT_SPEED_CAP))).toBeCloseTo(0.5);
  });

  it('clamps outside the range', () => {
    expect(speedToT(0)).toBe(0);
    expect(speedToT(-5)).toBe(0);
    expect(speedToT(1e9)).toBe(1);
  });

  it('honours a custom floor and cap', () => {
    expect(speedToT(500, 500, 4000)).toBeCloseTo(0);
    expect(speedToT(Math.sqrt(500 * 4000), 500, 4000)).toBeCloseTo(0.5);
    expect(speedToT(9000, 500, 4000)).toBeCloseTo(1);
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

  it('maps typical ice (200-350 m/yr) to green', () => {
    // The middle of [floor, cap] on the log scale is the green stop...
    const mid = rampColor(0.5);
    expect(mid[1]).toBeGreaterThan(0.8); // strong green
    expect(mid[0]).toBeLessThan(0.5); // little red
    expect(mid[2]).toBeLessThan(0.4); // little blue
    // ...and typical ice lands in the green neighbourhood. With the 25 m/yr
    // floor and 1k cap, 200 m/yr sits inside the green plateau (t~0.56) and
    // 350 m/yr is already fast ice (t~0.72, green shading to yellow), so the
    // upper bound stops before the yellow stop at t=0.82 rather than forcing
    // 350 into pure green.
    for (const speed of [200, 350]) {
      const t = speedToT(speed);
      expect(t).toBeGreaterThan(0.2);
      expect(t).toBeLessThan(0.82);
      const c = rampColor(t);
      expect(c[1]).toBeGreaterThan(c[0]);
      expect(c[1]).toBeGreaterThan(c[2]);
    }
    // 500 m/yr still reads green-dominant (no blue excess).
    const fast = rampColor(speedToT(500));
    expect(fast[1]).toBeGreaterThan(fast[2]);
  });
});

describe('rampTicks', () => {
  it('spans the range with the endpoints included', () => {
    const ticks = rampTicks();
    expect(ticks[0]).toBe(DEFAULT_SPEED_FLOOR);
    expect(ticks[ticks.length - 1]).toBe(DEFAULT_SPEED_CAP);
  });

  it('keeps ticks inside the range, sorted and unique', () => {
    const ticks = rampTicks(100, 3000);
    for (const t of ticks) {
      expect(t).toBeGreaterThanOrEqual(100);
      expect(t).toBeLessThanOrEqual(3000);
    }
    for (let i = 1; i < ticks.length; i++) expect(ticks[i]!).toBeGreaterThan(ticks[i - 1]!);
  });

  it('stays sparse enough for readable labels', () => {
    expect(rampTicks().length).toBeLessThanOrEqual(6);
    expect(rampTicks(10, 3000).length).toBeLessThanOrEqual(6);
    expect(rampTicks(500, 2000).length).toBeLessThanOrEqual(6);
  });
});

describe('formatSpeed', () => {
  it('formats compact labels', () => {
    expect(formatSpeed(100)).toBe('100');
    expect(formatSpeed(250)).toBe('250');
    expect(formatSpeed(3000)).toBe('3k');
    expect(formatSpeed(1500)).toBe('1.5k');
  });
});
