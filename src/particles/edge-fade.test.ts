/**
 * Edge-fade tests: the field-edge factor is 1 in the middle of the field, 0 at
 * (and outside) the boundary, and ramps monotonically in between. The shader
 * test pins that the GLSL uses the same width and quadratic ramp shape.
 */

import { describe, expect, it } from 'vitest';
import { EDGE_FADE_WIDTH, edgeFadeFactor } from './edge-fade';

describe('edgeFadeFactor', () => {
  it('is 1 in the middle of the field', () => {
    expect(edgeFadeFactor(0.5, 0.5)).toBe(1);
    expect(edgeFadeFactor(0.3, 0.7)).toBe(1);
  });

  it('is 0 exactly at every boundary', () => {
    expect(edgeFadeFactor(0, 0.5)).toBe(0);
    expect(edgeFadeFactor(1, 0.5)).toBe(0);
    expect(edgeFadeFactor(0.5, 0)).toBe(0);
    expect(edgeFadeFactor(0.5, 1)).toBe(0);
    expect(edgeFadeFactor(0, 0)).toBe(0);
    expect(edgeFadeFactor(1, 1)).toBe(0);
  });

  it('is 0 outside the field', () => {
    expect(edgeFadeFactor(-0.01, 0.5)).toBe(0);
    expect(edgeFadeFactor(0.5, 1.01)).toBe(0);
    expect(edgeFadeFactor(NaN, 0.5)).toBe(0);
  });

  it('reaches 1 exactly at the fade width and stays there', () => {
    expect(edgeFadeFactor(EDGE_FADE_WIDTH, 0.5)).toBe(1);
    expect(edgeFadeFactor(0.5, EDGE_FADE_WIDTH)).toBe(1);
    expect(edgeFadeFactor(EDGE_FADE_WIDTH * 2, 0.5)).toBe(1);
  });

  it('ramps monotonically from the edge inwards', () => {
    let previous = 0;
    for (let d = 0; d <= EDGE_FADE_WIDTH; d += EDGE_FADE_WIDTH / 20) {
      const f = edgeFadeFactor(d, 0.5);
      expect(f).toBeGreaterThanOrEqual(previous);
      expect(f).toBeLessThanOrEqual(1);
      previous = f;
    }
    // Half-way through the ramp: t^2 at t = 0.5 is 0.25.
    expect(edgeFadeFactor(EDGE_FADE_WIDTH / 2, 0.5)).toBeCloseTo(0.25, 10);
  });

  it('is symmetric on opposite edges', () => {
    for (const d of [0.001, 0.005, 0.01, 0.02]) {
      expect(edgeFadeFactor(d, 0.5)).toBeCloseTo(edgeFadeFactor(1 - d, 0.5), 12);
      expect(edgeFadeFactor(0.5, d)).toBeCloseTo(edgeFadeFactor(0.5, 1 - d), 12);
    }
  });

  it('honours a custom width', () => {
    expect(edgeFadeFactor(0.05, 0.5, 0.1)).toBeCloseTo(0.25, 10);
    expect(edgeFadeFactor(0.05, 0.5, 0.05)).toBe(1);
  });
});
