/**
 * Map math tests (no MapLibre needed): affine fit, clip conversion, matrix
 * packing and viewport bounds. These are the parts that convert glacier
 * velocities into screen-space particle motion.
 */

import { describe, expect, it } from 'vitest';
import {
  buildJacobian,
  clipAffine,
  fitAffine,
  fromRP,
  jacobianScale,
  lonLatToMercatorPx,
  mat2ToGL,
  mercatorPxToLonLat,
  mercatorScreenCallbacks,
  toRP,
  viewportRPBounds,
} from './map';
import { createCrs } from '../data/crs';

describe('fitAffine', () => {
  it('recovers an exact affine map', () => {
    const A = [
      [0.5, 0.1],
      [-0.2, 0.8],
    ] as const;
    const b: [number, number] = [10, -4];
    // Well-spread, asymmetric RP geometry (a symmetric cross would make the
    // normal equations singular in principle and the fit ill-conditioned).
    const rps = [
      { x: -1000, y: 500 },
      { x: 1200, y: 300 },
      { x: 100, y: -700 },
      { x: 250, y: 900 },
      { x: -800, y: -400 },
      { x: 600, y: 1100 },
    ];
    const samples = rps.map((rp) => ({
      rp,
      screen: {
        x: A[0][0] * rp.x + A[0][1] * rp.y + b[0],
        y: A[1][0] * rp.x + A[1][1] * rp.y + b[1],
      },
    }));
    const fit = fitAffine(samples);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        expect(fit.a[row]![col]!).toBeCloseTo(A[row]![col]!, 9);
      }
      expect(fit.b[row]!).toBeCloseTo(b[row]!, 6);
    }
  });

  it('needs at least 3 samples', () => {
    expect(() => fitAffine([])).toThrow(/at least 3/);
  });

  it('rejects degenerate geometry', () => {
    expect(() =>
      fitAffine([
        { rp: { x: 0, y: 0 }, screen: { x: 0, y: 0 } },
        { rp: { x: 1, y: 1 }, screen: { x: 1, y: 1 } },
        { rp: { x: 2, y: 2 }, screen: { x: 2, y: 2 } },
      ]),
    ).toThrow(/degenerate/);
  });
});

describe('clipAffine', () => {
  it('maps screen px to NDC (y flipped)', () => {
    const screen = { a: [[1, 0], [0, 1]] as [[number, number], [number, number]], b: [0, 0] as [number, number] };
    const clip = clipAffine(screen, 800, 400);
    // A screen point (x, y) = (400, 200) (center) must map to clip (0, 0).
    const cx = clip.a[0][0] * 400 + clip.a[0][1] * 200 + clip.b[0];
    const cy = clip.a[1][0] * 400 + clip.a[1][1] * 200 + clip.b[1];
    expect(cx).toBeCloseTo(0);
    expect(cy).toBeCloseTo(0);
    // Top-left of the screen maps to clip (-1, 1).
    expect(clip.b[0]).toBeCloseTo(-1);
    expect(clip.b[1]).toBeCloseTo(1);
  });
});

describe('mat2ToGL', () => {
  it('flattens row-major into column-major', () => {
    const m = [
      [1, 2],
      [3, 4],
    ] as [[number, number], [number, number]];
    expect(Array.from(mat2ToGL(m))).toEqual([1, 3, 2, 4]);
  });
});

describe('jacobianScale', () => {
  it('is the geometric mean of the axis scales', () => {
    expect(jacobianScale([[2, 0], [0, 8]])).toBeCloseTo(4);
  });
});

describe('Mercator screen callbacks', () => {
  it('round-trips project/unproject', () => {
    const { project, unproject } = mercatorScreenCallbacks({ lon: -42, lat: 72 }, 4.5, 1200, 800);
    const p = { x: 321, y: 654 };
    const ll = unproject(p);
    const back = project(ll);
    expect(back.x).toBeCloseTo(p.x);
    expect(back.y).toBeCloseTo(p.y);
  });

  it('matches the world-pixel helpers', () => {
    const px = lonLatToMercatorPx(-42, 72, 4.5);
    const ll = mercatorPxToLonLat(px.x, px.y, 4.5);
    expect(ll.lon).toBeCloseTo(-42);
    expect(ll.lat).toBeCloseTo(72);
  });
});

describe('viewportRPBounds', () => {
  it('covers the unprojected viewport in RP metres', () => {
    const { unproject } = mercatorScreenCallbacks({ lon: -42, lat: 72 }, 4.5, 1000, 800);
    const bbox = viewportRPBounds(unproject, 1000, 800, 0);
    expect(bbox).not.toBeNull();
    expect(bbox!.maxX).toBeGreaterThan(bbox!.minX);
    expect(bbox!.maxY).toBeGreaterThan(bbox!.minY);
    // Greenland is in the western hemisphere: negative easting.
    expect(bbox!.minX).toBeLessThan(0);
  });

  it('pads by the requested fraction', () => {
    const { unproject } = mercatorScreenCallbacks({ lon: -42, lat: 72 }, 4.5, 1000, 800);
    const exact = viewportRPBounds(unproject, 1000, 800, 0)!;
    const padded = viewportRPBounds(unproject, 1000, 800, 0.1)!;
    expect(padded.maxX - padded.minX).toBeCloseTo((exact.maxX - exact.minX) * 1.2);
  });
});

describe('buildJacobian', () => {
  it('produces a finite, non-degenerate Jacobian for a Greenland view', () => {
    const { project, unproject } = mercatorScreenCallbacks({ lon: -42, lat: 72 }, 4.5, 1200, 800);
    const j = buildJacobian(unproject, project, 1200, 800);
    expect(j).not.toBeNull();
    expect(jacobianScale(j!.a)).toBeGreaterThan(0);
  });
});

describe('RP -> lon/lat -> mercator round trip', () => {
  // RP metres are the region's projected CRS; the shader draw needs normalized
  // web mercator [0,1]^2 (the mercator LUT), so check the whole chain against
  // MapLibre's own MercatorCoordinate.
  const samples = [
    { x: -300_000, y: -2_300_000 },
    { x: 0, y: 0 },
    { x: 450_000, y: 1_200_000 },
  ];

  async function maplibreMercator() {
    const mod = await import('maplibre-gl');
    return mod.default.MercatorCoordinate;
  }

  it('matches MapLibre MercatorCoordinate for EPSG:3413', async () => {
    const MercatorCoordinate = await maplibreMercator();
    const crs = createCrs(3413);
    for (const rp of samples) {
      const { lon, lat } = fromRP(rp.x, rp.y, crs);
      const ml = MercatorCoordinate.fromLngLat([lon, lat]);
      const px = lonLatToMercatorPx(lon, lat, 0);
      // MercatorCoordinate is normalized [0,1]^2; the pixel helper uses a
      // 512 px world at zoom 0.
      expect(px.x / 512).toBeCloseTo(ml.x, 6);
      expect(px.y / 512).toBeCloseTo(ml.y, 6);
    }
  });

  it('matches MapLibre MercatorCoordinate for a UTM region (EPSG:32610)', async () => {
    const MercatorCoordinate = await maplibreMercator();
    const crs = createCrs(32610);
    for (const rp of samples) {
      const { lon, lat } = fromRP(rp.x, rp.y, crs);
      const ml = MercatorCoordinate.fromLngLat([lon, lat]);
      const px = lonLatToMercatorPx(lon, lat, 0);
      expect(px.x / 512).toBeCloseTo(ml.x, 6);
      expect(px.y / 512).toBeCloseTo(ml.y, 6);
    }
  });

  it('round trips RP -> lon/lat -> RP', () => {
    const crs = createCrs(3413);
    for (const rp of samples) {
      const { lon, lat } = fromRP(rp.x, rp.y, crs);
      const back = toRP(lon, lat, crs);
      expect(back.x).toBeCloseTo(rp.x, 3);
      expect(back.y).toBeCloseTo(rp.y, 3);
    }
  });
});
