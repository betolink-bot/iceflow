/**
 * Time-series datacube lookup: lon/lat -> the cube covering it, plus the point
 * in that cube's own CRS.
 *
 * The committed catalog (catalog.ts) lists every cube's footprint in its own
 * EPSG metres; this module projects the clicked lon/lat into each candidate
 * cube's CRS (via the generic CRS code in ../../data/crs) and keeps the cubes
 * whose polygon contains the point. Neighbouring cubes overlap at their edges
 * (the tiles are not clipped to each other), so several can match: the caller
 * gets all of them and picks by data density.
 *
 * Pure: no network, no Zarr, unit-testable.
 */

import { createCrs } from '../crs';
import { DATACUBES, DATACUBE_ROOT } from './catalog';
import type { DatacubeEntry } from './catalog';

/** One cube covering the point, with the point in that cube's CRS. */
export interface CubeMatch {
  /** Public Zarr v3 root URL of the cube. */
  url: string;
  /** EPSG code of the cube's x/y coordinates. */
  epsg: number;
  /** The clicked point projected into the cube's CRS, metres. */
  x: number;
  y: number;
}

/**
 * proj4 definitions for the EPSG codes the cube catalog uses (the datacubes
 * are split by UTM zone and polar stereographic, like the mosaics). Kept here,
 * next to the lookup that needs them, instead of in the built-in KNOWN_CRS
 * table: these are data-catalog CRSes, not IceFlow display regions.
 */
export const DATACUBE_PROJ4: Readonly<Record<number, string>> = {
  3031: '+proj=stere +lat_0=-90 +lat_ts=-71 +lon_0=0 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs',
  3413: '+proj=stere +lat_0=90 +lat_ts=70 +lon_0=-45 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs',
  // UTM north zones 2..48 and south zones 18..59, as the catalog uses them.
  32602: '+proj=utm +zone=2 +datum=WGS84 +units=m +no_defs',
  32603: '+proj=utm +zone=3 +datum=WGS84 +units=m +no_defs',
  32609: '+proj=utm +zone=9 +datum=WGS84 +units=m +no_defs',
  32610: '+proj=utm +zone=10 +datum=WGS84 +units=m +no_defs',
  32611: '+proj=utm +zone=11 +datum=WGS84 +units=m +no_defs',
  32612: '+proj=utm +zone=12 +datum=WGS84 +units=m +no_defs',
  32632: '+proj=utm +zone=32 +datum=WGS84 +units=m +no_defs',
  32633: '+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs',
  32637: '+proj=utm +zone=37 +datum=WGS84 +units=m +no_defs',
  32638: '+proj=utm +zone=38 +datum=WGS84 +units=m +no_defs',
  32642: '+proj=utm +zone=42 +datum=WGS84 +units=m +no_defs',
  32643: '+proj=utm +zone=43 +datum=WGS84 +units=m +no_defs',
  32644: '+proj=utm +zone=44 +datum=WGS84 +units=m +no_defs',
  32645: '+proj=utm +zone=45 +datum=WGS84 +units=m +no_defs',
  32646: '+proj=utm +zone=46 +datum=WGS84 +units=m +no_defs',
  32647: '+proj=utm +zone=47 +datum=WGS84 +units=m +no_defs',
  32648: '+proj=utm +zone=48 +datum=WGS84 +units=m +no_defs',
  32718: '+proj=utm +zone=18 +south +datum=WGS84 +units=m +no_defs',
  32719: '+proj=utm +zone=19 +south +datum=WGS84 +units=m +no_defs',
  32724: '+proj=utm +zone=24 +south +datum=WGS84 +units=m +no_defs',
  32725: '+proj=utm +zone=25 +south +datum=WGS84 +units=m +no_defs',
  32742: '+proj=utm +zone=42 +south +datum=WGS84 +units=m +no_defs',
  32743: '+proj=utm +zone=43 +south +datum=WGS84 +units=m +no_defs',
  32759: '+proj=utm +zone=59 +south +datum=WGS84 +units=m +no_defs',
};

/** CRS for a cube EPSG code, memoized (createCrs caches too, by epsg+def). */
function cubeCrs(epsg: number) {
  const def = DATACUBE_PROJ4[epsg];
  return createCrs(epsg, def);
}

/** Point-in-polygon (ray casting) for a closed ring; boundary counts as inside. */
export function pointInRing(
  x: number,
  y: number,
  ring: ReadonlyArray<readonly [number, number]>,
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    // On-edge test: the point lies on this segment.
    const cross = (x - xj) * (yi - yj) - (y - yj) * (xi - xj);
    const onSeg =
      Math.abs(cross) < 1e-9 &&
      x >= Math.min(xi, xj) - 1e-9 &&
      x <= Math.max(xi, xj) + 1e-9 &&
      y >= Math.min(yi, yj) - 1e-9 &&
      y <= Math.max(yi, yj) + 1e-9;
    if (onSeg) return true;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Public URL of a cube's Zarr root (a trailing slash is added). */
export function cubeUrl(entry: DatacubeEntry): string {
  return `${DATACUBE_ROOT}${entry.cube}/`;
}

/**
 * All cubes whose footprint contains the lon/lat, with the point in each
 * cube's CRS. Empty when no cube covers the point (e.g. open ocean).
 *
 * A cube is skipped (never guessed) when its EPSG has no known projection
 * definition, so a missing entry shows up as "no cube" instead of wrong
 * coordinates. The polygon test is exact: the point must lie inside the ring.
 */
export function findCubes(lon: number, lat: number): CubeMatch[] {
  const matches: CubeMatch[] = [];
  for (const entry of DATACUBES) {
    if (!DATACUBE_PROJ4[entry.epsg]) continue;
    const crs = cubeCrs(entry.epsg);
    const { x, y } = crs.forward(lon, lat);
    if (!pointInRing(x, y, entry.polygon)) continue;
    matches.push({ url: cubeUrl(entry), epsg: entry.epsg, x, y });
  }
  return matches;
}
