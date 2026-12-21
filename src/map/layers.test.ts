/**
 * Base-layer visibility tests.
 *
 * Storage is a tiny in-memory Storage so the persistence rules are tested
 * without a DOM: defaults on a first visit, round-trip after a toggle, and a
 * corrupted entry falling back to the layer's default instead of hiding it.
 */

import { describe, expect, it } from 'vitest';
import { LAYER_DEFINITIONS } from './glaciers';
import {
  LAYER_STORAGE_PREFIX,
  applyLayerVisibility,
  defaultLayerVisibility,
  layerDefinition,
  readStoredLayers,
  storeLayerVisibility,
} from './layers';
import type { LayerMapLike } from './layers';

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => void data.delete(key),
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

/** Minimal MapLibre map: a style layer list plus the two methods toggling uses. */
function fakeMap(layerIds: string[]): LayerMapLike & { layout: Map<string, unknown> } {
  const layout = new Map<string, unknown>();
  const existing = new Set(layerIds);
  return {
    layout,
    getLayer: (id) => (existing.has(id) ? { id } : undefined),
    setLayoutProperty: (id, name, value) => layout.set(`${id}.${name}`, value),
    getStyle: () => ({ layers: layerIds.map((id) => ({ id })) }),
  };
}

describe('layer defaults', () => {
  it('defines land on, graticule off, glaciers off, GIBS off', () => {
    const defaults = defaultLayerVisibility();
    expect(defaults.gibs).toBe(false);
    expect(defaults.land).toBe(true);
    expect(defaults.graticule).toBe(false);
    expect(defaults.glaciers).toBe(false);
  });

  it('offers the NASA GIBS Blue Marble layer in the Layers section', () => {
    const gibs = layerDefinition('gibs');
    expect(gibs).toBeDefined();
    expect(gibs!.label).toBe('Blue Marble (NASA GIBS)');
    expect(gibs!.defaultVisible).toBe(false);
  });

  it('every layer has a stable unique id', () => {
    const ids = LAYER_DEFINITIONS.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(layerDefinition(id)?.id).toBe(id);
  });

  it('returns defaults when nothing is stored', () => {
    expect(readStoredLayers(memoryStorage())).toEqual(defaultLayerVisibility());
  });

  it('tolerates a null storage', () => {
    expect(readStoredLayers(null)).toEqual(defaultLayerVisibility());
  });
});

describe('layer persistence', () => {
  it('round-trips a toggle', () => {
    const storage = memoryStorage();
    storeLayerVisibility('graticule', true, storage);
    storeLayerVisibility('land', false, storage);
    expect(storage.getItem(`${LAYER_STORAGE_PREFIX}graticule`)).toBe('true');
    expect(readStoredLayers(storage)).toMatchObject({ graticule: true, land: false });
  });

  it('ignores corrupted or unknown entries', () => {
    const storage = memoryStorage({
      [`${LAYER_STORAGE_PREFIX}land`]: 'yes please',
      [`${LAYER_STORAGE_PREFIX}graticule`]: 'false',
      [`${LAYER_STORAGE_PREFIX}some-removed-layer`]: 'true',
    });
    const read = readStoredLayers(storage);
    expect(read.land).toBe(true); // layer default, not hidden by garbage
    expect(read.graticule).toBe(false);
    expect(read).not.toHaveProperty('some-removed-layer');
  });

  it('does not throw when the storage is full or unavailable', () => {
    const throwing: Storage = {
      ...memoryStorage(),
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      getItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(() => storeLayerVisibility('land', false, throwing)).not.toThrow();
    expect(readStoredLayers(throwing)).toEqual(defaultLayerVisibility());
  });
});

describe('applyLayerVisibility', () => {
  it('toggles the layer and every layer in its group', () => {
    const map = fakeMap(['land-fill', 'land-outline', 'graticule', 'glaciers-greenland-outline', 'background']);
    expect(applyLayerVisibility(map, 'land', false)).toEqual(['land-fill', 'land-outline']);
    expect(map.layout.get('land-fill.visibility')).toBe('none');
    expect(map.layout.get('land-outline.visibility')).toBe('none');
    // Other groups untouched.
    expect(map.layout.has('graticule.visibility')).toBe(false);
  });

  it('toggles a glacier group including its label layer', () => {
    const map = fakeMap(['glaciers-greenland-outline', 'glaciers-greenland-labels']);
    expect(applyLayerVisibility(map, 'glaciers', true)).toEqual([
      'glaciers-greenland-outline',
      'glaciers-greenland-labels',
    ]);
    expect(map.layout.get('glaciers-greenland-labels.visibility')).toBe('visible');
  });

  it('toggles a single layer with no group members', () => {
    const map = fakeMap(['graticule']);
    expect(applyLayerVisibility(map, 'graticule', false)).toEqual(['graticule']);
    expect(map.layout.get('graticule.visibility')).toBe('none');
  });

  it('returns nothing for a group that is not on the map yet', () => {
    const map = fakeMap(['background']);
    expect(applyLayerVisibility(map, 'glaciers', true)).toEqual([]);
  });
});
