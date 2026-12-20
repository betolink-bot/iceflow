/**
 * Globe projection bridge tests.
 *
 * The helpers are pure, so they are tested without a MapLibre map: a fake
 * transform exercises the shape validation, and the sphere math is checked
 * against known lon/lat positions.
 */

import { describe, expect, it } from 'vitest';
import { mercatorToSphere, readGlobeProjectionData, spherePointVisible } from './globe';

const matrix = Array.from({ length: 16 }, (_, i) => i);

function fakeTransform(overrides: Record<string, unknown> = {}) {
  return {
    getProjectionDataForCustomLayer: () => ({
      mainMatrix: matrix,
      fallbackMatrix: matrix,
      clippingPlane: [0, 0, 1, 0],
      projectionTransition: 1,
      tileMercatorCoords: [0, 0, 1, 1],
      ...overrides,
    }),
  };
}

describe('readGlobeProjectionData', () => {
  it('returns null without a transform', () => {
    expect(readGlobeProjectionData(null)).toBeNull();
    expect(readGlobeProjectionData(undefined)).toBeNull();
  });

  it('returns null when the transform has no projection data method', () => {
    expect(readGlobeProjectionData({})).toBeNull();
  });

  it('copies the projection data into plain arrays', () => {
    const data = readGlobeProjectionData(fakeTransform());
    expect(data).not.toBeNull();
    expect(data!.mainMatrix).toEqual(matrix);
    expect(data!.fallbackMatrix).toEqual(matrix);
    expect(data!.clippingPlane).toEqual([0, 0, 1, 0]);
    expect(data!.projectionTransition).toBe(1);
    expect(data!.tileMercatorCoords).toEqual([0, 0, 1, 1]);
  });

  it('asks for the globe matrix', () => {
    let flag: boolean | undefined;
    readGlobeProjectionData({
      getProjectionDataForCustomLayer: (applyGlobeMatrix: boolean) => {
        flag = applyGlobeMatrix;
        return {
          mainMatrix: matrix,
          fallbackMatrix: matrix,
          clippingPlane: [0, 0, 1, 0],
          projectionTransition: 1,
          tileMercatorCoords: [0, 0, 1, 1],
        };
      },
    });
    expect(flag).toBe(true);
  });

  it('rejects wrong-sized matrices and planes', () => {
    expect(readGlobeProjectionData(fakeTransform({ mainMatrix: [1, 2, 3] }))).toBeNull();
    expect(readGlobeProjectionData(fakeTransform({ clippingPlane: [1, 2] }))).toBeNull();
    expect(readGlobeProjectionData(fakeTransform({ tileMercatorCoords: [0, 0] }))).toBeNull();
  });

  it('returns null when the transform throws', () => {
    expect(
      readGlobeProjectionData({
        getProjectionDataForCustomLayer: () => {
          throw new Error('no globe');
        },
      }),
    ).toBeNull();
  });
});

describe('mercatorToSphere', () => {
  it('maps the mercator centre to the front of the sphere', () => {
    const [x, y, z] = mercatorToSphere([0.5, 0.5]);
    expect(x).toBeCloseTo(0, 6);
    expect(y).toBeCloseTo(0, 6);
    expect(z).toBeCloseTo(1, 6);
  });

  it('maps mercator north to the top of the world', () => {
    // Web mercator y=0 is lat 85.05 (the standard clamp), not the pole.
    const [x, y, z] = mercatorToSphere([0.5, 0]);
    expect(x).toBeCloseTo(0, 6);
    expect(y).toBeCloseTo(Math.sin(Math.PI / 2 - 2 * Math.atan(Math.exp(-Math.PI))), 6);
    expect(z).toBeCloseTo(Math.cos(Math.PI / 2 - 2 * Math.atan(Math.exp(-Math.PI))), 6);
  });

  it('maps mercator south to the bottom of the world', () => {
    const [, y] = mercatorToSphere([0.5, 1]);
    expect(y).toBeCloseTo(-Math.sin(Math.PI / 2 - 2 * Math.atan(Math.exp(-Math.PI))), 6);
  });

  it('produces unit vectors', () => {
    for (const p of [
      [0, 0],
      [0.25, 0.1],
      [0.75, 0.9],
      [1, 0.5],
    ] as const) {
      const v = mercatorToSphere(p);
      expect(Math.hypot(...v)).toBeCloseTo(1, 6);
    }
  });

  it('honours tile mercator coords', () => {
    // A tile covering the right half of the world: mercator x 0.5 -> world 0.75.
    const a = mercatorToSphere([0.5, 0.5], [0.5, 0, 0.5, 1]);
    const b = mercatorToSphere([0.75, 0.5]);
    expect(a[0]).toBeCloseTo(b[0], 6);
    expect(a[1]).toBeCloseTo(b[1], 6);
    expect(a[2]).toBeCloseTo(b[2], 6);
  });
});

describe('spherePointVisible', () => {
  it('accepts points on the camera side of the horizon', () => {
    expect(spherePointVisible([0, 0, 1], [0, 0, 1, 0.2])).toBe(true);
  });

  it('rejects points behind the horizon', () => {
    expect(spherePointVisible([0, 0, -1], [0, 0, 1, 0.2])).toBe(false);
  });

  it('is inclusive at the horizon', () => {
    expect(spherePointVisible([0, 0, 1], [0, 0, 1, -1])).toBe(true);
  });
});
