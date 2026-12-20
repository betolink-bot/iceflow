/**
 * Graticule tests: meridians only (the ring artifact came from parallels).
 */

import { describe, expect, it } from 'vitest';
import { meridianFeatures } from './graticule';

describe('meridianFeatures', () => {
  it('draws only constant-longitude lines', () => {
    const features = meridianFeatures();
    expect(features.length).toBeGreaterThan(0);
    for (const f of features) {
      const lons = new Set(f.geometry.coordinates.map(([lon]) => lon));
      expect(lons.size, 'a meridian keeps one longitude').toBe(1);
    }
  });

  it('spans the globe every 30 degrees', () => {
    const lons = meridianFeatures().map((f) => f.geometry.coordinates[0]![0]);
    expect(lons).toEqual([-180, -150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150]);
  });

  it('covers pole to pole but not the exact poles', () => {
    const lats = meridianFeatures()[0]!.geometry.coordinates.map(([, lat]) => lat!);
    expect(Math.min(...lats)).toBe(-85);
    expect(Math.max(...lats)).toBe(85);
  });

  it('never emits a parallel (every line has more than one latitude)', () => {
    for (const f of meridianFeatures()) {
      const lats = new Set(f.geometry.coordinates.map(([, lat]) => lat));
      expect(lats.size).toBeGreaterThan(1);
    }
  });
});
