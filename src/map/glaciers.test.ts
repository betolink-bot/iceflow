/**
 * Glacier data tests.
 *
 * The loader is tested against a tiny inline fixture (not the real files). One
 * extra suite checks every committed region file: it parses, its outlines are
 * valid polygons inside the region bbox, it respects the label limit, and it
 * stays within the size budget.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RGI_REGION_IDS } from '../data/itslive/catalog';
import {
  GLACIER_FILE_BUDGET_BYTES,
  GLACIER_LABEL_LIMIT,
  GLACIER_REGIONS,
  glacierRegionsForSelection,
  loadGlacierCollection,
  parseGlacierCollection,
} from './glaciers';

/** Two outlines, one labelled; the smallest valid shape. */
const FIXTURE = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { id: 'G001', name: 'TEST GL.', area: 12.5, label: 'TEST GL.' },
      geometry: {
        type: 'Polygon',
        coordinates: [[[-50, 70], [-49, 70], [-49, 71], [-50, 70]]],
      },
    },
    {
      type: 'Feature',
      properties: { id: 'G002', area: 3 },
      geometry: {
        type: 'MultiPolygon',
        coordinates: [[[[-51, 69], [-50, 69], [-50, 70], [-51, 69]]]],
      },
    },
  ],
};

function fakeFetch(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
}

describe('parseGlacierCollection', () => {
  it('accepts a valid collection and keeps polygon geometry', () => {
    const parsed = parseGlacierCollection(FIXTURE);
    expect(parsed.features).toHaveLength(2);
    expect(parsed.features[0]!.properties).toEqual({ id: 'G001', name: 'TEST GL.', area: 12.5, label: 'TEST GL.' });
    expect(parsed.features[1]!.properties).toEqual({ id: 'G002', area: 3 });
    expect(parsed.features[1]!.geometry.type).toBe('MultiPolygon');
  });

  it('rejects non-collections', () => {
    expect(() => parseGlacierCollection(null)).toThrow(/not an object/);
    expect(() => parseGlacierCollection({ type: 'Feature' })).toThrow(/FeatureCollection/);
  });

  it('rejects features with a missing id or area', () => {
    const bad = { ...FIXTURE, features: [{ ...FIXTURE.features[1], properties: { area: 3 } }] };
    expect(() => parseGlacierCollection(bad)).toThrow(/id \(string\) and area \(number\)/);
  });

  it('rejects non-polygonal geometry', () => {
    const bad = {
      ...FIXTURE,
      features: [
        {
          ...FIXTURE.features[0],
          geometry: { type: 'LineString', coordinates: [[-50, 70], [-49, 71]] },
        },
      ],
    };
    expect(() => parseGlacierCollection(bad)).toThrow(/Polygon or MultiPolygon/);
  });
});

describe('loadGlacierCollection', () => {
  const region = GLACIER_REGIONS[0]!;

  it('fetches the region file under the app base URL', async () => {
    let requested = '';
    const fetchImpl = (async (url: string) => {
      requested = url;
      return new Response(JSON.stringify(FIXTURE), { status: 200 });
    }) as unknown as typeof fetch;
    const collection = await loadGlacierCollection(region, '/base/', fetchImpl);
    expect(requested).toBe(`/base/glaciers/${region.file}`);
    expect(collection.features).toHaveLength(2);
  });

  it('throws a readable error on HTTP failure', async () => {
    await expect(loadGlacierCollection(region, '/', fakeFetch({}, 404))).rejects.toThrow(/HTTP 404/);
  });
});

describe('glacierRegionsForSelection', () => {
  const regions = [
    { id: 'a', name: 'A', rgiId: 'RGI01A', file: 'a.geojson', bbox: { minLon: -1, minLat: -1, maxLon: 1, maxLat: 1 } },
    { id: 'b', name: 'B', rgiId: 'RGI05A', file: 'b.geojson', bbox: { minLon: -1, minLat: -1, maxLon: 1, maxLat: 1 } },
  ];

  it('loads only the regions whose field is selected, best first', () => {
    expect(glacierRegionsForSelection(['RGI05A', 'RGI01A'], regions).map((r) => r.id)).toEqual(['b', 'a']);
  });

  it('skips regions without a prepared file', () => {
    expect(glacierRegionsForSelection(['RGI02A', 'RGI01A'], regions).map((r) => r.id)).toEqual(['a']);
  });

  it('never loads the same region twice', () => {
    expect(glacierRegionsForSelection(['RGI01A', 'RGI01A'], regions).map((r) => r.id)).toEqual(['a']);
  });

  it('loads nothing when no region is selected', () => {
    expect(glacierRegionsForSelection([], regions)).toEqual([]);
  });

  it('selects each catalog region of the real GLACIER_REGIONS by its RGI id', () => {
    for (const region of GLACIER_REGIONS) {
      expect(glacierRegionsForSelection([region.rgiId])).toEqual([region]);
    }
    // Two selected fields load two files, best first.
    const [first, second] = GLACIER_REGIONS;
    expect(glacierRegionsForSelection([second!.rgiId, first!.rgiId]).map((r) => r.id)).toEqual([
      second!.id,
      first!.id,
    ]);
  });
});

describe('committed glacier files', () => {
  it('cover every ITS_LIVE catalog region exactly once', () => {
    expect(GLACIER_REGIONS.map((r) => r.rgiId).sort()).toEqual([...RGI_REGION_IDS].sort());
    expect(new Set(GLACIER_REGIONS.map((r) => r.id)).size).toBe(GLACIER_REGIONS.length);
    expect(new Set(GLACIER_REGIONS.map((r) => r.file)).size).toBe(GLACIER_REGIONS.length);
  });

  for (const region of GLACIER_REGIONS) {
    describe(`${region.name} (${region.rgiId})`, () => {
      const path = join(__dirname, '..', '..', 'public', 'glaciers', region.file);
      const text = readFileSync(path, 'utf8');

      it('is within the 3 MB budget', () => {
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GLACIER_FILE_BUDGET_BYTES);
      });

      it('parses and has valid outlines inside the region bbox', () => {
        const collection = parseGlacierCollection(JSON.parse(text));
        expect(collection.features.length).toBeGreaterThan(0);
        for (const f of collection.features) {
          const rings = f.geometry.type === 'Polygon' ? f.geometry.coordinates : f.geometry.coordinates.flat();
          for (const ring of rings) {
            expect(ring.length).toBeGreaterThanOrEqual(4);
            // Closed ring, finite coordinates, inside the prepared bbox.
            expect(ring[0]).toEqual(ring[ring.length - 1]);
            for (const [lon, lat] of ring) {
              expect(Number.isFinite(lon) && Number.isFinite(lat)).toBe(true);
              expect(lon!).toBeGreaterThanOrEqual(region.bbox.minLon - 0.5);
              expect(lon!).toBeLessThanOrEqual(region.bbox.maxLon + 0.5);
              expect(lat!).toBeGreaterThanOrEqual(region.bbox.minLat - 0.5);
              expect(lat!).toBeLessThanOrEqual(region.bbox.maxLat + 0.5);
            }
          }
        }
      });

      it('carries at most GLACIER_LABEL_LIMIT labels', () => {
        const collection = parseGlacierCollection(JSON.parse(text));
        expect(collection.features.filter((f) => f.properties.label).length).toBeLessThanOrEqual(
          GLACIER_LABEL_LIMIT,
        );
      });
    });
  }
});
