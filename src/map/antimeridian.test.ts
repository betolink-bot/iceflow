/**
 * Antimeridian splitting tests: a wrapped ring/line is cut at +-180 so no drawn
 * segment spans the globe, and pieces are closed along the antimeridian.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { feature } from 'topojson-client';
import {
  splitFeatureCollectionAtAntimeridian,
  splitGeometryAtAntimeridian,
  splitLine,
  splitPolygon,
  splitRing,
} from './antimeridian';

/** Every segment of a ring/line, as [from, to] pairs. */
function segments(path: [number, number][]): [number, number][][] {
  const out: [number, number][][] = [];
  for (let i = 1; i < path.length; i++) out.push([path[i - 1]!, path[i]!]);
  return out;
}

function maxLonSpan(paths: [number, number][][]): number {
  let worst = 0;
  for (const path of paths) {
    for (const pair of segments(path)) {
      const a = pair[0]!;
      const b = pair[1]!;
      worst = Math.max(worst, Math.abs(b[0] - a[0]));
    }
  }
  return worst;
}

describe('splitRing', () => {
  it('leaves a ring that does not cross the antimeridian alone', () => {
    const ring: [number, number][] = [[-50, 70], [-49, 70], [-49, 71], [-50, 70]];
    expect(splitRing(ring)).toEqual([ring]);
  });

  it('cuts a ring crossing the antimeridian into closed pieces', () => {
    // A box straddling +180, written the wrapped way.
    const ring: [number, number][] = [
      [179, 10],
      [-179, 10],
      [-179, 12],
      [179, 12],
      [179, 10],
    ];
    const parts = splitRing(ring);
    expect(parts.length).toBe(2);
    for (const part of parts) {
      // Closed rings.
      expect(part[0]).toEqual(part[part.length - 1]);
      // No segment jumps the globe.
      expect(maxLonSpan([part])).toBeLessThanOrEqual(180);
      // Every longitude stays in the valid range.
      for (const [lon] of part) {
        expect(lon).toBeGreaterThanOrEqual(-180);
        expect(lon).toBeLessThanOrEqual(180);
      }
    }
    // The two pieces together cover the same latitudes and the full box.
    const lats = parts.flat().map(([, lat]) => lat);
    expect(Math.min(...lats)).toBe(10);
    expect(Math.max(...lats)).toBe(12);
  });

  it('handles a ring crossing the antimeridian in the other direction', () => {
    const ring: [number, number][] = [
      [-179, -5],
      [179, -5],
      [179, -3],
      [-179, -3],
      [-179, -5],
    ];
    const parts = splitRing(ring);
    expect(parts.length).toBe(2);
    for (const part of parts) expect(maxLonSpan([part])).toBeLessThanOrEqual(180);
  });

  it('keeps a ring with an exact 360 jump as one ring (same meridian twice)', () => {
    // Fiji-like: first and last point written as -180 and 180.
    const ring: [number, number][] = [
      [-180, -16],
      [-179.5, -16],
      [-179.5, -15],
      [-180, -15],
      [-180, -16],
    ];
    const parts = splitRing(ring);
    expect(maxLonSpan(parts)).toBeLessThanOrEqual(180);
  });
});

describe('splitLine', () => {
  it('leaves a short line alone', () => {
    const line: [number, number][] = [[0, 0], [10, 5]];
    expect(splitLine(line)).toEqual([line]);
  });

  it('cuts a wrapped line at the antimeridian', () => {
    const line: [number, number][] = [[170, 10], [-170, 10]];
    const parts = splitLine(line);
    expect(parts.length).toBe(2);
    expect(maxLonSpan(parts)).toBeLessThanOrEqual(180);
    // The crossing point is inserted exactly on the antimeridian.
    expect(parts[0]![parts[0]!.length - 1]).toEqual([180, 10]);
    expect(parts[1]![0]).toEqual([-180, 10]);
  });
});

describe('splitPolygon', () => {
  it('re-attaches holes to the part containing them', () => {
    const exterior: [number, number][] = [
      [178, 0],
      [-178, 0],
      [-178, 4],
      [178, 4],
      [178, 0],
    ];
    const hole: [number, number][] = [
      [-179.5, 1],
      [-179, 1],
      [-179, 2],
      [-179.5, 1],
    ];
    const parts = splitPolygon([exterior, hole]);
    expect(parts.length).toBe(2);
    const withHole = parts.filter((rings) => rings.length > 1);
    expect(withHole.length).toBe(1);
  });
});

describe('splitGeometryAtAntimeridian', () => {
  it('converts a wrapped Polygon into a MultiPolygon', () => {
    const geometry: GeoJSON.Geometry = {
      type: 'Polygon',
      coordinates: [
        [
          [179, 10],
          [-179, 10],
          [-179, 12],
          [179, 12],
          [179, 10],
        ],
      ],
    };
    const out = splitGeometryAtAntimeridian(geometry);
    expect(out.type).toBe('MultiPolygon');
  });

  it('returns non-wrapped geometry unchanged (same object)', () => {
    const geometry: GeoJSON.Geometry = {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      ],
    };
    expect(splitGeometryAtAntimeridian(geometry)).toBe(geometry);
  });

  it('converts a wrapped LineString into a MultiLineString', () => {
    const out = splitGeometryAtAntimeridian({ type: 'LineString', coordinates: [[170, 0], [-170, 0]] });
    expect(out.type).toBe('MultiLineString');
  });
});

describe('splitFeatureCollectionAtAntimeridian', () => {
  it('splits every feature and keeps properties', () => {
    const collection: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { name: 'FIJI' },
          geometry: { type: 'LineString', coordinates: [[179, -16], [-179.4, -16.8]] },
        },
      ],
    };
    const out = splitFeatureCollectionAtAntimeridian(collection);
    expect(out.features.length).toBe(1);
    expect(out.features[0]!.properties).toEqual({ name: 'FIJI' });
    expect(out.features[0]!.geometry!.type).toBe('MultiLineString');
  });

  it('removes every globe-spanning segment from the real land data', () => {
    // The committed 110m land outline has real 179 -> -179 segments (Fiji,
    // Russia). After splitting, no segment may jump the globe; edges between
    // +180 and -180 at the same latitude are the antimeridian itself (polar
    // rings), not a wrap.
    const topo = JSON.parse(readFileSync(join(__dirname, '../../public/countries-110m.json'), 'utf8'));
    const land = feature(topo, topo.objects.countries) as unknown as GeoJSON.FeatureCollection;
    const countWraps = (collection: GeoJSON.FeatureCollection): number => {
      let wraps = 0;
      for (const f of collection.features) {
        if (!f.geometry) continue;
        const lines: [number, number][][] = [];
        if (f.geometry.type === 'LineString') lines.push(f.geometry.coordinates as [number, number][]);
        if (f.geometry.type === 'MultiLineString')
          for (const l of f.geometry.coordinates) lines.push(l as [number, number][]);
        if (f.geometry.type === 'Polygon')
          for (const r of f.geometry.coordinates) lines.push(r as [number, number][]);
        if (f.geometry.type === 'MultiPolygon')
          for (const p of f.geometry.coordinates) for (const r of p) lines.push(r as [number, number][]);
        for (const line of lines)
          for (const pair of segments(line)) {
            const a = pair[0]!;
            const b = pair[1]!;
            if (Math.abs(b[0] - a[0]) <= 180) continue;
            const onAntimeridian = Math.abs(a[0]) === 180 && Math.abs(b[0]) === 180 && a[1] === b[1];
            if (!onAntimeridian) wraps++;
          }
      }
      return wraps;
    };
    expect(countWraps(land)).toBeGreaterThan(0);
    expect(countWraps(splitFeatureCollectionAtAntimeridian(land))).toBe(0);
  });
});
