/**
 * Glacier outline data: the committed GeoJSON produced by
 * `scripts/prepare-glaciers.ts`, and the layer metadata that describes it.
 *
 * The app never fetches raw glacier inventories: it loads one prepared file
 * per region from `public/glaciers/`. Outlines are thin polygons; the label
 * layer shows a small, pre-selected set of names carried as properties.
 */

/** One prepared glacier feature: an outline and (optionally) a label. */
export interface GlacierFeatureProperties {
  /** Inventory id (RGI id or GLIMS glacier id). Always present. */
  id: string;
  /** Glacier name, when the inventory has one. */
  name?: string;
  /** Glacier area in km^2 (inventory attribute). */
  area: number;
  /** Label text: only the largest glaciers carry it (at most LABEL_LIMIT). */
  label?: string;
}

/** A prepared glacier collection: outlines with optional labels. */
export interface GlacierCollection {
  type: 'FeatureCollection';
  features: GlacierFeature[];
}

export interface GlacierFeature {
  type: 'Feature';
  properties: GlacierFeatureProperties;
  geometry: GeoJSON.MultiPolygon | GeoJSON.Polygon;
}

/** Maximum number of name labels the prepare script keeps per region. */
export const GLACIER_LABEL_LIMIT = 20;

/**
 * Glyph fontstack for the glacier name labels. Must match the directory name
 * under public/glyphs/ (`public/glyphs/<fontstack>/<range>.pbf`) and the
 * `text-font` of the symbol layer.
 */
export const GLACIER_LABEL_FONT = 'Glacier';

/**
 * One switchable base layer. `id` doubles as the localStorage key suffix and
 * as the DOM checkbox id, so it must stay stable (persisted preferences).
 */
export interface LayerDefinition {
  id: string;
  /** Checkbox label. */
  label: string;
  /** State on a first visit (before anything is persisted). */
  defaultVisible: boolean;
}

/**
 * Base layers shown in the "Layers" section. Order is the stacking order
 * (raster base first, then land, then graticule, then glaciers on top).
 */
export const LAYER_DEFINITIONS: readonly LayerDefinition[] = [
  { id: 'gibs', label: 'Blue Marble (NASA GIBS)', defaultVisible: false },
  { id: 'land', label: 'Land outline', defaultVisible: true },
  { id: 'graticule', label: 'Graticule', defaultVisible: false },
  { id: 'glaciers', label: 'Glacier outlines + names', defaultVisible: false },
];

/** Glacier regions with a prepared file. Add regions here as they are prepared. */
export interface GlacierRegion {
  /** Stable id, used in the file path. */
  id: string;
  /** Human-readable name. */
  name: string;
  /** RGI region id this file covers (e.g. RGI05A = Greenland). */
  rgiId: string;
  /** File name under public/glaciers/. */
  file: string;
  /** Lon/lat bbox the outlines were clipped to (for loading decisions). */
  bbox: { minLon: number; minLat: number; maxLon: number; maxLat: number };
}

/** Prepared glacier regions, bundled with the app. */
export const GLACIER_REGIONS: readonly GlacierRegion[] = [
  {
    id: 'greenland',
    name: 'Greenland',
    rgiId: 'RGI05A',
    file: 'greenland-glaciers.geojson',
    bbox: { minLon: -74, minLat: 59, maxLon: -10, maxLat: 84 },
  },
];

/** Size budget for one committed glacier file (the task's target). */
export const GLACIER_FILE_BUDGET_BYTES = 3 * 1024 * 1024;

/**
 * Which prepared glacier files a view needs: at most one per selected field
 * region, in selection order (best region first), skipping regions without a
 * prepared file. Lazy loading uses this so a view only downloads the outlines
 * of the regions whose velocity data it is actually showing.
 *
 * @param selectedRgiIds RGI region ids of the loaded field regions
 * @param regions available prepared regions (default GLACIER_REGIONS)
 */
export function glacierRegionsForSelection(
  selectedRgiIds: readonly string[],
  regions: readonly GlacierRegion[] = GLACIER_REGIONS,
): GlacierRegion[] {
  const byRgi = new Map(regions.map((r) => [r.rgiId, r]));
  const out: GlacierRegion[] = [];
  const seen = new Set<string>();
  for (const id of selectedRgiIds) {
    const region = byRgi.get(id);
    if (region && !seen.has(region.id)) {
      out.push(region);
      seen.add(region.id);
    }
  }
  return out;
}

/**
 * Validate a parsed glacier collection. Throws with a readable message so a
 * malformed file fails at load time, not silently as an empty layer.
 */
export function parseGlacierCollection(value: unknown): GlacierCollection {
  if (!value || typeof value !== 'object') throw new Error('glacier data: not an object');
  const v = value as { type?: unknown; features?: unknown };
  if (v.type !== 'FeatureCollection' || !Array.isArray(v.features)) {
    throw new Error('glacier data: expected a FeatureCollection');
  }
  const features: GlacierFeature[] = [];
  for (const [i, raw] of v.features.entries()) {
    if (!raw || typeof raw !== 'object') throw new Error(`glacier feature ${i}: not an object`);
    const f = raw as { type?: unknown; properties?: unknown; geometry?: unknown };
    const g = f.geometry as { type?: unknown } | null | undefined;
    if (f.type !== 'Feature') throw new Error(`glacier feature ${i}: not a Feature`);
    if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) {
      throw new Error(`glacier feature ${i}: geometry must be Polygon or MultiPolygon`);
    }
    const p = f.properties as Partial<GlacierFeatureProperties> | null | undefined;
    if (!p || typeof p.id !== 'string' || typeof p.area !== 'number') {
      throw new Error(`glacier feature ${i}: properties need id (string) and area (number)`);
    }
    const properties: GlacierFeatureProperties = { id: p.id, area: p.area };
    if (typeof p.name === 'string' && p.name !== '') properties.name = p.name;
    if (typeof p.label === 'string' && p.label !== '') properties.label = p.label;
    features.push({ type: 'Feature', properties, geometry: f.geometry as GlacierFeature['geometry'] });
  }
  return { type: 'FeatureCollection', features };
}

/**
 * Load and validate one prepared glacier file.
 *
 * @param region which prepared region to load
 * @param baseUrl the app's base URL (import.meta.env.BASE_URL)
 * @param fetchImpl injectable for tests
 */
export async function loadGlacierCollection(
  region: GlacierRegion,
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GlacierCollection> {
  const url = `${baseUrl}glaciers/${region.file}`;
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`glacier data: ${url} -> HTTP ${res.status}`);
  return parseGlacierCollection(await res.json());
}
