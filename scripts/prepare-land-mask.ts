/**
 * Prepare the land mask used to keep the particle field on ice.
 *
 * The ITS_LIVE mosaics carry valid velocities over open ocean (sea ice and
 * iceberg drift). Around Antarctica that drift circles the continent and
 * reads as concentric arcs around the pole, which users see as an artifact.
 * The field is therefore clipped to land plus ice shelves.
 *
 * Source: Natural Earth 10m land and 10m Antarctic ice shelves, simplified and
 * committed as public/land-mask.geojson. Land is what matters for Antarctica
 * (the 110m countries polygon already covers the pole), but the ice shelves
 * are essential: Ross, Ronne and Larsen sit below 78 degrees S and would be
 * deleted as "ocean" by a land-only mask. The 10m ice-shelf layer also carries
 * Larsen C; buildLandMask adds a small coastal buffer to absorb the 0.25 deg
 * simplification.
 *
 * Run: npx tsx scripts/prepare-land-mask.ts
 */
import { writeFile } from 'node:fs/promises';

const BASE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson';
const SOURCES = ['ne_10m_land.geojson', 'ne_10m_antarctic_ice_shelves_polys.geojson'];

/** Douglas-Peucker on a lon/lat ring, tolerance in degrees. */
function simplifyRing(ring: number[][], tolerance: number): number[][] {
  const sqTol = tolerance * tolerance;
  const keep = new Uint8Array(ring.length);
  keep[0] = 1;
  keep[ring.length - 1] = 1;
  const stack: [number, number][] = [[0, ring.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    const [x0, y0] = ring[first] as [number, number];
    const [x1, y1] = ring[last] as [number, number];
    const dx = x1! - x0!;
    const dy = y1! - y0!;
    const len2 = dx * dx + dy * dy;
    let best = -1;
    let bestDist = sqTol;
    for (let i = first + 1; i < last; i++) {
      const [px, py] = ring[i] as [number, number];
      let t = len2 > 0 ? ((px! - x0!) * dx + (py! - y0!) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = px! - (x0! + t * dx);
      const ey = py! - (y0! + t * dy);
      const d = ex * ex + ey * ey;
      if (d > bestDist) {
        bestDist = d;
        best = i;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([first, best], [best, last]);
    }
  }
  return ring.filter((_, i) => keep[i]);
}

/** Ring area in square degrees, for dropping slivers. */
function ringArea(ring: number[][]): number {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] as [number, number];
    const [xj, yj] = ring[j] as [number, number];
    a += xj! * yi! - xi! * yj!;
  }
  return Math.abs(a / 2);
}

const TOLERANCE = 0.25; // degrees, ~25 km at 60S: the mask is only used at overview zooms
const MIN_AREA = 0.5; // square degrees

interface Geometry {
  type: string;
  coordinates: unknown;
}
interface Feature {
  geometry: Geometry | null;
}

const out: { type: 'FeatureCollection'; features: { type: 'Feature'; properties: Record<string, never>; geometry: Geometry }[] } = {
  type: 'FeatureCollection',
  features: [],
};
let kept = 0;
let dropped = 0;
for (const name of SOURCES) {
  const res = await fetch(`${BASE}/${name}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const fc = (await res.json()) as { features: Feature[] };
  for (const f of fc.features) {
    if (!f.geometry) continue;
    const polys: number[][][][] =
      f.geometry.type === 'Polygon' ? [f.geometry.coordinates as number[][][]] : (f.geometry.coordinates as number[][][][]);
    for (const poly of polys) {
      const outer = poly[0];
      if (!outer || outer.length < 4 || ringArea(outer) < MIN_AREA) {
        dropped++;
        continue;
      }
      const simplified = simplifyRing(outer, TOLERANCE).map(([lon, lat]) => [
        Math.round(lon! * 1000) / 1000,
        Math.round(lat! * 1000) / 1000,
      ]);
      if (simplified.length < 4) {
        dropped++;
        continue;
      }
      out.features.push({
        type: 'Feature',
        properties: {},
        geometry: { type: 'Polygon', coordinates: [simplified] },
      });
      kept++;
    }
  }
}
// Southern hemisphere only: the mask exists for the Antarctic drift, and the
// northern ITS_LIVE regions are already glacier-covered.
out.features = out.features.filter((f) => {
  const ring = (f.geometry.coordinates as number[][][])[0]!;
  const maxLat = Math.max(...ring.map((c) => c[1]!));
  return maxLat < 0;
});
const json = JSON.stringify(out);
await writeFile(new URL('../public/land-mask.geojson', import.meta.url), json);
console.log(`polygons kept ${kept}, dropped ${dropped}, features written ${out.features.length}, bytes ${json.length}`);
