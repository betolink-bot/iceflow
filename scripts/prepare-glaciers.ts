/**
 * Prepare the committed glacier outline GeoJSON from GLIMS (via Google Earth
 * Engine's public `GLIMS/current` table).
 *
 * Output: one file per region under public/glaciers/ (declared in
 * GLACIER_REGIONS, read lazily by src/map/glaciers.ts at runtime). The app
 * never talks to GEE.
 *
 * What it does per region:
 *   1. page through `assets.listFeatures` for the region bbox, filtered to
 *      the RGI GTN-G region and a minimum area;
 *   2. flatten GeometryCollections, drop non-polygonal pieces;
 *   3. simplify every ring with Douglas-Peucker at a metric tolerance
 *      (degrees are scaled to km at the ring's latitude first);
 *   4. round coordinates and drop rings below a minimum area;
 *   5. pick at most LABEL_LIMIT label features, largest first (name when the
 *      inventory has one, else the inventory id), each placed at its bbox
 *      center;
 *   6. write minified GeoJSON and fail if it exceeds the size budget.
 *
 * Auth: a Google service account with read access to the public GLIMS asset.
 * The key path comes from GEE_KEY_FILE (default:
 * /srv/hermes/.config/gee/service-account.json). The key is read, never
 * printed, and never written to the output.
 *
 * Usage: npx tsx scripts/prepare-glaciers.ts [--region <id> ...] [--all]
 *
 *   --all            prepare every region in GLACIER_REGIONS
 *   --region <id>    prepare one region (repeatable); default: greenland
 */

import { createSign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GLACIER_LABEL_LIMIT,
  GLACIER_REGIONS,
  GLACIER_FILE_BUDGET_BYTES,
} from '../src/map/glaciers';
import type { GlacierFeature, GlacierRegion } from '../src/map/glaciers';

/** Public GLIMS asset (Earth Engine). */
const GLIMS_ASSET = 'projects/earthengine-public/assets/GLIMS/current';
/**
 * GTN-G first-order region code of an RGI region id: GLIMS stores glaciers
 * under `gtng_o1reg`, and the RGI id carries the same first-order number
 * (RGI05A -> 5 = Greenland, RGI17A -> 17). Checked against the real mosaic
 * extents: every region's bbox contains features of its own code.
 */
function gtngRegion(rgiId: string): number {
  const code = Number(rgiId.slice(3, 5));
  if (!Number.isInteger(code) || code < 1 || code > 19) {
    throw new Error(`no GTN-G region code for ${rgiId}`);
  }
  return code;
}
/** Minimum glacier area kept, km^2. Smaller glaciers are below one screen pixel. */
const MIN_AREA_KM2 = 5;
/** Douglas-Peucker tolerance in km (the task's 1-2 km simplification). */
const SIMPLIFY_KM = 1.5;
/** Rings smaller than this (km^2) vanish at the tolerance: drop them. */
const MIN_RING_KM2 = 0.5;
/** Coordinate decimal places (~10 m at 4: plenty after a 1.5 km tolerance). */
const COORD_DECIMALS = 4;
/** Features per GEE page. */
const PAGE_SIZE = 1000;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Raw GLIMS feature as returned by assets.listFeatures. */
interface RawFeature {
  type: 'Feature';
  properties: Record<string, unknown>;
  geometry: RawGeometry | null;
}

type RawGeometry =
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] }
  | { type: 'LineString'; coordinates: number[][] }
  | { type: 'MultiLineString'; coordinates: number[][][] }
  | { type: 'Point'; coordinates: number[] }
  | { type: 'MultiPoint'; coordinates: number[][] }
  | { type: 'GeometryCollection'; geometries: RawGeometry[] }
  | { type: 'LinearRing'; coordinates: number[][] };

// --- GEE REST auth --------------------------------------------------------

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** Mint an OAuth2 access token from a service-account key (RS256 JWT grant). */
async function geeAccessToken(keyFile: string): Promise<string> {
  const key = JSON.parse(readFileSync(keyFile, 'utf8')) as {
    client_email: string;
    private_key: string;
    token_uri: string;
  };
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const claims = base64url(
    JSON.stringify({
      iss: key.client_email,
      scope: 'https://www.googleapis.com/auth/cloud-platform.read-only',
      aud: key.token_uri,
      iat: now,
      exp: now + 3600,
    }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  const jwt = `${header}.${claims}.${signer.sign(key.private_key, 'base64url')}`;
  const res = await fetch(key.token_uri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error(`GEE token request failed: HTTP ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { access_token?: string };
  if (!body.access_token) throw new Error('GEE token response had no access_token');
  return body.access_token;
}

/** Page through every GLIMS feature inside the region bbox. */
async function fetchGlims(region: GlacierRegion, token: string): Promise<RawFeature[]> {
  const gtng = gtngRegion(region.rgiId);
  const { minLon, minLat, maxLon, maxLat } = region.bbox;
  const geometry = JSON.stringify({
    type: 'Polygon',
    coordinates: [[[minLon, minLat], [minLon, maxLat], [maxLon, maxLat], [maxLon, minLat], [minLon, minLat]]],
  });
  const assetPath = GLIMS_ASSET.split('/').map(encodeURIComponent).join('/');
  const features: RawFeature[] = [];
  let pageToken = '';
  for (let page = 1; ; page++) {
    const url = new URL(`https://earthengine.googleapis.com/v1/${assetPath}:listFeatures`);
    url.searchParams.set('region', geometry);
    url.searchParams.set('pageSize', String(PAGE_SIZE));
    url.searchParams.set('filter', `gtng_o1reg = ${gtng} AND area >= ${MIN_AREA_KM2}`);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) {
      throw new Error(`GLIMS listFeatures failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
    const body = (await res.json()) as { features?: RawFeature[]; nextPageToken?: string };
    features.push(...(body.features ?? []));
    console.log(`  page ${page}: ${body.features?.length ?? 0} features (total ${features.length})`);
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return features;
}

// --- geometry -------------------------------------------------------------

/** Every polygon ring (exterior and holes) of a raw geometry. */
function polygonRings(geometry: RawGeometry | null): number[][][] {
  if (!geometry) return [];
  switch (geometry.type) {
    case 'Polygon':
      return geometry.coordinates;
    case 'MultiPolygon':
      return geometry.coordinates.flat();
    case 'GeometryCollection':
      return geometry.geometries.flatMap((g) => polygonRings(g));
    default:
      // Lines and points carry no outline; GLIMS has a few.
      return [];
  }
}

/** Planar ring area in km^2 (rings are lon/lat, scaled at their latitude). */
function ringAreaKm2(ring: number[][]): number {
  if (ring.length < 3) return 0;
  const lat = ring.reduce((s, p) => s + (p[1] ?? 0), 0) / ring.length;
  const kx = 111.32 * Math.cos((lat * Math.PI) / 180);
  const ky = 110.57;
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i] as [number, number];
    const [x2, y2] = ring[(i + 1) % ring.length] as [number, number];
    area += (x1 * kx) * (y2 * ky) - (x2 * kx) * (y1 * ky);
  }
  return Math.abs(area) / 2;
}

/** Perpendicular distance from p to segment ab (same units as the inputs). */
function perpendicularDistance(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Douglas-Peucker: indices of the points to keep. */
function douglasPeucker(points: [number, number][], tolerance: number): number[] {
  if (points.length < 3) return points.map((_, i) => i);
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    if (last <= first + 1) continue;
    let best = -1;
    let bestIndex = -1;
    const a = points[first]!;
    const b = points[last]!;
    for (let i = first + 1; i < last; i++) {
      const d = perpendicularDistance(points[i]!, a, b);
      if (d > best) {
        best = d;
        bestIndex = i;
      }
    }
    if (best > tolerance) {
      keep[bestIndex] = 1;
      stack.push([first, bestIndex], [bestIndex, last]);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(i);
  return out;
}

/** Scale a lon/lat ring to km at its mean latitude, simplify, map back. */
function simplifyRing(ring: number[][], toleranceKm: number): number[][] | null {
  if (ring.length < 4) return null;
  // Drop a repeated closing point: it is re-added when the ring is kept.
  const open = ring.slice(0, -1).filter((p, i, arr) => {
    const next = arr[(i + 1) % arr.length];
    return !next || p[0] !== next[0] || p[1] !== next[1];
  });
  if (open.length < 4) return null;
  const lat = open.reduce((s, p) => s + (p[1] ?? 0), 0) / open.length;
  const kx = 111.32 * Math.cos((lat * Math.PI) / 180);
  const ky = 110.57;
  const scaled = open.map((p) => [p[0]! * kx, p[1]! * ky] as [number, number]);
  const kept = douglasPeucker(scaled, toleranceKm).map((i) => open[i]!);
  if (kept.length < 4) return null;
  const rounded = kept.map((p) => [
    Number(p[0]!.toFixed(COORD_DECIMALS)),
    Number(p[1]!.toFixed(COORD_DECIMALS)),
  ]);
  // Closing point, and reject rings that collapsed under rounding.
  const first = rounded[0]!;
  rounded.push([first[0]!, first[1]!]);
  const unique = new Set(rounded.slice(0, -1).map((p) => `${p[0]},${p[1]}`));
  if (unique.size < 3) return null;
  return rounded;
}

/** Bbox centre of a polygon collection (label anchor). */
function bboxCenter(polygons: number[][][][]): [number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const rings of polygons) {
    for (const ring of rings) {
      for (const [x, y] of ring) {
        if (x! < minX) minX = x!;
        if (x! > maxX) maxX = x!;
        if (y! < minY) minY = y!;
        if (y! > maxY) maxY = y!;
      }
    }
  }
  return [(minX + maxX) / 2, (minY + maxY) / 2];
}

/** Convert one raw GLIMS feature to a prepared glacier feature (or null). */
function prepareFeature(raw: RawFeature): (GlacierFeature & { center: [number, number] }) | null {
  const polygons: number[][][][] = [];
  for (const ring of polygonRings(raw.geometry)) {
    if (ringAreaKm2(ring) < MIN_RING_KM2) continue;
    const simplified = simplifyRing(ring, SIMPLIFY_KM);
    if (simplified) polygons.push([simplified]);
  }
  if (polygons.length === 0) return null;
  const p = raw.properties;
  const id = typeof p.glac_id === 'string' ? p.glac_id : '';
  if (!id) return null;
  const area = typeof p.area === 'number' ? p.area : 0;
  const name = typeof p.glac_name === 'string' && p.glac_name !== 'None' ? p.glac_name.trim() : '';
  const properties: GlacierFeature['properties'] = { id, area: Math.round(area * 100) / 100 };
  if (name) properties.name = name;
  return {
    type: 'Feature',
    properties,
    geometry:
      polygons.length === 1
        ? { type: 'Polygon', coordinates: polygons[0]! }
        : { type: 'MultiPolygon', coordinates: polygons },
    center: bboxCenter(polygons),
  };
}

// --- main -----------------------------------------------------------------

/**
 * A label-worthy glacier name, or null. GLIMS stores "None" for missing names
 * and has a few placeholder entries: the ice-sheet remainder ("reste"), and
 * names with escaped Latin-1 bytes or "?" replacing non-ASCII letters. Labels
 * are ASCII-only (the bundled glyph range is 0-255 of one font) and the map
 * should not show junk, so those are dropped: the feature keeps its id.
 */
function usableName(name: string | undefined): string | null {
  if (!name) return null;
  const trimmed = name.trim();
  if (!trimmed || /^reste$/i.test(trimmed) || /^unnamed$/i.test(trimmed)) return null;
  if (/[^\x20-\x7e]/.test(trimmed) || trimmed.includes('?') || trimmed.includes('\\')) return null;
  return trimmed;
}

async function prepareRegion(regionId: string, token: string): Promise<{ bytes: number; outlines: number }> {
  const region = GLACIER_REGIONS.find((r) => r.id === regionId);
  if (!region) throw new Error(`unknown glacier region ${regionId}`);
  console.log(`Preparing ${region.name} (${region.rgiId}) from GLIMS`);

  const raw = await fetchGlims(region, token);
  console.log(`Fetched ${raw.length} raw features (area >= ${MIN_AREA_KM2} km^2)`);

  const prepared = raw
    .map((f) => prepareFeature(f))
    .filter((f): f is GlacierFeature & { center: [number, number] } => f !== null);

  // Labels: at most GLACIER_LABEL_LIMIT, preferring glaciers with a usable
  // inventory name (largest first), then filling any remaining slots with the
  // largest unnamed ones by id (the task allows id labels). Placeholder names
  // and the ice-sheet remainder entry are treated as unnamed.
  const byArea = [...prepared].sort((a, b) => b.properties.area - a.properties.area);
  const named = byArea.filter((f) => usableName(f.properties.name) !== null);
  const unnamed = byArea.filter((f) => usableName(f.properties.name) === null);
  const labelled = [...named, ...unnamed].slice(0, GLACIER_LABEL_LIMIT);
  for (const f of labelled) {
    f.properties.label = usableName(f.properties.name) ?? f.properties.id;
  }

  const features: GlacierFeature[] = prepared.map(({ center: _center, ...f }) => f);
  const collection = { type: 'FeatureCollection' as const, features };
  const text = JSON.stringify(collection);
  const bytes = Buffer.byteLength(text);
  const outPath = join(ROOT, 'public', 'glaciers', region.file);
  if (bytes > GLACIER_FILE_BUDGET_BYTES) {
    throw new Error(
      `${outPath}: ${bytes} bytes exceeds the ${GLACIER_FILE_BUDGET_BYTES}-byte budget; ` +
        `raise SIMPLIFY_KM (now ${SIMPLIFY_KM}) or MIN_RING_KM2 (now ${MIN_RING_KM2})`,
    );
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, text);
  console.log(
    `Wrote ${outPath}: ${features.length} outlines, ${labelled.length} labels, ` +
      `${(bytes / 1e6).toFixed(2)} MB (${bytes} bytes, budget ${(GLACIER_FILE_BUDGET_BYTES / 1e6).toFixed(0)} MB)`,
  );
  return { bytes, outlines: features.length };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const regionIds: string[] = [];
  let all = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--all') all = true;
    else if (args[i] === '--region') {
      const id = args[++i];
      if (!id) throw new Error('--region needs a value');
      regionIds.push(id);
    } else throw new Error(`unknown argument ${args[i]}`);
  }
  if (all && regionIds.length) throw new Error('use --all or --region, not both');
  const toPrepare = all ? GLACIER_REGIONS.map((r) => r.id) : regionIds.length ? regionIds : ['greenland'];

  const keyFile = process.env.GEE_KEY_FILE ?? '/srv/hermes/.config/gee/service-account.json';
  // One token for every region: a run of --all is 16 regions.
  const token = await geeAccessToken(keyFile);
  const results: { id: string; bytes: number; outlines: number }[] = [];
  for (const id of toPrepare) {
    const { bytes, outlines } = await prepareRegion(id, token);
    results.push({ id, bytes, outlines });
  }

  console.log('\nRegion sizes:');
  let total = 0;
  for (const r of results) {
    total += r.bytes;
    const region = GLACIER_REGIONS.find((g) => g.id === r.id)!;
    console.log(
      `  ${region.rgiId} ${region.name}: ${(r.bytes / 1e6).toFixed(2)} MB (${r.bytes} bytes, ${r.outlines} outlines)`,
    );
  }
  console.log(`  total: ${(total / 1e6).toFixed(2)} MB (${total} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
