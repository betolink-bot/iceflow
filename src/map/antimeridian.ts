/**
 * Antimeridian splitting for GeoJSON geometries.
 *
 * A ring or line whose coordinates jump from 179 to -179 is ambiguous in plain
 * lon/lat space: the segment between the two points runs the long way round the
 * world, and MapLibre draws exactly that, a line straight across the map (the
 * wrapped-line artifact at low zoom). The fix is to cut every geometry at the
 * antimeridian and close each piece along it, so each drawn segment is the
 * short one and nothing spans the globe.
 *
 * Pure functions over plain coordinates, so the behaviour (including the
 * closure along the antimeridian) is unit tested without MapLibre.
 */

/** [lon, lat] in degrees (structurally a GeoJSON position). */
export type Position = [number, number];

/** GeoJSON positions are number[]; validate the pair we index as lon/lat. */
function asPositions(coords: GeoJSON.Position[]): Position[] {
  return coords.map(([lon, lat]) => [lon ?? 0, lat ?? 0]);
}

/** A bbox in lon/lat, used only to attach holes to their exterior part. */
interface BBox {
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

function bboxOf(ring: Position[]): BBox {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lon, lat] of ring) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { minLon, maxLon, minLat, maxLat };
}

function bboxContains(box: BBox, [lon, lat]: Position): boolean {
  return lon >= box.minLon && lon <= box.maxLon && lat >= box.minLat && lat <= box.maxLat;
}

/**
 * Unwrap longitudes so consecutive values differ by at most 180 degrees.
 *
 * This turns a ring written with a 179 -> -179 jump into one where that segment
 * is 179 -> 181, which is the same geometry without the wrap ambiguity. An
 * exact 360 jump (the same meridian written twice) unwraps to 0.
 */
function unwrapLons(lons: readonly number[]): number[] {
  const out: number[] = [lons[0] ?? 0];
  for (let i = 1; i < lons.length; i++) {
    let delta = (lons[i] ?? 0) - (lons[i - 1] ?? 0);
    if (delta > 180) delta -= 360;
    else if (delta < -180) delta += 360;
    out.push((out[i - 1] ?? 0) + delta);
  }
  return out;
}

/**
 * Cut one path (ring or line) into chains at every antimeridian crossing.
 *
 * The input is a path in [-180, 180] lon; the output chains are in unwrapped
 * lon (they may run past +-180) and every chain endpoint other than the
 * path's own start/end lies exactly on a meridian 180 + 360k. A path with no
 * crossing comes back as one chain equal to the input.
 */
function splitPath(path: Position[]): Position[][] {
  if (path.length < 2) return [path];
  const lats = path.map((p) => p[1]);
  const lons = unwrapLons(path.map((p) => p[0]));

  const chains: Position[][] = [];
  let current: Position[] = [[lons[0] ?? 0, lats[0] ?? 0]];
  for (let i = 1; i < path.length; i++) {
    const a = lons[i - 1] ?? 0;
    const c = lons[i] ?? 0;
    const la = lats[i - 1] ?? 0;
    const lc = lats[i] ?? 0;
    if (c === a) {
      current.push([c, lc]);
      continue;
    }
    const lo = Math.min(a, c);
    const hi = Math.max(a, c);
    // Every meridian 180 + 360k strictly between a and c is crossed once.
    for (let k = Math.floor((lo - 180) / 360) + 1; 180 + 360 * k < hi; k++) {
      const meridian = 180 + 360 * k;
      const t = (meridian - a) / (c - a);
      const lat = la + t * (lc - la);
      current.push([meridian, lat]);
      chains.push(current);
      current = [[meridian, lat]];
    }
    current.push([c, lc]);
  }
  chains.push(current);

  // A closed ring's last chain ends where its first begins: merge them so every
  // chain runs from one antimeridian crossing to another. Open lines keep
  // their first and last chains separate.
  const closed = path[0]![0] === path[path.length - 1]![0] && path[0]![1] === path[path.length - 1]![1];
  if (closed && chains.length > 1) {
    const last = chains.pop()!;
    const first = chains[0]!;
    chains[0] = [...last, ...first.slice(1)];
  }
  return chains;
}

/**
 * Shift one chain by a multiple of 360 into [-180, 180].
 *
 * All points of a chain get the same shift, so a chain keeps its shape and its
 * endpoints stay on the same antimeridian representation.
 */
function wrapChain(chain: Position[]): Position[] {
  const lons = chain.map((p) => p[0]);
  const mid = (Math.min(...lons) + Math.max(...lons)) / 2;
  const shift = 360 * Math.round(mid / 360);
  return chain.map(([lon, lat]) => [lon - shift, lat]);
}

/**
 * Close a chain into a ring by running along the antimeridian from its end
 * back to its start (both are on the same meridian after wrapping).
 */
function closeRing(chain: Position[]): Position[] {
  const first = chain[0]!;
  const last = chain[chain.length - 1]!;
  const out = chain.slice();
  // A pathological chain spanning more than half the globe can end on a
  // different meridian than it started: close it straight (best effort).
  if (first[0] !== last[0]) out.push([first[0], last[1]]);
  out.push([first[0], first[1]]);
  return out;
}

/** Split one closed ring into rings confined to [-180, 180]. */
export function splitRing(ring: Position[]): Position[][] {
  const chains = splitPath(ring);
  if (chains.length === 1) {
    // No interior crossing, but the ring may still mix +180 and -180
    // representations: wrap it so consecutive points never jump.
    return [wrapChain(chains[0]!)];
  }
  return chains.map((chain) => closeRing(wrapChain(chain)));
}

/** Split one line into lines confined to [-180, 180]. */
export function splitLine(line: Position[]): Position[][] {
  const chains = splitPath(line);
  if (chains.length === 1) return [line];
  return chains.map(wrapChain);
}

/**
 * Split one polygon (exterior ring first, then holes) into polygons.
 *
 * Holes are split like exteriors and re-attached to the part that contains
 * them; at 110m scale a hole crossing the antimeridian is unlikely, but the
 * assignment keeps the output valid where it happens.
 */
export function splitPolygon(rings: Position[][]): Position[][][] {
  if (rings.length === 0) return [];
  const parts = splitRing(rings[0]!).map((ring) => ({ rings: [ring], bbox: bboxOf(ring) }));
  for (const hole of rings.slice(1)) {
    for (const holePart of splitRing(hole)) {
      const point = holePart[0]!;
      const host = parts.find((p) => bboxContains(p.bbox, point)) ?? parts[0];
      host?.rings.push(holePart);
    }
  }
  return parts.map((p) => p.rings);
}

/** Deep equality of coordinate arrays (small geometries, so JSON is fine). */
function sameCoordinates(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Split any supported geometry. Unsupported types come back unchanged. */
export function splitGeometryAtAntimeridian(geometry: GeoJSON.Geometry): GeoJSON.Geometry {
  switch (geometry.type) {
    case 'Polygon': {
      const parts = splitPolygon(geometry.coordinates.map(asPositions));
      if (parts.length === 1 && sameCoordinates(parts[0], geometry.coordinates)) return geometry;
      return { type: 'MultiPolygon', coordinates: parts };
    }
    case 'MultiPolygon': {
      const parts = geometry.coordinates.flatMap((polygon) => splitPolygon(polygon.map(asPositions)));
      if (sameCoordinates(parts, geometry.coordinates)) return geometry;
      return { type: 'MultiPolygon', coordinates: parts };
    }
    case 'LineString': {
      const parts = splitLine(asPositions(geometry.coordinates));
      if (sameCoordinates(parts, [geometry.coordinates])) return geometry;
      return { type: 'MultiLineString', coordinates: parts };
    }
    case 'MultiLineString': {
      const parts = geometry.coordinates.flatMap((line) => splitLine(asPositions(line)));
      if (sameCoordinates(parts, geometry.coordinates)) return geometry;
      return { type: 'MultiLineString', coordinates: parts };
    }
    default:
      return geometry;
  }
}

/** Split every geometry of a feature collection. */
export function splitFeatureCollectionAtAntimeridian(
  collection: GeoJSON.FeatureCollection,
): GeoJSON.FeatureCollection {
  return {
    ...collection,
    features: collection.features.map((f) => ({
      ...f,
      geometry: f.geometry ? splitGeometryAtAntimeridian(f.geometry) : f.geometry,
    })),
  };
}
