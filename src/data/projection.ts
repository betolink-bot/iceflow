/**
 * Explicit EPSG:3413 <-> EPSG:4326 projection math.
 *
 * EPSG:3413 ("WGS 84 / NSIDC Sea Ice Polar Stereographic North") is a north
 * polar stereographic projection on the WGS84 ellipsoid with:
 *   - standard parallel (latitude of true scale) lat_ts = 70 deg N
 *   - central meridian lon_0 = -45 deg
 *   - false easting / northing = 0
 *   - scale factor at the pole k0 = 1 (the lat_ts form sets k at the pole)
 *
 * Formulas (Snyder, USGS Professional Paper 1395, ellipsoidal polar aspect):
 *
 *   t(phi) = tan(pi/4 - phi/2) / ((1 - e sin phi) / (1 + e sin phi))^(e/2)
 *   m(phi) = cos phi / sqrt(1 - e^2 sin^2 phi)
 *   rho    = a * m(lat_ts) * t(phi) / t(lat_ts)      (north pole)
 *   x      = rho * sin(lon - lon_0)
 *   y      = -rho * cos(lon - lon_0)
 *
 * This is EPSG method 9829, "Polar Stereographic variant B". The map scale at
 * the pole implied by lat_ts = 70 is k0 = m_c * sqrt((1+e)^(1+e)(1-e)^(1-e))
 * / (2 t_c) ~= 0.9727.
 *
 * Pure math: shared by the app (no proj4 in the bundle) and the tests (which
 * cross-check against proj4 as a dev dependency).
 */

export interface LonLat {
  lon: number;
  lat: number;
}

export interface XY {
  x: number;
  y: number;
}

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** WGS84 ellipsoid. */
const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const E2 = WGS84_F * (2 - WGS84_F);
const E = Math.sqrt(E2);

const DEG = Math.PI / 180;
const LAT_TS = 70 * DEG;
const LON_0 = -45 * DEG;

/** t(phi), Snyder 15-9 / 21-33: tan(pi/4 - phi/2) / ((1 - e sin phi)/(1 + e sin phi))^(e/2). */
function tOfLat(latRad: number): number {
  const es = E * Math.sin(latRad);
  return Math.tan(Math.PI / 4 - latRad / 2) / Math.pow((1 - es) / (1 + es), E / 2);
}

/** m(phi), Snyder 14-15. */
function mOfLat(latRad: number): number {
  return Math.cos(latRad) / Math.sqrt(1 - E2 * Math.sin(latRad) ** 2);
}

const T_C = tOfLat(LAT_TS);
const M_C = mOfLat(LAT_TS);
/** Radius (metres) of the circle of true scale, i.e. the lat_ts parallel. */
const RHO_C = WGS84_A * M_C;
/** Map scale at the pole implied by lat_ts (variant B), ~0.9727 for 70 deg. */
const K0 =
  (M_C * Math.sqrt((1 + E) ** (1 + E) * (1 - E) ** (1 - E))) / (2 * T_C);

/**
 * Inverse of t(phi), Snyder 7-9: iterate the conformal latitude. Converges in
 * 2-4 iterations to ~1e-10 rad.
 */
function latFromT(t: number): number {
  let phi = Math.PI / 2 - 2 * Math.atan(t);
  for (let i = 0; i < 15; i++) {
    const con = E * Math.sin(phi);
    const dphi =
      Math.PI / 2 - 2 * Math.atan(t * Math.pow((1 - con) / (1 + con), E / 2)) - phi;
    phi += dphi;
    if (Math.abs(dphi) <= 1e-12) break;
  }
  return phi;
}

function normalizeLonDeg(lon: number): number {
  const l = (((lon + 180) % 360) + 360) % 360 - 180;
  return l === -180 && lon > 0 ? 180 : l;
}

/** EPSG:4326 (lon, lat in degrees) -> EPSG:3413 (x, y in metres). */
export function lonLatTo3413(lon: number, lat: number): XY {
  const t = tOfLat(lat * DEG);
  const rho = (RHO_C * t) / T_C;
  const theta = lon * DEG - LON_0;
  return { x: rho * Math.sin(theta), y: -rho * Math.cos(theta) };
}

/** EPSG:3413 (x, y in metres) -> EPSG:4326 (lon, lat in degrees). */
export function x3413ToLonLat(x: number, y: number): LonLat {
  const rho = Math.hypot(x, y);
  // At the pole rho = 0 and longitude is undefined; use lon_0.
  if (rho === 0) return { lon: LON_0 / DEG, lat: 90 };
  const t = (rho * T_C) / RHO_C;
  const lat = latFromT(t);
  const theta = Math.atan2(x, -y);
  return { lon: normalizeLonDeg((theta + LON_0) / DEG), lat: lat / DEG };
}

/**
 * Local Jacobian of the 3413 projection at a point: the 2x2 matrix
 * d(x,y)/d(lon,lat) in metres per degree, by central differences.
 */
export function jacobian3413At(
  lon: number,
  lat: number,
  hDeg = 1e-5,
): { dXdlon: number; dXdlat: number; dYdlon: number; dYdlat: number } {
  const px = lonLatTo3413(lon + hDeg, lat);
  const mx = lonLatTo3413(lon - hDeg, lat);
  const py = lonLatTo3413(lon, lat + hDeg);
  const my = lonLatTo3413(lon, lat - hDeg);
  return {
    dXdlon: (px.x - mx.x) / (2 * hDeg),
    dXdlat: (py.x - my.x) / (2 * hDeg),
    dYdlon: (px.y - mx.y) / (2 * hDeg),
    dYdlat: (py.y - my.y) / (2 * hDeg),
  };
}

/** Ground length of one degree of lon / lat (metres) on the 3413 plane. */
export function metresPerDegree3413(lat: number): { perLon: number; perLat: number } {
  const j = jacobian3413At(-45, lat);
  return {
    perLon: Math.hypot(j.dXdlon, j.dYdlon),
    perLat: Math.hypot(j.dXdlat, j.dYdlat),
  };
}

/** Grid geometry of a raster in a projected CRS. */
export interface GridGeometry {
  /** Upper-left corner in CRS units (easting, northing). */
  originX: number;
  originY: number;
  /** Pixel size in CRS units; resY is usually negative (north-up). */
  resX: number;
  resY: number;
  width: number;
  height: number;
}

/** A window of a raster in pixel space (integers). */
export interface RasterWindow {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Convert a CRS bbox to a pixel window of a grid (clamped to the grid). */
export function bboxToWindow(grid: GridGeometry, bbox: BBox): RasterWindow {
  const x0 = (bbox.minX - grid.originX) / grid.resX;
  const x1 = (bbox.maxX - grid.originX) / grid.resX;
  const y0 = (bbox.minY - grid.originY) / grid.resY;
  const y1 = (bbox.maxY - grid.originY) / grid.resY;
  const minX = Math.floor(Math.min(x0, x1));
  const maxX = Math.ceil(Math.max(x0, x1));
  const minY = Math.floor(Math.min(y0, y1));
  const maxY = Math.ceil(Math.max(y0, y1));
  const x = Math.max(0, minX);
  const y = Math.max(0, minY);
  return {
    x,
    y,
    width: Math.max(0, Math.min(grid.width, maxX) - x),
    height: Math.max(0, Math.min(grid.height, maxY) - y),
  };
}

/** CRS bbox of a pixel window. */
export function windowToBBox(grid: GridGeometry, win: RasterWindow): BBox {
  const x0 = grid.originX + win.x * grid.resX;
  const x1 = grid.originX + (win.x + win.width) * grid.resX;
  const y0 = grid.originY + win.y * grid.resY;
  const y1 = grid.originY + (win.y + win.height) * grid.resY;
  return {
    minX: Math.min(x0, x1),
    minY: Math.min(y0, y1),
    maxX: Math.max(x0, x1),
    maxY: Math.max(y0, y1),
  };
}

/** Intersection of two bboxes, or null when disjoint. */
export function intersectBBox(a: BBox, b: BBox): BBox | null {
  const minX = Math.max(a.minX, b.minX);
  const minY = Math.max(a.minY, b.minY);
  const maxX = Math.min(a.maxX, b.maxX);
  const maxY = Math.min(a.maxY, b.maxY);
  if (maxX <= minX || maxY <= minY) return null;
  return { minX, minY, maxX, maxY };
}

/** Web Mercator (EPSG:3857) helpers. */
export const EARTH_RADIUS_M = 6378137;

export function mercatorToLonLat(x: number, y: number): LonLat {
  const lon = (x / EARTH_RADIUS_M) * (180 / Math.PI);
  const lat = (2 * Math.atan(Math.exp(y / EARTH_RADIUS_M)) - Math.PI / 2) * (180 / Math.PI);
  return { lon, lat };
}

export function lonLatToMercator(lon: number, lat: number): XY {
  return {
    x: EARTH_RADIUS_M * lon * DEG,
    y: EARTH_RADIUS_M * Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2)),
  };
}

/** Exposed constants for tests / debugging. */
export const PROJECTION_CONSTANTS = { a: WGS84_A, e: E, e2: E2, latTs: 70, lon0: -45, k0: K0, rhoC: RHO_C, tC: T_C };
