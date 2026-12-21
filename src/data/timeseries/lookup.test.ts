/**
 * Unit tests for the datacube catalog lookup (lon/lat -> cube + point in the
 * cube's CRS). Pure: no network.
 *
 * Fixture points are real cube polygon centres from catalog.ts, projected to
 * lon/lat with the cube CRS; the "inside" case then re-projects back and must
 * land inside the same polygon. The "outside" cases are open ocean / the far
 * side of the planet, where no cube polygon should match.
 */

import { describe, expect, it } from 'vitest';
import { DATACUBES, DATACUBE_ROOT } from './catalog';
import { DATACUBE_PROJ4, cubeUrl, findCubes, pointInRing } from './lookup';
import { createCrs } from '../crs';

/** Ring centroid of a closed ring (first point repeated at the end). */
function ringCentre(ring: ReadonlyArray<readonly [number, number]>): [number, number] {
  let sx = 0;
  let sy = 0;
  const n = ring.length - 1;
  for (let i = 0; i < n; i++) {
    sx += ring[i]![0];
    sy += ring[i]![1];
  }
  return [sx / n, sy / n];
}

describe('catalog', () => {
  it('has entries and a root URL', () => {
    expect(DATACUBES.length).toBeGreaterThan(1000);
    expect(DATACUBE_ROOT).toMatch(/^https:\/\/its-live-data\.s3\.amazonaws\.com\/datacubes\/timeseries\//);
  });

  it('every cube EPSG has a projection definition', () => {
    const epsgs = new Set(DATACUBES.map((c) => c.epsg));
    for (const epsg of epsgs) {
      expect(DATACUBE_PROJ4[epsg], `missing proj4 def for EPSG:${epsg}`).toBeTruthy();
    }
  });

  it('builds cube URLs under the root', () => {
    expect(cubeUrl(DATACUBES[0]!)).toBe(`${DATACUBE_ROOT}${DATACUBES[0]!.cube}/`);
  });
});

describe('pointInRing', () => {
  const square: [number, number][] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
    [0, 0],
  ];
  it('accepts the interior and the boundary', () => {
    expect(pointInRing(5, 5, square)).toBe(true);
    expect(pointInRing(0, 5, square)).toBe(true);
    expect(pointInRing(10, 10, square)).toBe(true);
  });
  it('rejects the exterior', () => {
    expect(pointInRing(-1, 5, square)).toBe(false);
    expect(pointInRing(11, 11, square)).toBe(false);
  });
});

describe('findCubes', () => {
  it('finds the cube covering a real polygon centre (inside)', () => {
    // Use a Greenland cube so the test matches the probe point.
    const entry = DATACUBES.find((c) => c.epsg === 3413);
    expect(entry).toBeTruthy();
    const [x, y] = ringCentre(entry!.polygon);
    const { lon, lat } = createCrs(entry!.epsg, DATACUBE_PROJ4[entry!.epsg]).inverse(x, y);

    const matches = findCubes(lon, lat);
    expect(matches.length).toBeGreaterThan(0);
    const mine = matches.find((m) => m.url === cubeUrl(entry!));
    expect(mine).toBeTruthy();
    expect(mine!.epsg).toBe(entry!.epsg);
    // The projected point must land inside this cube's polygon.
    expect(pointInRing(mine!.x, mine!.y, entry!.polygon)).toBe(true);
  });

  it('returns no cube for open ocean / far-away points (outside)', () => {
    // Mid Pacific, mid Atlantic, and a point on the equator in the Atlantic.
    for (const [lon, lat] of [
      [-160, 0],
      [-30, 0],
      [0, -60],
    ] as const) {
      expect(findCubes(lon, lat), `lon ${lon} lat ${lat}`).toEqual([]);
    }
  });

  it('gives the clicked point in the cube CRS (re-projection round-trip)', () => {
    const entry = DATACUBES.find((c) => c.epsg === 3413)!;
    const crs = createCrs(entry.epsg, DATACUBE_PROJ4[entry.epsg]);
    const [x, y] = ringCentre(entry.polygon);
    const { lon, lat } = crs.inverse(x, y);
    const match = findCubes(lon, lat).find((m) => m.url === cubeUrl(entry))!;
    expect(match.x).toBeCloseTo(x, 0);
    expect(match.y).toBeCloseTo(y, 0);
  });
});
