/**
 * Region selection tests: viewport -> regions policy, lon/lat bbox helpers
 * (antimeridian handling), and grid extents computed from a real CRS.
 */

import { describe, expect, it } from 'vitest';
import { createCrs } from '../crs';
import type { RegionExtent } from './regions';
import {
  bboxContains,
  bboxCenter,
  distanceToBBox,
  gridLonLatBBox,
  intersectLonLat,
  lonRange,
  normalizeLonLatBBox,
  selectRegions,
  viewportCovered,
} from './regions';

const GREENLAND: RegionExtent = {
  id: 'RGI05A',
  bbox: { minLon: -75, minLat: 58, maxLon: -10, maxLat: 84 },
};
const ICELAND: RegionExtent = {
  id: 'RGI06A',
  bbox: { minLon: -25, minLat: 63, maxLon: -13, maxLat: 67 },
};
const ALASKA: RegionExtent = {
  id: 'RGI01A',
  bbox: { minLon: -170, minLat: 55, maxLon: -130, maxLat: 72 },
};
const EXTENTS = [GREENLAND, ICELAND, ALASKA];

const vp = (minLon: number, minLat: number, maxLon: number, maxLat: number) => ({
  minLon,
  minLat,
  maxLon,
  maxLat,
});

describe('selectRegions', () => {
  it('prefers the region covering the viewport centre', () => {
    // Centre over the Atlantic (-20, 65) is inside Greenland's extent
    // (-75..-10, 58..84); Iceland only clips the box's south-east corner.
    const sel = selectRegions(vp(-30, 62, -10, 68), EXTENTS);
    expect(sel.regions[0]!.id).toBe('RGI05A');
    expect(sel.centerCovered).toBe(true);
    expect(sel.intersecting).toBe(true);
  });

  it('returns at most two regions by default', () => {
    const sel = selectRegions(vp(-180, 50, 180, 90), EXTENTS);
    expect(sel.regions.length).toBe(2);
  });

  it('honours maxRegions', () => {
    expect(selectRegions(vp(-180, 50, 180, 90), EXTENTS, { maxRegions: 1 }).regions.length).toBe(1);
  });

  it('ranks by overlap area when nothing covers the centre', () => {
    // Centre in the Atlantic between the regions; Greenland overlaps most.
    const sel = selectRegions(vp(-60, 55, -20, 70), EXTENTS);
    expect(sel.regions[0]!.id).toBe('RGI05A');
    expect(sel.centerCovered).toBe(true);
  });

  it('falls back to the nearest region when nothing intersects', () => {
    const sel = selectRegions(vp(60, 40, 80, 50), EXTENTS); // Asia
    expect(sel.intersecting).toBe(false);
    expect(sel.regions.length).toBe(1);
    // Nearest to Central Asia is Alaska? No: compute distances honestly.
    const c = bboxCenter(vp(60, 40, 80, 50));
    const d = EXTENTS.map((e) => ({ id: e.id, d: distanceToBBox(e.bbox, c.lon, c.lat) }));
    d.sort((a, b) => a.d - b.d);
    expect(sel.regions[0]!.id).toBe(d[0]!.id);
  });

  it('can report no data instead of a nearest fallback', () => {
    const sel = selectRegions(vp(60, 40, 80, 50), EXTENTS, { fallback: 'none' });
    expect(sel.regions).toEqual([]);
    expect(sel.intersecting).toBe(false);
  });

  it('handles an empty catalog', () => {
    expect(selectRegions(vp(0, 0, 10, 10), []).regions).toEqual([]);
  });

  it('is antimeridian-aware', () => {
    const ext: RegionExtent = { id: 'X', bbox: { minLon: 170, minLat: 60, maxLon: -170, maxLat: 70 } };
    const sel = selectRegions(vp(175, 62, 179, 68), [ext]);
    expect(sel.regions[0]!.id).toBe('X');
    expect(sel.centerCovered).toBe(true);
  });
});

describe('lon/lat bbox helpers', () => {
  it('normalizes and clamps', () => {
    const b = normalizeLonLatBBox({ minLon: -200, minLat: -95, maxLon: 200, maxLat: 95 });
    expect(b.minLat).toBe(-85.05112878);
    expect(b.maxLat).toBe(85.05112878);
    expect(b.minLon).toBe(-180);
    expect(b.maxLon).toBe(180);
  });

  it('keeps an antimeridian-crossing box wrapped', () => {
    const b = normalizeLonLatBBox({ minLon: 170, minLat: -10, maxLon: 190, maxLat: 10 });
    expect(b.minLon).toBe(170);
    expect(b.maxLon).toBe(-170);
  });

  it('tests containment for wrapped boxes', () => {
    const b = { minLon: 170, minLat: 60, maxLon: -170, maxLat: 70 };
    expect(bboxContains(b, 175, 65)).toBe(true);
    expect(bboxContains(b, -175, 65)).toBe(true);
    expect(bboxContains(b, 0, 65)).toBe(false);
    expect(bboxContains(b, 175, 80)).toBe(false);
  });

  it('intersects wrapped boxes', () => {
    const a = { minLon: 170, minLat: 60, maxLon: -170, maxLat: 70 };
    const b = { minLon: -175, minLat: 62, maxLon: 175, maxLat: 68 };
    const i = intersectLonLat(a, b);
    expect(i).not.toBeNull();
    // The overlap consists of two pieces (170..175 and -175..-170); the
    // larger one is returned, and either is inside the wrapped box.
    expect(bboxContains(a, i!.minLon, 65)).toBe(true);
    expect(bboxContains(a, i!.maxLon, 65)).toBe(true);
    expect(intersectLonLat(a, { minLon: 0, minLat: 60, maxLon: 10, maxLat: 70 })).toBeNull();
  });

  it('computes the centre of a wrapped box', () => {
    const c = bboxCenter({ minLon: 170, minLat: 0, maxLon: -170, maxLat: 10 });
    // 180 and -180 are the same meridian.
    expect(Math.abs(c.lon)).toBeCloseTo(180, 6);
    expect(c.lat).toBeCloseTo(5);
  });

  it('finds the smallest longitude arc', () => {
    expect(lonRange([-178, 178, 179])).toEqual({ minLon: 178, maxLon: -178 });
    expect(lonRange([-20, 0, 20])).toEqual({ minLon: -20, maxLon: 20 });
    // Two antipodal lons: the arc has zero width at the shared meridian.
    const edge = lonRange([-180, 180]);
    expect(edge.maxLon - edge.minLon).toBe(0);
  });
});

describe('viewportCovered', () => {
  it('is covered inside a loaded extent', () => {
    expect(viewportCovered(vp(-50, 65, -40, 72), [GREENLAND.bbox])).toBe(true);
  });

  it('is not covered when the centre leaves the extent', () => {
    expect(viewportCovered(vp(10, 60, 30, 70), [GREENLAND.bbox])).toBe(false);
  });

  it('is not covered when less than half the viewport overlaps', () => {
    // Viewport (-30..30, 65..72): only -30..-10 (20 of 60 deg lon) overlaps
    // Greenland, and its centre (0, 68.5) is outside the extent.
    expect(viewportCovered(vp(-30, 65, 30, 72), [GREENLAND.bbox])).toBe(false);
    // ... and it stays uncovered at any fraction because the centre is out.
    expect(viewportCovered(vp(-30, 65, 30, 72), [GREENLAND.bbox], 0.3)).toBe(false);
    // Centre inside a narrow extent, but only a fifth of the viewport
    // overlaps it: covered only once the required fraction drops to 0.2.
    const sliver = { minLon: -50, minLat: 60, maxLon: -40, maxLat: 80 };
    const wide = vp(-70, 65, -20, 72);
    expect(viewportCovered(wide, [sliver])).toBe(false);
    expect(viewportCovered(wide, [sliver], 0.2)).toBe(true);
  });

  it('is never covered with nothing loaded', () => {
    expect(viewportCovered(vp(-50, 65, -40, 72), [])).toBe(false);
  });
});

describe('gridLonLatBBox', () => {
  // Real RGI05A header geometry: EPSG:3413, 120 m, 13333x23334 from
  // (-699967.5, -599992.5). Its extent must include Greenland and not span
  // the whole world.
  const crs = createCrs(3413);
  const grid = {
    originX: -699967.5,
    originY: -599992.5,
    resX: 120,
    resY: -120,
    width: 13333,
    height: 23334,
  };

  it('computes a plausible extent for the Greenland mosaic', () => {
    const b = gridLonLatBBox(crs, grid);
    expect(b.minLat).toBeLessThan(60);
    expect(b.maxLat).toBeGreaterThan(83);
    // Greenland is lon ~ -73..-11.
    expect(bboxContains(b, -42, 72)).toBe(true);
    // The grid rectangle does not reach the pole, so the extent is the
    // smallest arc around the samples, not a 360-degree wrap.
    expect(b.maxLon - b.minLon).toBeGreaterThan(40);
    expect(b.maxLon - b.minLon).toBeLessThan(350);
    expect(bboxContains(b, -94.39, 58.4)).toBe(true);
    expect(bboxContains(b, 11.3, 84.38)).toBe(true);
  });

  it('does not wrap the whole world for a narrow non-polar region', () => {
    const utm = createCrs(32632); // UTM 32N, central Europe
    const small = {
      originX: 400000,
      originY: 5200000,
      resX: 120,
      resY: -120,
      width: 1000,
      height: 1000,
    };
    const b = gridLonLatBBox(utm, small);
    expect(b.maxLon - b.minLon).toBeLessThan(20);
    expect(b.maxLat - b.minLat).toBeLessThan(20);
    // UTM 32N x=400..520k, y=5.08..5.2M is around 8 deg E, 46 N.
    expect(bboxContains(b, 8, 46)).toBe(true);
  });
});
