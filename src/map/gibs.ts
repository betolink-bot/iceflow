/**
 * NASA GIBS raster base layer: Blue Marble shaded relief + bathymetry.
 *
 * GIBS serves EPSG:3857 (GoogleMapsCompatible) tiles up to level 8 only, so
 * the source is capped with `maxzoom: 8` and MapLibre overzooms the level-8
 * tiles at higher zooms (they get blurrier, never missing). The tiles are
 * public, CORS-enabled (`Access-Control-Allow-Origin: *`) and need no key.
 *
 * A raster layer draws nothing while its tiles are loading or failing: the
 * map keeps its background color and every other layer works, which is the
 * graceful failure the other context layers have.
 *
 * Kept free of MapLibre imports so the definition is unit-testable.
 */

/** Stable layer/group id: localStorage key suffix, DOM checkbox id, MapLibre layer id. */
export const GIBS_LAYER_ID = 'gibs';

/** MapLibre layer id of the raster (group `<id>-<part>` so one checkbox toggles it). */
export const GIBS_RASTER_LAYER = `${GIBS_LAYER_ID}-blue-marble`;

/** MapLibre source id. */
export const GIBS_SOURCE_ID = GIBS_LAYER_ID;

/** Highest zoom GIBS has GoogleMapsCompatible tiles for. */
export const GIBS_MAX_ZOOM = 8;

/** Tile URL template (EPSG:3857, {z}/{y}/{x} order as GIBS expects). */
export const GIBS_TILE_URL =
  'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg';

/** Raster source spec (plain object shape of MapLibre's RasterSourceSpecification). */
export interface GIBS_RasterSource {
  type: 'raster';
  tiles: string[];
  tileSize: number;
  minzoom: number;
  maxzoom: number;
  attribution: string;
}

export function gibsRasterSource(): GIBS_RasterSource {
  return {
    type: 'raster',
    tiles: [GIBS_TILE_URL],
    tileSize: 256,
    // Level 0 is the whole world; never ask GIBS for more than level 8.
    minzoom: 0,
    maxzoom: GIBS_MAX_ZOOM,
    attribution: 'NASA GIBS / Blue Marble',
  };
}

/**
 * Raster paint: the land outline must stay readable on top, and the additive
 * particle trails need some contrast under them (a fully bright Blue Marble
 * washes the thin trails out), so keep the imagery slightly dimmed.
 */
export const GIBS_RASTER_PAINT = {
  'raster-opacity': 0.85,
  'raster-brightness-max': 0.75,
} as const;
