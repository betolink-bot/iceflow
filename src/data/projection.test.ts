/**
 * Projection tests: our explicit EPSG:3413 math is cross-checked against
 * proj4 (a dev/test-only dependency; it is never imported by app code).
 */

import { describe, expect, it } from 'vitest';
import proj4 from 'proj4';
import {
  bboxToWindow,
  intersectBBox,
  lonLatTo3413,
  lonLatToMercator,
  mercatorToLonLat,
  windowToBBox,
  x3413ToLonLat,
} from './projection';

/** Standard EPSG:3413 definition (NSIDC polar stereographic, variant B). */
const EPSG_3413 =
  '+proj=stere +lat_0=90 +lat_ts=70 +lon_0=-45 +k=1 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs';

const POINTS: { lon: number; lat: number }[] = [
  { lon: -45, lat: 70 },
  { lon: -42, lat: 72 },
  { lon: -50, lat: 69.2 },
  { lon: -60, lat: 80 },
  { lon: -20, lat: 65 },
  { lon: -90, lat: 78 },
  { lon: 10, lat: 82 },
  { lon: -30, lat: 60 },
  { lon: 170, lat: 74 },
];

describe('EPSG:3413 <-> EPSG:4326', () => {
  it('matches proj4 forward to sub-millimetre', () => {
    for (const p of POINTS) {
      const ours = lonLatTo3413(p.lon, p.lat);
      const ref = proj4(EPSG_3413, [p.lon, p.lat]);
      expect(ref[0]).toBeTypeOf('number');
      const dist = Math.hypot(ours.x - ref[0]!, ours.y - ref[1]!);
      expect(dist, `lon=${p.lon} lat=${p.lat}`).toBeLessThan(1e-3);
    }
  });

  it('matches proj4 inverse to better than 1e-6 degrees', () => {
    for (const p of POINTS) {
      const rp = lonLatTo3413(p.lon, p.lat);
      const ours = x3413ToLonLat(rp.x, rp.y);
      const ref = proj4(EPSG_3413, 'EPSG:4326', [rp.x, rp.y]);
      expect(Math.abs(ours.lon - ref[0]!), `lon at ${p.lon},${p.lat}`).toBeLessThan(1e-6);
      expect(Math.abs(ours.lat - ref[1]!), `lat at ${p.lon},${p.lat}`).toBeLessThan(1e-6);
    }
  });

  it('round-trips 3413 -> lng/lat -> 3413 within a micrometre', () => {
    for (const p of POINTS) {
      const rp = lonLatTo3413(p.lon, p.lat);
      const ll = x3413ToLonLat(rp.x, rp.y);
      const back = lonLatTo3413(ll.lon, ll.lat);
      expect(Math.hypot(back.x - rp.x, back.y - rp.y)).toBeLessThan(1e-6);
    }
  });

  it('maps the pole to (0, 0) and back to lon_0', () => {
    const rp = lonLatTo3413(-45, 90);
    expect(Math.hypot(rp.x, rp.y)).toBeLessThan(1e-6);
    const ll = x3413ToLonLat(0, 0);
    expect(ll.lat).toBe(90);
    expect(ll.lon).toBe(-45);
  });
});

describe('grid helpers', () => {
  const grid = {
    originX: -700,
    originY: 1000,
    resX: 100,
    resY: -50,
    width: 20,
    height: 40,
  };

  it('converts a bbox to a clamped pixel window', () => {
    // resX = 100 -> x spans 0.5..3.5; resY = -50 -> y spans 4..1 (north-up).
    const win = bboxToWindow(grid, { minX: -650, minY: 800, maxX: -350, maxY: 950 });
    expect(win).toEqual({ x: 0, y: 1, width: 4, height: 3 });
  });

  it('clamps a window outside the grid', () => {
    const win = bboxToWindow(grid, { minX: -9000, minY: -9000, maxX: -8000, maxY: -8000 });
    expect(win.width).toBe(0);
    expect(win.height).toBe(0);
  });

  it('round-trips window -> bbox -> window', () => {
    const win = { x: 3, y: 5, width: 7, height: 9 };
    const bbox = windowToBBox(grid, win);
    const back = bboxToWindow(grid, bbox);
    expect(back).toEqual(win);
  });

  it('intersects bboxes', () => {
    const a = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
    const b = { minX: 5, minY: -5, maxX: 20, maxY: 7 };
    expect(intersectBBox(a, b)).toEqual({ minX: 5, minY: 0, maxX: 10, maxY: 7 });
    expect(intersectBBox(a, { minX: 20, minY: 20, maxX: 30, maxY: 30 })).toBeNull();
  });
});

describe('Web Mercator helpers', () => {
  it('round-trips lon/lat through metres', () => {
    for (const p of POINTS) {
      const m = lonLatToMercator(p.lon, p.lat);
      const back = mercatorToLonLat(m.x, m.y);
      expect(Math.abs(back.lon - p.lon)).toBeLessThan(1e-9);
      expect(Math.abs(back.lat - p.lat)).toBeLessThan(1e-9);
    }
  });
});
