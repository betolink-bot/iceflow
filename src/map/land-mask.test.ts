import { describe, expect, it } from 'vitest';
import {
  ANTARCTIC_FIELD_MAX_RADIUS,
  buildLandMask,
  landMaskFootprint,
} from './land-mask';
import type { Crs } from '../data/crs';

/** Fake flat projection: degrees in, "metres" out (x1000). */
const fakeCrs = {
  forward: (lon: number, lat: number) => ({ x: lon * 1000, y: lat * 1000 }),
  inverse: (x: number, y: number) => ({ lon: x / 1000, lat: y / 1000 }),
} as unknown as Crs;

const square = (cx: number, cy: number, half: number) => ({
  features: [
    {
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [cx - half, cy - half],
            [cx + half, cy - half],
            [cx + half, cy + half],
            [cx - half, cy + half],
            [cx - half, cy - half],
          ],
        ],
      },
    },
  ],
});

describe('buildLandMask', () => {
  it('accepts points inside a polygon (and within the coastal buffer) and rejects points beyond', () => {
    const mask = buildLandMask(square(0, 0, 10), fakeCrs);
    expect(mask.size).toBe(1);
    expect(mask.contains(0, 0)).toBe(true);
    expect(mask.contains(9000, 9000)).toBe(true);
    // Polygon edge is at 10,000 m; the 15 km default buffer includes 500 m out.
    expect(mask.contains(10_500, 0)).toBe(true);
    expect(mask.contains(20_000, 0)).toBe(true);
    expect(mask.contains(30_000, 0)).toBe(false);
  });

  it('unions several polygons', () => {
    const mask = buildLandMask(
      { features: [...square(0, 0, 5).features, ...square(100, 100, 5).features] },
      fakeCrs,
    );
    expect(mask.size).toBe(2);
    expect(mask.contains(0, 0)).toBe(true);
    expect(mask.contains(100_000, 100_000)).toBe(true);
    expect(mask.contains(50_000, 50_000)).toBe(false);
  });

  it('skips rings the projection cannot represent', () => {
    const mask = buildLandMask(
      {
        features: [
          {
            geometry: {
              type: 'Polygon',
              coordinates: [[[NaN, 0], [1, 0], [1, 1], [NaN, 0]]],
            },
          },
        ],
      },
      fakeCrs,
    );
    expect(mask.size).toBe(0);
    expect(mask.contains(0, 0)).toBe(false);
  });

  it('caps the Antarctic field footprint at the polar radius', () => {
    const mask = buildLandMask(square(0, 0, 10_000), fakeCrs, 0);
    const keep = landMaskFootprint(mask);
    expect(keep(0, 0)).toBe(true);
    expect(keep(ANTARCTIC_FIELD_MAX_RADIUS - 1, 0)).toBe(true);
    expect(keep(ANTARCTIC_FIELD_MAX_RADIUS + 1, 0)).toBe(false);
  });
});
