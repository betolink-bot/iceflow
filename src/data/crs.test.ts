/**
 * CRS tests: every implemented projection family against proj4 (dev
 * dependency), for the EPSG codes ITS_LIVE regions actually use.
 */

import { describe, expect, it } from 'vitest';
import proj4 from 'proj4';
import { KNOWN_CRS, createCrs } from './crs';

/** Independent proj4 reference definitions for the catalog CRSes. */
export const PROJ4_REFS: Record<number, string> = {
  3413: '+proj=stere +lat_0=90 +lat_ts=70 +lon_0=-45 +k=1 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs',
  3031: '+proj=stere +lat_0=-90 +lat_ts=-71 +lon_0=0 +k=1 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs',
  32610: '+proj=utm +zone=10 +datum=WGS84 +units=m +no_defs',
  32645: '+proj=utm +zone=45 +datum=WGS84 +units=m +no_defs',
  32632: '+proj=utm +zone=32 +datum=WGS84 +units=m +no_defs',
  32638: '+proj=utm +zone=38 +datum=WGS84 +units=m +no_defs',
  32767: '+proj=lcc +lat_1=15 +lat_2=65 +lat_0=30 +lon_0=95 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs',
  32718: '+proj=utm +zone=18 +south +datum=WGS84 +units=m +no_defs',
  32759: '+proj=utm +zone=59 +south +datum=WGS84 +units=m +no_defs',
};

/**
 * Test points inside each CRS's valid area. Polar stereographic covers a
 * whole hemisphere; UTM is only meaningful near its zone's central meridian
 * (the Snyder series diverges far outside a zone, in proj4 too).
 */
function pointsFor(epsg: number): { lon: number; lat: number }[] {
  const def = KNOWN_CRS[epsg]!;
  if (def.proj === 'stere') {
    const lons = [-180, -120, -45, 0, 90, 179];
    return def.lat0! > 0
      ? lons.flatMap((lon) => [65, 72, 80, 85].map((lat) => ({ lon, lat })))
      : lons.flatMap((lon) => [-65, -72, -80, -85].map((lat) => ({ lon, lat })));
  }
  if (def.proj === 'lcc') {
    // Inside the conic's useful area (Central Asia), around the origin.
    return [-20, -10, 0, 10, 20].flatMap((dLon) =>
      [-10, 0, 10, 20].map((dLat) => ({ lon: (def.lon0 ?? 0) + dLon, lat: (def.lat0 ?? 0) + dLat })),
    );
  }
  const lon0 = ((def.zone ?? 1) - 1) * 6 - 180 + 3;
  const lats = def.south ? [-10, -35, -60, -75] : [10, 35, 60, 75];
  return lats.flatMap((lat) =>
    [-3, -1.5, 0, 1.5, 3].map((dLon) => ({ lon: lon0 + dLon, lat })),
  );
}

/** Smallest absolute difference between two longitudes, in degrees. */
function lonDiff(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

describe.each(Object.keys(KNOWN_CRS).map(Number))('EPSG:%i', (epsg) => {
  const crs = createCrs(epsg);
  const ref = PROJ4_REFS[epsg]!;
  const points = pointsFor(epsg);

  it('forward matches proj4 to millimetres', () => {
    for (const p of points) {
      const ours = crs.forward(p.lon, p.lat);
      const refXY = proj4(ref, [p.lon, p.lat]);
      const dist = Math.hypot(ours.x - refXY[0]!, ours.y - refXY[1]!);
      expect(dist, `lon=${p.lon} lat=${p.lat}`).toBeLessThan(0.001);
    }
  });

  it('inverse round-trips through proj4 to micrometres', () => {
    for (const p of points) {
      const xy = proj4(ref, [p.lon, p.lat]);
      const ll = crs.inverse(xy[0]!, xy[1]!);
      // proj4's template-coordinates overload: cast through a tuple.
      const back = proj4(ref, 'EPSG:4326', [xy[0]!, xy[1]!] as [number, number]) as [number, number];
      expect(lonDiff(ll.lon, back[0]!), `lon at ${p.lon},${p.lat}`).toBeLessThan(1e-6);
      expect(Math.abs(ll.lat - back[1]!), `lat at ${p.lon},${p.lat}`).toBeLessThan(1e-6);
    }
  });

  it('inverse(forward(p)) returns p', () => {
    for (const p of points) {
      const xy = crs.forward(p.lon, p.lat);
      const ll = crs.inverse(xy.x, xy.y);
      expect(lonDiff(ll.lon, p.lon), `lon at ${p.lon},${p.lat}`).toBeLessThan(1e-6);
      expect(Math.abs(ll.lat - p.lat), `lat at ${p.lon},${p.lat}`).toBeLessThan(1e-6);
    }
  });
});

describe('createCrs', () => {
  it('throws for an unknown EPSG code with no definition', () => {
    expect(() => createCrs(99999)).toThrow(/Unsupported CRS/);
  });

  it('accepts a proj4 definition for an unknown code', () => {
    const crs = createCrs(3857, '+proj=stere +lat_0=90 +lat_ts=70 +lon_0=-45 +datum=WGS84');
    expect(crs.epsg).toBe(3857);
  });
});
