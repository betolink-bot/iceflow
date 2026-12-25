/**
 * Map integration: MapLibre setup, viewport -> RP bounds, and the local
 * Jacobian J = d(screen px) / d(RP m) used to convert glacier velocities
 * (m/yr) into particle motion.
 *
 * RP is the current region's projected CRS metres (EPSG:3413, a UTM zone, ...),
 * passed in as a `Crs`; the helpers default to 3413 for compatibility.
 *
 * The geometric core is pure (no MapLibre) and unit-testable:
 *  - `screenJacobian` fits the 2x2 affine map from a set of RP->screen pairs
 *    by least squares (MapLibre's transform is Mercator, so over a small
 *    viewport the composition Mercator(CRS(x)) is almost affine; the fit
 *    absorbs the curvature far better than a forward-difference at center).
 *  - `clipAffine` converts that px/screen Jacobian into the affine used by
 *    the shaders (clip.xy = A * rp + b).
 *
 * MapLibre itself is only touched in `createMap`, and tile failures are
 * tolerated: the map renders a plain background color and the particle layer
 * keeps working on top.
 */

import type { BBox, XY } from '../data/projection';
import {
  lonLatToMercator,
  mercatorToLonLat,
} from '../data/projection';
import type { Crs } from '../data/crs';
import { createCrs } from '../data/crs';
import type { LonLatBBox } from '../data/itslive/regions';
import { lonRange, normalizeLonLatBBox } from '../data/itslive/regions';
import { GLACIER_LABEL_FONT, glacierRegionsForSelection, loadGlacierCollection } from './glaciers';
import type { GlacierCollection, GlacierRegion } from './glaciers';
import { GIBS_LAYER_ID, GIBS_RASTER_LAYER, GIBS_RASTER_PAINT, GIBS_SOURCE_ID, gibsRasterSource } from './gibs';
import { meridianFeatures } from './graticule';
import { splitFeatureCollectionAtAntimeridian } from './antimeridian';
import { applyLayerVisibility } from './layers';
import type { LayerMapLike, LayerVisibility } from './layers';

/** A screen-space point in CSS pixels, origin top-left, y down. */
export interface ScreenPoint {
  x: number;
  y: number;
}

/** 2x2 matrix in row-major order [[m00, m01], [m10, m11]]. */
export type Mat2 = [[number, number], [number, number]];

export interface Affine2 {
  /** Linear part: screen = A * rp + b. */
  a: Mat2;
  b: [number, number];
}

/**
 * Least-squares affine fit screen ≈ A * rp + b from paired samples.
 * Returns the Jacobian A (px per metre) and offset b.
 */
export function fitAffine(samples: { rp: XY; screen: ScreenPoint }[]): Affine2 {
  if (samples.length < 3) throw new Error('fitAffine needs at least 3 samples');
  // Normalize RP coordinates around their centroid for conditioning.
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  for (const s of samples) {
    cx += s.rp.x;
    cy += s.rp.y;
    sx += s.screen.x;
    sy += s.screen.y;
  }
  const n = samples.length;
  cx /= n;
  cy /= n;
  sx /= n;
  sy /= n;

  // Solve for each screen axis independently: d = A * (rp - c).
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  let bxs = 0;
  let bys = 0;
  let bxd = 0;
  let byd = 0;
  for (const s of samples) {
    const dx = s.rp.x - cx;
    const dy = s.rp.y - cy;
    const ex = s.screen.x - sx;
    const ey = s.screen.y - sy;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
    bxs += dx * ex;
    bys += dy * ex;
    bxd += dx * ey;
    byd += dy * ey;
  }
  const det = sxx * syy - sxy * sxy;
  if (Math.abs(det) < 1e-12) throw new Error('degenerate RP sample geometry');
  // A = [ sxx sxy; sxy syy ]^-1 * [ b_s ]
  // x row: (a00, a01) from bxs/bys; y row: (a10, a11) from bxd/byd.
  const a00 = (syy * bxs - sxy * bys) / det;
  const a01 = (-sxy * bxs + sxx * bys) / det;
  const a10 = (syy * bxd - sxy * byd) / det;
  const a11 = (-sxy * bxd + sxx * byd) / det;
  const a: Mat2 = [
    [a00, a01],
    [a10, a11],
  ];
  return {
    a,
    b: [sx - (a00 * cx + a01 * cy), sy - (a10 * cx + a11 * cy)],
  };
}

/**
 * Convert a screen-pixel affine (origin top-left, y down) to the clip-space
 * affine the shaders use (NDC, y up). Width/height are in CSS pixels.
 */
export function clipAffine(screen: Affine2, width: number, height: number): Affine2 {
  // px -> clip: x' = 2x/w - 1 ; y' = 1 - 2y/h
  // screen = A rp + b  =>  clip = S A rp + (S b + t),  S = diag(2/w, -2/h)
  const [ax, ay] = screen.b;
  const a: Mat2 = [
    [(2 / width) * screen.a[0][0], (2 / width) * screen.a[0][1]],
    [(-2 / height) * screen.a[1][0], (-2 / height) * screen.a[1][1]],
  ];
  return { a, b: [(2 / width) * ax - 1, 1 - (2 / height) * ay] };
}

/** Flatten a Mat2 into the column-major Float32Array WebGL expects. */
export function mat2ToGL(m: Mat2): Float32Array {
  return new Float32Array([m[0][0], m[1][0], m[0][1], m[1][1]]);
}

/** Scale of the Jacobian: geometric mean px per metre. */
export function jacobianScale(a: Mat2): number {
  return Math.sqrt(Math.abs(a[0][0] * a[1][1] - a[0][1] * a[1][0]));
}

/**
 * Lon/lat bbox covering the current viewport (for region selection, which
 * works in lon/lat because every region has its own CRS). Samples the four
 * corners plus the edge midpoints and centre, so a viewport that crosses the
 * antimeridian or a projection edge is still covered, and takes the smallest
 * longitude arc spanning them (minLon > maxLon means it crosses 180).
 */
export function viewportLonLatBounds(
  unproject: (p: ScreenPoint) => { lon: number; lat: number },
  width: number,
  height: number,
): LonLatBBox | null {
  const pts: { lon: number; lat: number }[] = [];
  const xs = [0, width / 2, width];
  const ys = [0, height / 2, height];
  for (const y of ys) {
    for (const x of xs) {
      const ll = unproject({ x, y });
      if (Number.isFinite(ll.lon) && Number.isFinite(ll.lat)) pts.push(ll);
    }
  }
  if (pts.length === 0) return null;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const p of pts) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
  }
  const { minLon, maxLon } = lonRange(pts.map((p) => p.lon));
  return normalizeLonLatBBox({ minLon, minLat, maxLon, maxLat });
}

/**
 * RP bbox covering the current viewport. Unprojects the four screen corners,
 * converts to the region CRS, and pads by a margin (default 10%) so particles
 * near the edge have data.
 */
export function viewportRPBounds(
  unproject: (p: ScreenPoint) => { lon: number; lat: number },
  width: number,
  height: number,
  pad = 0.1,
  crs: Crs = createCrs(3413),
): BBox | null {
  const corners: ScreenPoint[] = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: 0, y: height },
    { x: width, y: height },
    { x: width / 2, y: height / 2 },
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of corners) {
    const { lon, lat } = unproject(c);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    // Beyond the poles the projection wraps around; clamp.
    const clampedLat = Math.max(-89.9, Math.min(89.9, lat));
    const p = crs.forward(lon, clampedLat);
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return null;
  }
  // A partial unprojection (corners past the globe horizon come back
  // non-finite and are skipped) can leave an inverted or degenerate box.
  // Returning it would poison every downstream conversion; fall back to a
  // small box around the view centre instead.
  if (maxX <= minX || maxY <= minY) {
    const c = unproject({ x: width / 2, y: height / 2 });
    if (!Number.isFinite(c.lon) || !Number.isFinite(c.lat)) return null;
    const p = crs.forward(c.lon, c.lat);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    const half = 50_000; // 50 km around the centre
    return { minX: p.x - half, minY: p.y - half, maxX: p.x + half, maxY: p.y + half };
  }
  const dx = (maxX - minX) * pad;
  const dy = (maxY - minY) * pad;
  return { minX: minX - dx, minY: minY - dy, maxX: maxX + dx, maxY: maxY + dy };
}

/**
 * Build the screen-space Jacobian from MapLibre-like callbacks.
 *
 * @param unproject screen point -> lon/lat
 * @param project   lon/lat -> screen point
 * @param crs       region CRS the Jacobian is expressed in (default 3413)
 */
export function buildJacobian(
  unproject: (p: ScreenPoint) => { lon: number; lat: number },
  project: (p: { lon: number; lat: number }) => ScreenPoint,
  width: number,
  height: number,
  samples = 5,
  crs: Crs = createCrs(3413),
): Affine2 | null {
  const pts: { rp: XY; screen: ScreenPoint }[] = [];
  for (let j = 0; j < samples; j++) {
    for (let i = 0; i < samples; i++) {
      const sp = { x: ((i + 0.5) / samples) * width, y: ((j + 0.5) / samples) * height };
      const { lon, lat } = unproject(sp);
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || lat > 89.5 || lat < -89.5) continue;
      const rp = crs.forward(lon, lat);
      const back = project({ lon, lat });
      pts.push({ rp, screen: back });
    }
  }
  if (pts.length < 3) return null;
  try {
    return fitAffine(pts);
  } catch {
    return null;
  }
}

/** Convert a lon/lat point to a Web-Mercator pixel at a given zoom. */
export function lonLatToMercatorPx(lon: number, lat: number, zoom: number): XY {
  const m = lonLatToMercator(lon, lat);
  const world = 512 * Math.pow(2, zoom);
  const x = ((m.x + Math.PI * 6378137) / (2 * Math.PI * 6378137)) * world;
  const y = ((Math.PI * 6378137 - m.y) / (2 * Math.PI * 6378137)) * world;
  return { x, y };
}

/** Inverse of lonLatToMercatorPx. */
export function mercatorPxToLonLat(x: number, y: number, zoom: number): { lon: number; lat: number } {
  const world = 512 * Math.pow(2, zoom);
  const mx = (x / world) * (2 * Math.PI * 6378137) - Math.PI * 6378137;
  const my = Math.PI * 6378137 - (y / world) * (2 * Math.PI * 6378137);
  return mercatorToLonLat(mx, my);
}

/**
 * Reference Mercator-pixel callbacks (zoom map, no rotation) used when
 * MapLibre is unavailable or as the pure implementation the map wrapper
 * delegates to.
 */
export function mercatorScreenCallbacks(center: { lon: number; lat: number }, zoom: number, width: number, height: number) {
  const c = lonLatToMercatorPx(center.lon, center.lat, zoom);
  const unproject = (p: ScreenPoint) => mercatorPxToLonLat(p.x - width / 2 + c.x, p.y - height / 2 + c.y, zoom);
  const project = (p: { lon: number; lat: number }) => {
    const m = lonLatToMercatorPx(p.lon, p.lat, zoom);
    return { x: m.x - c.x + width / 2, y: m.y - c.y + height / 2 };
  };
  return { unproject, project };
}

/**
 * Create the MapLibre map. If the module or the style fails to load, resolves
 * with `null` and the app draws a plain background instead.
 *
 * The basemap style is a minimal inline style with a solid background, so
 * there are no external tile dependencies by default; a real basemap can be
 * passed in later. This keeps the sandbox (no tile access) and offline use
 * working identically.
 *
 * @param visibility initial visibility of each context layer group (Layers
 *   checkboxes); toggled later via `applyLayerVisibility` on the returned map.
 */
export async function createMap(
  container: HTMLElement,
  center: { lon: number; lat: number },
  zoom: number,
  visibility: LayerVisibility = {},
): Promise<{
  map: import('maplibre-gl').Map;
  mod: typeof import('maplibre-gl');
} | null> {
  try {
    const mod = await import('maplibre-gl');
    const map = new mod.Map({
      container,
      center: [center.lon, center.lat],
      zoom,
      style: {
        version: 8,
        // Bundled SDF glyphs for the glacier name labels (public/glyphs, no
        // external font server). Only used by symbol layers.
        glyphs: `${import.meta.env.BASE_URL}glyphs/{fontstack}/{range}.pbf`,
        sources: {},
        layers: [
          {
            id: 'background',
            type: 'background',
            paint: { 'background-color': '#2E3440' },
          },
        ],
      },
      attributionControl: false,
      interactive: true,
    });
    // 3D globe like Earth Nullschool / Windy. MapLibre v5 exposes this as
    // setProjection (not a constructor option), and it mutates the style, so
    // it must run only once the style is loaded (calling it earlier throws
    // "Style is not done loading" and would abort map creation).
    const applyGlobe = () => {
      try {
        map.setProjection({ type: 'globe' });
      } catch (err) {
        console.warn('IceFlow: globe projection unavailable, staying 2D', err);
      }
      // Raster base layer: add it first so it sits above the background and
      // below every vector context layer (land, graticule, glaciers).
      addGIBLayer(map, visibility);
      // Geographic context: a bundled 110m land outline (no external tiles,
      // so it works offline and in sandboxes) plus a meridian graticule and
      // glacier outlines, each behind a Layers checkbox.
      void addGlobeContext(map, visibility);
    };
    if (map.isStyleLoaded()) applyGlobe();
    else map.once('style.load', applyGlobe);
    return await new Promise((resolve) => {
      let settled = false;
      const done = (result: { map: import('maplibre-gl').Map; mod: typeof import('maplibre-gl') } | null) => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };
      map.once('load', () => done({ map, mod }));
      // Any non-fatal map error means the style is up (the map draws its
      // background and responds to interaction), so keep it: dropping it
      // here would disable viewport-driven field rebuilds.
      map.once('error', () => done({ map, mod }));
      // Fallback if neither fires quickly (globe projection can defer the
      // 'load' event): keep the map anyway. Its events (move/zoom) still fire
      // later, which is what viewport-driven field rebuilds depend on; if the
      // style never loads the map just shows a plain background.
      setTimeout(() => done({ map, mod }), 8000);
    });
  } catch {
    return null;
  }
}

/**
 * Add the NASA GIBS Blue Marble raster base layer (see gibs.ts) as the lowest
 * layer above the background. Non-fatal: if the style rejects it (or tiles
 * later fail), the map keeps its background color and everything else draws.
 * Its initial visibility comes from the persisted Layers state.
 */
function addGIBLayer(map: import('maplibre-gl').Map, visibility: LayerVisibility): void {
  try {
    map.addSource(GIBS_SOURCE_ID, gibsRasterSource());
    map.addLayer({
      id: GIBS_RASTER_LAYER,
      type: 'raster',
      source: GIBS_SOURCE_ID,
      paint: { ...GIBS_RASTER_PAINT },
    });
    applyLayerVisibility(map as LayerMapLike, GIBS_LAYER_ID, visibility[GIBS_LAYER_ID] ?? false);
  } catch (err) {
    // A missing style/source must never take the app down: the particle
    // layer works over the plain background.
    console.warn('IceFlow: GIBS base layer unavailable', err);
  }
}

/**
 * Add geographic context to the globe: a 110m land outline bundled with the
 * app (public/countries-110m.json), a meridian graticule, and lazy glacier
 * outline hooks, all from bundled or per-region files (no external tile
 * server except the optional GIBS base).
 *
 * Every context element belongs to a switchable layer group (`land`,
 * `graticule`, `glaciers`, see LAYER_DEFINITIONS): layer ids are
 * `<group>` / `<group>-<part>` so the Layers checkboxes can toggle a whole
 * group with `applyLayerVisibility`.
 *
 * The graticule is meridians only: parallels read as rings on a globe and are
 * the artifact this avoids.
 *
 * Failures are logged and ignored: the particle layer works without any
 * basemap.
 */
async function addGlobeContext(
  map: import('maplibre-gl').Map,
  visibility: LayerVisibility,
): Promise<void> {
  try {
    // Glacier layers are created on demand (see updateGlacierLayers): a view
    // only downloads the outlines of the regions whose field it shows.
    initGlacierLayers(map, visibility);
    const res = await fetch(`${import.meta.env.BASE_URL}countries-110m.json`);
    if (!res.ok) return;
    const { feature } = await import('topojson-client');
    // Minimal structural types: the bundled TopoJSON has a `countries`
    // geometry collection under `objects`.
    type Topo = { objects: Record<string, Parameters<typeof feature>[1]> };
    const topo = (await res.json()) as Topo;
    const countries = topo.objects.countries;
    if (!countries) return;
    const geo = feature(topo as Parameters<typeof feature>[0], countries);
    // Split rings/lines at the antimeridian: the source data has a handful of
    // segments written as a 179 -> -179 jump, which MapLibre draws as a line
    // straight across the map at low zoom instead of the short way round.
    const splitGeo = splitFeatureCollectionAtAntimeridian(geo as unknown as GeoJSON.FeatureCollection);
    map.addSource('land', {
      type: 'geojson',
      data: splitGeo,
    });
    map.addLayer({
      id: 'land-fill',
      type: 'fill',
      source: 'land',
      // Low opacity: this fill only tints the land. It must not hide the GIBS
      // Blue Marble imagery underneath when that base layer is enabled.
      paint: { 'fill-color': '#353B49', 'fill-opacity': 0.25 },
    });
    map.addLayer({
      id: 'land-outline',
      type: 'line',
      source: 'land',
      paint: { 'line-color': '#4C566A', 'line-width': 0.6, 'line-opacity': 0.9 },
    });

    // Meridians every 30 degrees (radial lines; no parallels: they read as
    // rings around the pole on a globe).
    map.addSource('graticule', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: meridianFeatures() } as GeoJSON.FeatureCollection,
    });
    map.addLayer({
      id: 'graticule',
      type: 'line',
      source: 'graticule',
      paint: { 'line-color': '#4C566A', 'line-width': 0.5, 'line-opacity': 0.35 },
    });

  } catch (err) {
    // No basemap context available: keep the globe background only, but say
    // why in the console so a silent failure is diagnosable.
    console.warn('IceFlow: globe context unavailable', err);
  } finally {
    for (const [id, visible] of Object.entries(visibility)) {
      applyLayerVisibility(map as LayerMapLike, id, visible);
    }
  }
}

/**
 * Lazy glacier layers: one entry per map.
 *
 * A region's outline file is downloaded only when that region is both
 * selected (its velocity field is loaded) and the `glaciers` layer is on;
 * each file is loaded at most once and its layers are then shown/hidden
 * per region as the selection changes.
 */
interface GlacierLayerState {
  /** Glacier region id -> add promise (resolves when the layers exist). */
  loaded: Map<string, Promise<void>>;
  /** Glacier region ids of the current field selection. */
  selected: Set<string>;
  /** Shared Layers visibility object (mutated by the checkboxes). */
  visibility: LayerVisibility;
}

const glacierLayerStates = new WeakMap<import('maplibre-gl').Map, GlacierLayerState>();

/** Latest selection requested before the style was ready (replayed on init). */
const pendingGlacierSelections = new WeakMap<import('maplibre-gl').Map, string[]>();

/**
 * Create the lazy glacier state for a map. Called by addGlobeContext once the
 * style is ready (the layers themselves are added by updateGlacierLayers).
 */
function initGlacierLayers(map: import('maplibre-gl').Map, visibility: LayerVisibility): void {
  glacierLayerStates.set(map, { loaded: new Map(), selected: new Set(), visibility });
  // A field may have loaded before the style did: apply that selection now.
  const pending = pendingGlacierSelections.get(map);
  if (pending) {
    pendingGlacierSelections.delete(map);
    void updateGlacierLayers(map, pending);
  }
}

/**
 * Bring the glacier layers in line with the current selection and Layers
 * checkbox: download the files of newly needed regions (selected RGI regions
 * that have a prepared file, only while the layer is visible) and hide every
 * region that is not currently selected. Safe to call often; files are
 * loaded once.
 */
export async function updateGlacierLayers(
  map: import('maplibre-gl').Map,
  selectedRgiIds: readonly string[],
): Promise<void> {
  const state = glacierLayerStates.get(map);
  if (!state) {
    // Style not ready yet: remember the selection for initGlacierLayers.
    pendingGlacierSelections.set(map, [...selectedRgiIds]);
    return;
  }
  const wanted = glacierRegionsForSelection(selectedRgiIds);
  state.selected = new Set(wanted.map((r) => r.id));
  if (state.visibility.glaciers) {
    await Promise.all(
      wanted.map(async (region) => {
        let pending = state.loaded.get(region.id);
        if (!pending) {
          pending = addGlacierRegionLayers(map, region);
          state.loaded.set(region.id, pending);
        }
        try {
          await pending;
        } catch (err) {
          // A failed file must not retry forever: drop it so a later
          // selection change can try again.
          state.loaded.delete(region.id);
          console.warn(`IceFlow: glacier layer ${region.id} unavailable`, err);
        }
      }),
    );
  }
  applyGlacierVisibility(map, state);
}

/** Show/hide each loaded glacier region: visible only when selected and the group is on. */
function applyGlacierVisibility(map: import('maplibre-gl').Map, state: GlacierLayerState): void {
  const groupVisible = state.visibility.glaciers ?? false;
  for (const regionId of state.loaded.keys()) {
    const visible = groupVisible && state.selected.has(regionId);
    for (const suffix of ['outline', 'labels']) {
      const id = `glaciers-${regionId}-${suffix}`;
      if (map.getLayer(id)) {
        map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      }
    }
  }
}

/**
 * Glacier outline + name layers for one prepared region. Outlines are thin
 * lines; names are at most GLACIER_LABEL_LIMIT labels chosen by the prepare
 * script, drawn as a symbol layer. The glyphs are bundled under public/glyphs
 * (generated once from a system font; see README), so no glyph server is
 * needed. Both layers share the region's source and the `glaciers` layer
 * group, so one checkbox toggles them.
 */
async function addGlacierRegionLayers(
  map: import('maplibre-gl').Map,
  region: GlacierRegion,
): Promise<void> {
  const collection: GlacierCollection = await loadGlacierCollection(region, import.meta.env.BASE_URL);
  const sourceId = `glaciers-${region.id}`;
  map.addSource(sourceId, {
    type: 'geojson',
    data: collection as unknown as GeoJSON.FeatureCollection,
  });
  map.addLayer({
    id: `glaciers-${region.id}-outline`,
    type: 'line',
    source: sourceId,
    paint: {
      // Dim and hairline: at overview zooms thousands of outlines would
      // otherwise merge into white noise over the particle field.
      'line-color': '#88C0D0',
      'line-width': 0.4,
      'line-opacity': 0.35,
    },
  });
  // Only features with a label property get text; the rest render nothing
  // (the text field is empty for them, so they never take a label slot).
  // Labels fade in as you zoom so they declutter the wide views.
  map.addLayer({
    id: `glaciers-${region.id}-labels`,
    type: 'symbol',
    source: sourceId,
    layout: {
      'text-field': ['get', 'label'],
      'text-font': [GLACIER_LABEL_FONT],
      'text-size': ['interpolate', ['linear'], ['zoom'], 3, 9, 6, 12],
      'text-allow-overlap': false,
      'text-ignore-placement': false,
      'text-padding': 6,
      'text-max-width': 8,
    },
    paint: {
      'text-color': '#ECEFF4',
      'text-halo-color': '#2E3440',
      'text-halo-width': 1.2,
      'text-opacity': ['interpolate', ['linear'], ['zoom'], 2, 0, 3.5, 1],
    },
  });
}

/** Convert a MapLibre map to the Jacobian at the current viewport. */
export function mapJacobian(
  map: import('maplibre-gl').Map,
  PointCtor: typeof import('maplibre-gl').Point,
  LngLatCtor: typeof import('maplibre-gl').LngLat,
  crs: Crs = createCrs(3413),
): Affine2 | null {
  const t = map.transform;
  const width = map.getCanvas().clientWidth;
  const height = map.getCanvas().clientHeight;
  // With globe projection MapLibre's transform may still report Mercator
  // coordinates; prefer the public project/unproject pair when available so
  // the Jacobian is fit against the projection actually drawn on screen.
  const hasPublic =
    typeof map.project === 'function' && typeof map.unproject === 'function';
  const unproject = (p: ScreenPoint) => {
    const ll = hasPublic
      ? map.unproject(new PointCtor(p.x, p.y))
      : t.screenPointToLocation(new PointCtor(p.x, p.y));
    return { lon: ll.lng, lat: ll.lat };
  };
  const project = (p: { lon: number; lat: number }) => {
    const sp = hasPublic
      ? map.project(new LngLatCtor(p.lon, p.lat))
      : t.locationToScreenPoint(new LngLatCtor(p.lon, p.lat));
    return { x: sp.x, y: sp.y };
  };
  return buildJacobian(unproject, project, width, height, 5, crs);
}

/** Convenience: lon/lat -> RP for callers. */
export function toRP(lon: number, lat: number, crs: Crs = createCrs(3413)): XY {
  return crs.forward(lon, lat);
}

/** Convenience: RP -> lon/lat for callers. */
export function fromRP(x: number, y: number, crs: Crs = createCrs(3413)): { lon: number; lat: number } {
  return crs.inverse(x, y);
}
