/**
 * Land mask: a point-in-land test in CRS metres, built from the committed
 * `public/land-mask.geojson` (Natural Earth 10m land + Antarctic ice shelves,
 * see scripts/prepare-land-mask.ts).
 *
 * Why: the ITS_LIVE mosaics carry valid velocities over open ocean (sea ice
 * and iceberg drift). Around Antarctica that drift circles the continent and
 * reads as concentric arcs around the pole, so the field is clipped to land
 * plus ice shelves. This removes a visual artifact while keeping the ice
 * velocity that the visualization is about.
 */

import type { Crs } from '../data/crs';

interface MaskGeometry {
  type: string;
  coordinates: unknown;
}

/** A polygon prepared in CRS metres. */
interface PreparedPolygon {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Outer ring only, as [x0, y0, x1, y1, ...]. */
  ring: Float64Array;
}

export interface LandMask {
  /** True when (x, y) lies inside any land or ice-shelf polygon. */
  contains(x: number, y: number): boolean;
  /** Number of prepared polygons. */
  size: number;
}

/**
 * The prepared coastline is simplified at 0.25 degrees (~20-28 km). Treat
 * points within this many metres of the drawn boundary as land too, so
 * simplification and ice-front mismatch do not delete real coastal ice cells
 * (notably the Larsen C ice shelf around -60, -67).
 */
const DEFAULT_BUFFER_METRES = 15_000;

/**
 * Maximum distance from the South Pole (metres) kept by the Antarctic field
 * footprint. Beyond this radius the mosaic is mostly outer-coast/ice-front
 * fringe mixed with offshore drift that the coarse mask boundary cannot
 * separate reliably; the acceptance check also requires no surviving cells
 * beyond 2500 km. Probes still test the land mask itself, which is not capped.
 */
export const ANTARCTIC_FIELD_MAX_RADIUS = 2_500_000;

/**
 * Convert the mask GeoJSON into a CRS-metres mask. Rings the projection
 * cannot represent are skipped. Points within `bufferMetres` of a polygon
 * boundary are treated as inside (default 15 km, see above).
 */
export function buildLandMask(
  collection: { features: { geometry: MaskGeometry | null }[] },
  crs: Crs,
  bufferMetres: number = DEFAULT_BUFFER_METRES,
): LandMask {
  const polys: PreparedPolygon[] = [];
  for (const feature of collection.features) {
    const g = feature.geometry;
    if (!g) continue;
    const parts =
      g.type === 'Polygon' ? [g.coordinates as number[][][]] : (g.coordinates as number[][][][]);
    for (const rings of parts) {
      const outer = rings[0];
      if (!outer || outer.length < 3) continue;
      const ring = new Float64Array(outer.length * 2);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let n = 0;
      // Rings that wrap the antimeridian (Antarctica does) list longitudes
      // that jump from +180 to -180. Feeding that jump to a polar
      // stereographic projection draws a straight chord across the pole and
      // inverts the containment test near the peninsula, so unwrap the
      // longitudes into a continuous sequence first.
      let prevLon: number | null = null;
      let lonOffset = 0;
      for (const [lon, lat] of outer) {
        if (lon === undefined || lat === undefined) continue;
        if (prevLon !== null) {
          const d = lon - prevLon;
          if (d > 180) lonOffset -= 360;
          else if (d < -180) lonOffset += 360;
        }
        prevLon = lon;
        const { x, y } = crs.forward(lon + lonOffset, lat);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        ring[n * 2] = x;
        ring[n * 2 + 1] = y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        n++;
      }
      if (n < 3) continue;
      polys.push({ minX, minY, maxX, maxY, ring: ring.subarray(0, n * 2) });
    }
  }
  const buffer = Math.max(0, bufferMetres);
  const buffer2 = buffer * buffer;
  return {
    size: polys.length,
    contains(x: number, y: number): boolean {
      for (const p of polys) {
        if (
          x < p.minX - buffer ||
          x > p.maxX + buffer ||
          y < p.minY - buffer ||
          y > p.maxY + buffer
        ) {
          continue;
        }
        if (
          x >= p.minX &&
          x <= p.maxX &&
          y >= p.minY &&
          y <= p.maxY &&
          pointInRing(x, y, p.ring)
        ) {
          return true;
        }
        if (buffer > 0 && distanceToRingSquared(x, y, p.ring) <= buffer2) return true;
      }
      return false;
    },
  };
}

/**
 * Field footprint for the Antarctic mosaic: land/ice-shelf mask plus the
 * 2500 km polar radius cap. Shared by the app and the verification script so
 * both measure the field the shaders actually receive.
 */
export function landMaskFootprint(mask: LandMask): (x: number, y: number) => boolean {
  return (x, y) =>
    x * x + y * y <= ANTARCTIC_FIELD_MAX_RADIUS * ANTARCTIC_FIELD_MAX_RADIUS &&
    mask.contains(x, y);
}

/** Even-odd ray cast against a closed ring stored as [x0, y0, x1, y1, ...]. */
function pointInRing(x: number, y: number, ring: Float64Array): boolean {
  let inside = false;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i * 2]!;
    const yi = ring[i * 2 + 1]!;
    const xj = ring[j * 2]!;
    const yj = ring[j * 2 + 1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Squared distance from (x, y) to the closest edge of a closed ring. */
function distanceToRingSquared(x: number, y: number, ring: Float64Array): number {
  let best = Infinity;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const x1 = ring[j * 2]!;
    const y1 = ring[j * 2 + 1]!;
    const x2 = ring[i * 2]!;
    const y2 = ring[i * 2 + 1]!;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((x - x1) * dx + (y - y1) * dy) / len2 : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const ex = x - (x1 + t * dx);
    const ey = y - (y1 + t * dy);
    const d2 = ex * ex + ey * ey;
    if (d2 < best) best = d2;
  }
  return best;
}

/** Fetch and parse the committed mask file. */
export async function loadLandMask(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ features: { geometry: MaskGeometry | null }[] }> {
  const url = `${baseUrl}land-mask.geojson`;
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`land mask: ${url} -> HTTP ${res.status}`);
  const json = (await res.json()) as { type?: unknown; features?: unknown };
  if (json.type !== 'FeatureCollection' || !Array.isArray(json.features)) {
    throw new Error('land mask: expected a FeatureCollection');
  }
  return { features: json.features as { geometry: MaskGeometry | null }[] };
}
