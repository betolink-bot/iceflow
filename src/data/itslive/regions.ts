/**
 * Multi-region selection for the ITS_LIVE mosaics.
 *
 * The 16 RGI regions cover the world in separate COGs, each in its own CRS.
 * The app shows at most a couple of them at a time and must decide which from
 * the current viewport:
 *  - convert the viewport to a lon/lat bbox (the only space all regions share),
 *  - prefer the region covering the viewport centre,
 *  - take at most `maxRegions` regions that intersect the viewport,
 *  - when nothing intersects, fall back to the nearest region (or report no
 *    data, depending on `fallback: 'nearest' | 'none'`),
 *  - rebuild when the viewport is no longer covered by the loaded extents.
 *
 * Everything here is pure (no network, no MapLibre) so the policy is unit
 * tested; region extents come from the COG headers at open time
 * (`gridLonLatBBox` below).
 */

import type { Crs } from '../crs';
import type { GridGeometry } from '../projection';

/** Longitude/latitude bounding box in degrees. */
export interface LonLatBBox {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

/** A region and the lon/lat extent of its mosaic. */
export interface RegionExtent {
  id: string;
  bbox: LonLatBBox;
}

/** Clamp to the latitude range Web Mercator can represent. */
export const MERCATOR_MAX_LAT = 85.05112878;

/** Normalize a longitude to [-180, 180). */
export function normalizeLon(lon: number): number {
  const l = (((lon + 180) % 360) + 360) % 360 - 180;
  return l;
}

/**
 * Normalize a lon/lat bbox: clamp latitudes and keep longitudes in range.
 * `minLon > maxLon` means the box crosses the antimeridian; a span of the
 * whole world stays [-180, 180].
 */
export function normalizeLonLatBBox(b: LonLatBBox): LonLatBBox {
  const minLat = Math.max(-MERCATOR_MAX_LAT, Math.min(b.minLat, b.maxLat));
  const maxLat = Math.min(MERCATOR_MAX_LAT, Math.max(b.minLat, b.maxLat));
  const span = Math.abs(b.maxLon - b.minLon);
  let minLon = normalizeLon(b.minLon);
  let maxLon = normalizeLon(b.maxLon);
  if (span >= 360) {
    minLon = -180;
    maxLon = 180;
  }
  return { minLon, minLat, maxLon, maxLat };
}

/** Does the bbox contain the point (antimeridian-aware)? */
export function bboxContains(b: LonLatBBox, lon: number, lat: number): boolean {
  if (lat < b.minLat || lat > b.maxLat) return false;
  const x = normalizeLon(lon);
  if (b.minLon <= b.maxLon) return x >= b.minLon && x <= b.maxLon;
  // Wrapped box: inside when east of minLon or west of maxLon.
  return x >= b.minLon || x <= b.maxLon;
}

/** Lon span of a bbox in degrees (antimeridian-aware). */
function lonSpan(b: LonLatBBox): number {
  return b.minLon <= b.maxLon ? b.maxLon - b.minLon : 360 - (b.minLon - b.maxLon);
}

/** Intersection of two lon/lat bboxes, or null (antimeridian-aware). */
export function intersectLonLat(a: LonLatBBox, b: LonLatBBox): LonLatBBox | null {
  const minLat = Math.max(a.minLat, b.minLat);
  const maxLat = Math.min(a.maxLat, b.maxLat);
  if (maxLat <= minLat) return null;
  // Split each box into up to two non-wrapped pieces.
  const pieces = (x: LonLatBBox): { minLon: number; maxLon: number }[] =>
    x.minLon <= x.maxLon
      ? [{ minLon: x.minLon, maxLon: x.maxLon }]
      : [
          { minLon: x.minLon, maxLon: 180 },
          { minLon: -180, maxLon: x.maxLon },
        ];
  let best: { minLon: number; maxLon: number } | null = null;
  for (const p of pieces(a)) {
    for (const q of pieces(b)) {
      const minLon = Math.max(p.minLon, q.minLon);
      const maxLon = Math.min(p.maxLon, q.maxLon);
      if (maxLon > minLon && (!best || maxLon - minLon > best.maxLon - best.minLon)) {
        best = { minLon, maxLon };
      }
    }
  }
  return best ? { ...best, minLat, maxLat } : null;
}

/** Area of a lon/lat bbox in square degrees (approximate, fine for ranking). */
export function bboxArea(b: LonLatBBox): number {
  return Math.max(0, lonSpan(b)) * Math.max(0, b.maxLat - b.minLat);
}

/** Centre of a bbox (antimeridian-aware). */
export function bboxCenter(b: LonLatBBox): { lon: number; lat: number } {
  const span = lonSpan(b);
  const lon = b.minLon <= b.maxLon ? b.minLon + span / 2 : normalizeLon(b.minLon + span / 2);
  return { lon, lat: (b.minLat + b.maxLat) / 2 };
}

/** Rough great-circle-free distance in degrees from a point to a bbox (0 inside). */
export function distanceToBBox(b: LonLatBBox, lon: number, lat: number): number {
  if (bboxContains(b, lon, lat)) return 0;
  const dLat = lat < b.minLat ? b.minLat - lat : lat > b.maxLat ? lat - b.maxLat : 0;
  let dLon = 0;
  if (b.minLon <= b.maxLon) {
    dLon = lon < b.minLon ? b.minLon - lon : lon > b.maxLon ? lon - b.maxLon : 0;
  } else if (!(lon >= b.minLon || lon <= b.maxLon)) {
    dLon = Math.min(Math.abs(lon - b.minLon), Math.abs(lon - b.maxLon));
  }
  // Longitude degrees shrink with latitude; weight them so ranking is sane.
  const cos = Math.cos((Math.max(-89, Math.min(89, lat)) * Math.PI) / 180);
  return Math.hypot(dLon * cos, dLat);
}

export interface SelectRegionsOptions {
  /** Maximum number of regions to load at once (default 2). */
  maxRegions?: number;
  /** What to do when no region intersects: 'nearest' (default) or 'none'. */
  fallback?: 'nearest' | 'none';
  /**
   * Viewport area above which a region's small overlap is not enough to be
   * picked: when the camera sees a whole hemisphere, a region that only
   * touches the edge of the view would waste the particle budget. Regions
   * covering the centre are always kept.
   */
  minOverlapFraction?: number;
  /**
   * The point the camera is actually looking at (lon, lat). The viewport
   * bbox midpoint is not it on a wide globe view (the visible hemisphere is
   * foreshortened toward the horizon), so a region under the true centre
   * would otherwise not be recognised as containing it. Defaults to the
   * bbox centre.
   */
  viewCenter?: { lon: number; lat: number };
}

export interface RegionSelection {
  /** Regions to load, best first. Empty means "no data in view". */
  regions: RegionExtent[];
  /** True when a selected region covers the viewport centre. */
  centerCovered: boolean;
  /** True when at least one region intersects the viewport. */
  intersecting: boolean;
}

/**
 * Pick the regions to load for a viewport.
 *
 * Ranking of intersecting regions: covering the centre first, then overlap
 * area with the viewport (larger first). At most `maxRegions` are returned.
 */
export function selectRegions(
  viewport: LonLatBBox,
  extents: readonly RegionExtent[],
  opts: SelectRegionsOptions = {},
): RegionSelection {
  const { maxRegions = 2, fallback = 'nearest', minOverlapFraction = 0, viewCenter } = opts;
  const center = viewCenter ?? bboxCenter(viewport);
  const vpArea = Math.max(1e-9, bboxArea(viewport));
  const scored: { ext: RegionExtent; contains: boolean; overlap: number }[] = [];
  for (const ext of extents) {
    const inter = intersectLonLat(viewport, ext.bbox);
    if (!inter) continue;
    const contains = bboxContains(ext.bbox, center.lon, center.lat);
    const overlap = bboxArea(inter);
    // A region that only grazes the edge of a hemisphere-wide view is not
    // worth the particle budget; one under the centre always is.
    if (!contains && overlap / vpArea < minOverlapFraction) continue;
    scored.push({ ext, contains, overlap });
  }
  scored.sort((a, b) => Number(b.contains) - Number(a.contains) || b.overlap - a.overlap);
  const picked = scored.slice(0, Math.max(1, maxRegions));
  if (picked.length > 0) {
    return {
      regions: picked.map((p) => p.ext),
      centerCovered: picked.some((p) => p.contains),
      intersecting: true,
    };
  }
  if (fallback === 'none' || extents.length === 0) {
    return { regions: [], centerCovered: false, intersecting: false };
  }
  let nearest = extents[0]!;
  let best = distanceToBBox(nearest.bbox, center.lon, center.lat);
  for (const ext of extents.slice(1)) {
    const d = distanceToBBox(ext.bbox, center.lon, center.lat);
    if (d < best) {
      best = d;
      nearest = ext;
    }
  }
  return { regions: [nearest], centerCovered: false, intersecting: false };
}

/**
 * Is the viewport still covered by the loaded extents? Used to decide when
 * the loaded fields must be rebuilt after a pan/zoom.
 *
 * Covered means the viewport centre is inside a loaded extent AND at least
 * `minFraction` (default half) of the viewport's area overlaps the loaded
 * extents: a small pan inside the field costs nothing, leaving it rebuilds.
 */
export function viewportCovered(
  viewport: LonLatBBox,
  loaded: readonly LonLatBBox[],
  minFraction = 0.5,
): boolean {
  if (loaded.length === 0) return false;
  const center = bboxCenter(viewport);
  if (!loaded.some((b) => bboxContains(b, center.lon, center.lat))) return false;
  const vpArea = bboxArea(viewport);
  if (vpArea === 0) return true;
  let covered = 0;
  // Union area of the intersections; regions rarely overlap, so summing is a
  // good approximation (clamped to the viewport area).
  for (const b of loaded) {
    const inter = intersectLonLat(viewport, b);
    if (inter) covered += bboxArea(inter);
  }
  return Math.min(1, covered / vpArea) >= minFraction;
}

/**
 * Smallest longitude arc covering a set of longitudes, as [minLon, maxLon]
 * where minLon > maxLon means the arc crosses the antimeridian.
 */
export function lonRange(lons: readonly number[]): { minLon: number; maxLon: number } {
  const xs = lons.map(normalizeLon).sort((a, b) => a - b);
  if (xs.length === 0) return { minLon: -180, maxLon: 180 };
  if (xs.length === 1) return { minLon: xs[0]!, maxLon: xs[0]! };
  // Find the widest gap between consecutive points (cyclically); the arc
  // covers everything except that gap.
  let gap = xs[0]! + 360 - xs[xs.length - 1]!;
  let gapStart = xs.length - 1;
  for (let i = 1; i < xs.length; i++) {
    const g = xs[i]! - xs[i - 1]!;
    if (g > gap) {
      gap = g;
      gapStart = i - 1;
    }
  }
  if (gap < 1e-6) return { minLon: -180, maxLon: 180 };
  const minLon = normalizeLon(xs[(gapStart + 1) % xs.length]!);
  const maxLon = normalizeLon(xs[gapStart]!);
  return { minLon, maxLon };
}

/**
 * Lon/lat bbox of a raster grid in some CRS. The projection may curve across
 * the grid, so all four edges are sampled (not just the corners), and the
 * longitude range is the smallest arc covering the samples (a north-up grid
 * near the antimeridian is not a 360-degree box). If the grid rectangle
 * contains a pole, all longitudes are covered.
 */
export function gridLonLatBBox(crs: Crs, grid: GridGeometry): LonLatBBox {
  const x0 = grid.originX;
  const y0 = grid.originY;
  const x1 = x0 + grid.width * grid.resX;
  const y1 = y0 + grid.height * grid.resY;
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);
  // A polar mosaic can encircle the pole, in which case every longitude is
  // covered even though the sampled outline has gaps. The pole's projected
  // position tells us: it lies inside the grid rectangle exactly when the
  // mosaic wraps around it.
  const inside = (p: { x: number; y: number }) =>
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    p.x >= minX &&
    p.x <= maxX &&
    p.y >= minY &&
    p.y <= maxY;
  // A polar mosaic encircles the pole only when the pole's projected position
  // lies inside the grid AND the projection is a polar aspect (stereographic
  // about a pole). A UTM grid can contain (0,0) for the pole in its rectangle
  // without encircling it, which would wrongly claim every longitude.
  const polarAspect =
    crs.definition.proj === 'stere' && Math.abs(Math.abs(crs.definition.lat0 ?? 90) - 90) < 1e-6;
  const containsPole =
    polarAspect && (inside(crs.forward(0, 90)) || inside(crs.forward(0, -90)));

  const lons: number[] = [];
  let minLat = Infinity;
  let maxLat = -Infinity;
  const push = (x: number, y: number) => {
    const { lon, lat } = crs.inverse(x, y);
    // Far outside a projection's valid area (e.g. a UTM inverse at polar
    // mosaic corners) the series diverges: reject impossible values instead
    // of poisoning the extent with them.
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    if (lat < -90 || lat > 90 || lon < -360 || lon > 360) return;
    lons.push(lon);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  };
  const samples = 8;
  for (let i = 0; i <= samples; i++) {
    const f = i / samples;
    const x = x0 + (x1 - x0) * f;
    const y = y0 + (y1 - y0) * f;
    push(x, y0);
    push(x, y1);
    push(x0, y);
    push(x1, y);
  }
  // Also sample the interior on a coarse grid: some projections only fail
  // near corners, and interior points recover a usable extent.
  for (let j = 1; j < 4; j++) {
    for (let i = 1; i < 4; i++) {
      push(x0 + ((x1 - x0) * i) / 4, y0 + ((y1 - y0) * j) / 4);
    }
  }
  if (!Number.isFinite(minLat)) {
    // Nothing could be projected. An empty extent (not the whole world: that
    // would make this region match every viewport) means "unknown", so the
    // region can still be picked by fallback but never as an intersection.
    return { minLon: 0, minLat: 0, maxLon: 0, maxLat: 0 };
  }
  const lat0 = Math.max(-MERCATOR_MAX_LAT, minLat);
  const lat1 = Math.min(MERCATOR_MAX_LAT, maxLat);
  if (containsPole) return { minLon: -180, minLat: lat0, maxLon: 180, maxLat: lat1 };
  return { ...lonRange(lons), minLat: lat0, maxLat: lat1 };
}
