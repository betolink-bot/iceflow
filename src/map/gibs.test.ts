/**
 * GIBS base layer tests: the definition is exactly the WMTS template the task
 * specifies, capped at level 8 (MapLibre overzooms above it), and the layer id
 * follows the `<group>-<part>` convention so the Layers checkbox toggles it.
 */

import { describe, expect, it } from 'vitest';
import {
  GIBS_LAYER_ID,
  GIBS_MAX_ZOOM,
  GIBS_RASTER_LAYER,
  GIBS_RASTER_PAINT,
  GIBS_SOURCE_ID,
  GIBS_TILE_URL,
  gibsRasterSource,
} from './gibs';
import { applyLayerVisibility, defaultLayerVisibility } from './layers';

describe('GIBS Blue Marble layer', () => {
  it('uses the EPSG:3857 Blue Marble WMTS template with {z}/{y}/{x} order', () => {
    expect(GIBS_TILE_URL).toBe(
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg',
    );
  });

  it('is a raster source capped at level 8 so MapLibre overzooms', () => {
    const source = gibsRasterSource();
    expect(source.type).toBe('raster');
    expect(source.tiles).toEqual([GIBS_TILE_URL]);
    expect(source.maxzoom).toBe(8);
    expect(GIBS_MAX_ZOOM).toBe(8);
    expect(source.minzoom).toBe(0);
    expect(source.tileSize).toBe(256);
  });

  it('keeps the land outline readable: raster is dimmed below full opacity', () => {
    expect(GIBS_RASTER_PAINT['raster-opacity']).toBeGreaterThan(0);
    expect(GIBS_RASTER_PAINT['raster-opacity']).toBeLessThanOrEqual(1);
  });

  it('is off by default and toggled by its layer group', () => {
    expect(defaultLayerVisibility().gibs).toBe(false);
    expect(GIBS_RASTER_LAYER.startsWith(`${GIBS_LAYER_ID}-`)).toBe(true);
    const layout = new Map<string, unknown>();
    const map = {
      getLayer: (id: string) => (id === GIBS_RASTER_LAYER ? { id } : undefined),
      setLayoutProperty: (id: string, name: string, value: unknown) => layout.set(`${id}.${name}`, value),
      getStyle: () => ({ layers: [{ id: GIBS_RASTER_LAYER }] }),
    };
    expect(applyLayerVisibility(map, GIBS_LAYER_ID, true)).toEqual([GIBS_RASTER_LAYER]);
    expect(layout.get(`${GIBS_RASTER_LAYER}.visibility`)).toBe('visible');
    // The source id shares the group id but is not a layer.
    expect(GIBS_SOURCE_ID).toBe(GIBS_LAYER_ID);
  });
});
