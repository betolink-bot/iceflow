/**
 * Bridge between MapLibre's globe transform and the particle shaders.
 *
 * The particle canvas is a separate WebGL2 context, so it cannot use
 * MapLibre's own shader prelude directly: the app reads
 * `map.transform.getProjectionDataForCustomLayer(true)` every frame and
 * forwards the matrices/plane to the particle draw shader, which replicates
 * MapLibre's documented custom-layer recipe (`projectToSphere` +
 * `interpolateProjection`, see particles/shaders/common.glsl.ts).
 *
 * Everything here is pure (plain arrays in, plain arrays out) so the
 * uniform mapping can be unit tested without a MapLibre map.
 */

/** The subset of MapLibre's ProjectionData the particle shaders consume. */
export interface GlobeProjectionData {
  /** Globe (or mercator at low globeness) main matrix, column-major. */
  mainMatrix: number[];
  /** Mercator fallback matrix, column-major. */
  fallbackMatrix: number[];
  /** Horizon clipping plane (unit sphere space): xyz normal, w offset. */
  clippingPlane: [number, number, number, number];
  /** 0 = mercator, 1 = globe. */
  projectionTransition: number;
  /** Tile mercator mapping [x, y, scaleX, scaleY]; [0,0,1,1] for the whole world. */
  tileMercatorCoords: [number, number, number, number];
}

/**
 * Read the current projection data from a MapLibre map, or null when the
 * transform does not provide it (old MapLibre, no globe projection, error).
 */
export function readGlobeProjectionData(
  transform: {
    getProjectionDataForCustomLayer?: (applyGlobeMatrix: boolean) => {
      mainMatrix: ArrayLike<number>;
      fallbackMatrix: ArrayLike<number>;
      clippingPlane: ArrayLike<number>;
      projectionTransition: number;
      tileMercatorCoords: ArrayLike<number>;
    };
  } | null | undefined,
): GlobeProjectionData | null {
  if (!transform || typeof transform.getProjectionDataForCustomLayer !== 'function') {
    return null;
  }
  try {
    const d = transform.getProjectionDataForCustomLayer(true);
    const main = Array.from(d.mainMatrix);
    const fallback = Array.from(d.fallbackMatrix);
    const plane = Array.from(d.clippingPlane);
    const tile = Array.from(d.tileMercatorCoords);
    if (main.length !== 16 || fallback.length !== 16 || plane.length !== 4 || tile.length !== 4) {
      return null;
    }
    return {
      mainMatrix: main,
      fallbackMatrix: fallback,
      clippingPlane: [plane[0]!, plane[1]!, plane[2]!, plane[3]!],
      projectionTransition: d.projectionTransition,
      tileMercatorCoords: [tile[0]!, tile[1]!, tile[2]!, tile[3]!],
    };
  } catch {
    return null;
  }
}

/**
 * Is a point (unit sphere coordinates) on the visible side of the globe?
 * Mirrors MapLibre's `isSurfacePointVisible`:
 *   dot(p, plane.xyz) + plane.w >= 0
 */
export function spherePointVisible(
  p: readonly [number, number, number],
  plane: readonly [number, number, number, number],
): boolean {
  return p[0] * plane[0] + p[1] * plane[1] + p[2] * plane[2] + plane[3] >= 0;
}

/**
 * Globe position (unit sphere) of a web-mercator [0,1]^2 point, mirroring the
 * shader's `projectToSphere`. Used for CPU-side horizon culling tests.
 */
export function mercatorToSphere(
  merc: readonly [number, number],
  tile: readonly [number, number, number, number] = [0, 0, 1, 1],
): [number, number, number] {
  const PI = Math.PI;
  const mx = tile[0] + tile[2] * merc[0];
  const my = tile[1] + tile[3] * merc[1];
  const sx = mx * PI * 2 + PI;
  const sy = 2 * Math.atan(Math.exp(PI - my * PI * 2)) - PI * 0.5;
  const len = Math.cos(sy);
  return [Math.sin(sx) * len, Math.sin(sy), Math.cos(sx) * len];
}
