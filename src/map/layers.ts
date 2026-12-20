/**
 * Base-layer visibility: which bundled context layers (land, graticule,
 * glaciers) are shown, persisted per layer in localStorage.
 *
 * Pure state + persistence; the MapLibre layer wiring lives in
 * `applyLayerVisibility` in this same module.
 */

import { LAYER_DEFINITIONS } from './glaciers';
import type { LayerDefinition } from './glaciers';

/** localStorage key prefix: one entry per layer id (`iceflow.layer.<id>`). */
export const LAYER_STORAGE_PREFIX = 'iceflow.layer.';

/** Layer id -> visible. */
export type LayerVisibility = Record<string, boolean>;

/** Minimal MapLibre surface used to toggle layers (keeps this testable). */
export interface LayerMapLike {
  getLayer: (id: string) => unknown;
  setLayoutProperty: (id: string, name: string, value: unknown) => void;
  getStyle: () => { layers?: { id: string }[] };
}

/** Default visibility (each layer's `defaultVisible`). */
export function defaultLayerVisibility(): LayerVisibility {
  const out: LayerVisibility = {};
  for (const layer of LAYER_DEFINITIONS) out[layer.id] = layer.defaultVisible;
  return out;
}

function storageOf(storage: Storage | null | undefined): Storage | null {
  if (storage !== undefined) return storage;
  try {
    return window.localStorage;
  } catch {
    return null; // localStorage can throw (private mode, disabled storage)
  }
}

/**
 * Read persisted visibility. Unknown or non-boolean entries fall back to the
 * layer's default, so a corrupted entry never hides a layer permanently.
 */
export function readStoredLayers(storage?: Storage | null): LayerVisibility {
  const s = storageOf(storage);
  const out = defaultLayerVisibility();
  for (const layer of LAYER_DEFINITIONS) {
    try {
      const raw = s?.getItem(LAYER_STORAGE_PREFIX + layer.id);
      if (raw === 'true') out[layer.id] = true;
      else if (raw === 'false') out[layer.id] = false;
    } catch {
      // Keep the default for this layer.
    }
  }
  return out;
}

/** Persist one layer's visibility (best effort: the toggle still works this session). */
export function storeLayerVisibility(id: string, visible: boolean, storage?: Storage | null): void {
  const s = storageOf(storage);
  try {
    s?.setItem(LAYER_STORAGE_PREFIX + id, String(visible));
  } catch {
    // Persistence is best-effort.
  }
}

/**
 * Apply visibility to a list of MapLibre layers: every layer whose id is
 * `<layerId>` or starts with `<layerId>-` (e.g. `land-fill`, `land-outline`)
 * gets the same visibility. Returns the layer ids it touched.
 */
export function applyLayerVisibility(
  map: LayerMapLike,
  layerId: string,
  visible: boolean,
): string[] {
  const layers = map.getStyle().layers ?? [];
  const touched: string[] = [];
  for (const layer of layers) {
    if (layer.id !== layerId && !layer.id.startsWith(`${layerId}-`)) continue;
    if (!map.getLayer(layer.id)) continue;
    map.setLayoutProperty(layer.id, 'visibility', visible ? 'visible' : 'none');
    touched.push(layer.id);
  }
  return touched;
}

/** Definition by id (for tests and UI wiring). */
export function layerDefinition(id: string): LayerDefinition | undefined {
  return LAYER_DEFINITIONS.find((l) => l.id === id);
}
