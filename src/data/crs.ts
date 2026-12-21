/**
 * Generic CRS handling for ITS_LIVE region mosaics.
 *
 * Every RGI region COG declares its own CRS (EPSG code in the GeoKeys), and
 * they are not uniform: 3413 (NSIDC north polar stereographic), 3031 (Antarctic
 * polar stereographic), UTM north/south zones, and polar stereographic on
 * various meridians. Nothing may assume 3413.
 *
 * This module implements the projection families those codes use, matching
 * proj4 (the test suite cross-checks against it):
 *  - stereographic (polar and oblique aspects, Snyder formulas),
 *  - transverse mercator (UTM, Snyder 8-9 series).
 *
 * For any other EPSG code the caller must supply an explicit proj4 definition
 * string; `createCrs` parses that subset of proj4 syntax. An unknown code
 * without a definition is an error, never a silent 3413 assumption.
 */

export interface XY {
  x: number;
  y: number;
}

export interface LonLat {
  lon: number;
  lat: number;
}

interface Ellipsoid {
  a: number;
  e2: number;
}

const WGS84: Ellipsoid = { a: 6378137, e2: 0.0066943799901413165 };

const DEG = Math.PI / 180;

/** proj4-style definition of a CRS, restricted to what ITS_LIVE needs. */
export interface CrsDefinition {
  epsg: number;
  name: string;
  /** proj4 name: 'stere', 'utm', 'tmerc' or 'lcc'. */
  proj: 'stere' | 'utm' | 'tmerc' | 'lcc';
  ellipsoid?: Ellipsoid;
  /** For stere: latitude of origin / true scale, central meridian, k0. */
  lat0?: number;
  latTs?: number;
  lon0?: number;
  k0?: number;
  x0?: number;
  y0?: number;
  /** For utm: zone number and hemisphere. */
  zone?: number;
  south?: boolean;
  /** For lcc: standard parallels. */
  lat1?: number;
  lat2?: number;
}

/** A forward/inverse projection pair for one region CRS. */
export interface Crs {
  epsg: number;
  name: string;
  /** lon/lat degrees -> CRS metres. */
  forward(lon: number, lat: number): XY;
  /** CRS metres -> lon/lat degrees. */
  inverse(x: number, y: number): LonLat;
  /** Net rotation of the projection axes at a point (radians), if relevant. */
  definition: CrsDefinition;
}

// --- stereographic (Snyder 21-x) -----------------------------------------

interface StereParams {
  ell: Ellipsoid;
  lat0: number; // radians
  lon0: number; // radians
  k0: number;
  x0: number;
  y0: number;
}

function stereParams(def: CrsDefinition): StereParams {
  const ell = def.ellipsoid ?? WGS84;
  const latTs = (def.latTs ?? def.lat0 ?? 90) * DEG;
  const lat0 = (def.lat0 ?? def.latTs ?? 90) * DEG;
  // Polar aspect: k0 at the pole implied by lat_ts (variant B) unless given.
  let k0 = def.k0 ?? 1;
  if (def.k0 === undefined && def.latTs !== undefined) {
    const e = Math.sqrt(ell.e2);
    // Mirror the latitude for the south polar aspect (Snyder).
    const latTsN = latTs >= 0 ? latTs : -latTs;
    const sinN = Math.sin(latTsN);
    const t = Math.tan(Math.PI / 4 - latTsN / 2) / Math.pow((1 - e * sinN) / (1 + e * sinN), e / 2);
    const m = Math.cos(latTsN) / Math.sqrt(1 - ell.e2 * sinN * sinN);
    k0 = (m * Math.sqrt((1 + e) ** (1 + e) * (1 - e) ** (1 - e))) / (2 * t);
  }
  return { ell, lat0, lon0: (def.lon0 ?? 0) * DEG, k0, x0: def.x0 ?? 0, y0: def.y0 ?? 0 };
}

/** Conformal latitude chi for ellipsoid e. */
function conformalLat(phi: number, e: number): number {
  const es = e * Math.sin(phi);
  return 2 * Math.atan(Math.tan(Math.PI / 4 + phi / 2) * Math.pow((1 - es) / (1 + es), e / 2)) - Math.PI / 2;
}

function stereForward(p: StereParams, lonDeg: number, latDeg: number): XY {
  const { ell } = p;
  const e = Math.sqrt(ell.e2);
  const phi = latDeg * DEG;
  const lam = lonDeg * DEG - p.lon0;
  // Polar aspect (Snyder 21-33..21-34): the oblique formula degenerates at
  // the pole (m0 = cos(90 deg) = 0), so use the closed form.
  if (Math.abs(Math.abs(p.lat0) - Math.PI / 2) < 1e-9) {
    const north = p.lat0 > 0;
    // Snyder: south polar aspect = north formulas applied at -phi, -lambda,
    // -x, -y. The ellipsoid term must see the mirrored latitude too.
    const latN = north ? phi : -phi;
    const t = Math.tan(Math.PI / 4 - latN / 2) /
      Math.pow((1 - e * Math.sin(latN)) / (1 + e * Math.sin(latN)), e / 2);
    const rho = (2 * ell.a * p.k0 * t) /
      Math.sqrt((1 + e) ** (1 + e) * (1 - e) ** (1 - e));
    return {
      x: p.x0 + rho * Math.sin(lam),
      y: p.y0 + (north ? -rho * Math.cos(lam) : rho * Math.cos(lam)),
    };
  }
  // Oblique stereographic (Snyder 21-27..21-31).
  const chi = conformalLat(phi, e);
  const chi0 = conformalLat(p.lat0, e);
  const m0 = Math.cos(p.lat0) / Math.sqrt(1 - ell.e2 * Math.sin(p.lat0) ** 2);
  const A = 2 * ell.a * p.k0 * m0;
  const cosc = Math.sin(chi0) * Math.sin(chi) + Math.cos(chi0) * Math.cos(chi) * Math.cos(lam);
  const denom = 1 + cosc;
  const k = A / denom;
  const x = p.x0 + k * Math.cos(chi) * Math.sin(lam);
  const y = p.y0 + k * (Math.cos(chi0) * Math.sin(chi) - Math.sin(chi0) * Math.cos(chi) * Math.cos(lam));
  return { x, y };
}

function stereInverse(p: StereParams, x: number, y: number): LonLat {
  const { ell } = p;
  const e = Math.sqrt(ell.e2);
  const dx = x - p.x0;
  const dy = y - p.y0;
  const rho = Math.hypot(dx, dy);
  if (rho === 0) return { lon: p.lon0 / DEG, lat: p.lat0 / DEG };
  // Polar aspect (Snyder 21-35..21-39).
  if (Math.abs(Math.abs(p.lat0) - Math.PI / 2) < 1e-9) {
    const north = p.lat0 > 0;
    const t = (rho * Math.sqrt((1 + e) ** (1 + e) * (1 - e) ** (1 - e))) / (2 * ell.a * p.k0);
    const theta = Math.atan2(dx, north ? -dy : dy);
    const lat = latFromT(t, e);
    return { lon: ((p.lon0 + theta) / DEG + 540) % 360 - 180, lat: (north ? lat : -lat) / DEG };
  }
  // Oblique aspect.
  const chi0 = conformalLat(p.lat0, e);
  const m0 = Math.cos(p.lat0) / Math.sqrt(1 - ell.e2 * Math.sin(p.lat0) ** 2);
  const A = 2 * ell.a * p.k0 * m0;
  const c = 2 * Math.atan(rho / A);
  const sinc = Math.sin(c);
  const cosc = Math.cos(c);
  const chi = Math.asin(cosc * Math.sin(chi0) + (dy * sinc * Math.cos(chi0)) / rho);
  const lam = Math.atan2(dx * sinc, rho * Math.cos(chi0) * cosc - dy * Math.sin(chi0) * sinc);
  const phi = latFromChi(chi, e);
  return { lon: ((p.lon0 + lam) / DEG + 540) % 360 - 180, lat: phi / DEG };
}

/** Inverse conformal latitude (Snyder 3-5, iteration). */
function latFromChi(chi: number, e: number): number {
  let phi = chi;
  for (let i = 0; i < 10; i++) {
    const es = e * Math.sin(phi);
    const next = 2 * Math.atan(Math.tan(Math.PI / 4 + chi / 2) * Math.pow((1 + es) / (1 - es), e / 2)) - Math.PI / 2;
    if (Math.abs(next - phi) < 1e-12) return next;
    phi = next;
  }
  return phi;
}

/** Inverse of t(phi) (Snyder 7-9, iteration): t -> latitude radians. */
function latFromT(t: number, e: number): number {
  let phi = Math.PI / 2 - 2 * Math.atan(t);
  for (let i = 0; i < 15; i++) {
    const con = e * Math.sin(phi);
    const dphi = Math.PI / 2 - 2 * Math.atan(t * Math.pow((1 - con) / (1 + con), e / 2)) - phi;
    phi += dphi;
    if (Math.abs(dphi) <= 1e-12) break;
  }
  return phi;
}

// --- transverse mercator / UTM (Snyder 8-9) -------------------------------

interface TmParams {
  ell: Ellipsoid;
  lon0: number; // radians
  k0: number;
  x0: number;
  y0: number;
}

function tmParamsForUtm(def: CrsDefinition): TmParams {
  const ell = def.ellipsoid ?? WGS84;
  const zone = def.zone ?? 1;
  return {
    ell,
    lon0: ((zone - 1) * 6 - 180 + 3) * DEG,
    k0: def.k0 ?? 0.9996,
    x0: def.x0 ?? 500000,
    y0: def.y0 ?? (def.south ? 10_000_000 : 0),
  };
}

function tmForward(p: TmParams, lonDeg: number, latDeg: number): XY {
  const { ell } = p;
  const e2 = ell.e2;
  const ep2 = e2 / (1 - e2);
  const phi = latDeg * DEG;
  const lam = lonDeg * DEG - p.lon0;
  const N = ell.a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
  const T = Math.tan(phi) ** 2;
  const C = ep2 * Math.cos(phi) ** 2;
  const A = Math.cos(phi) * lam;
  const M =
    ell.a *
    ((1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256) * phi -
      ((3 * e2) / 8 + (3 * e2 * e2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * phi) +
      ((15 * e2 * e2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * phi) -
      ((35 * e2 ** 3) / 3072) * Math.sin(6 * phi));
  const x =
    p.x0 +
    p.k0 * N * (A + ((1 - T + C) * A ** 3) / 6 + ((5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5) / 120);
  const y =
    p.y0 +
    p.k0 *
      (M +
        N * Math.tan(phi) * ((A * A) / 2 + ((5 - T + 9 * C + 4 * C * C) * A ** 4) / 24 +
          ((61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6) / 720));
  return { x, y };
}

function tmInverse(p: TmParams, x: number, y: number): LonLat {
  const { ell } = p;
  const e2 = ell.e2;
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const M = (y - p.y0) / p.k0;
  const mu = M / (ell.a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256));
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu);
  const ep2 = e2 / (1 - e2);
  const C1 = ep2 * Math.cos(phi1) ** 2;
  const T1 = Math.tan(phi1) ** 2;
  const N1 = ell.a / Math.sqrt(1 - e2 * Math.sin(phi1) ** 2);
  const R1 = (ell.a * (1 - e2)) / Math.pow(1 - e2 * Math.sin(phi1) ** 2, 1.5);
  const D = (x - p.x0) / (N1 * p.k0);
  const lat =
    phi1 -
    ((N1 * Math.tan(phi1)) / R1) *
      ((D * D) / 2 -
        ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4) / 24 +
        ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D ** 6) / 720);
  const lon =
    p.lon0 +
    (D -
      ((1 + 2 * T1 + C1) * D ** 3) / 6 +
      ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D ** 5) / 120) /
      Math.cos(phi1);
  return { lon: (lon / DEG + 540) % 360 - 180, lat: lat / DEG };
}

// --- lambert conformal conic (Snyder 15-1..15-11) --------------------------

interface LccParams {
  ell: Ellipsoid;
  lat0: number; // radians
  lat1: number; // radians
  lat2: number; // radians
  lon0: number; // radians
  x0: number;
  y0: number;
  n: number;
  F: number;
  rho0: number;
}

/** t(phi) helper shared by the conic series (Snyder 15-9). */
function lccT(phi: number, e: number): number {
  const es = e * Math.sin(phi);
  return Math.tan(Math.PI / 4 - phi / 2) / Math.pow((1 - es) / (1 + es), e / 2);
}

function lccParams(def: CrsDefinition): LccParams {
  const ell = def.ellipsoid ?? WGS84;
  const e = Math.sqrt(ell.e2);
  const lat0 = (def.lat0 ?? 0) * DEG;
  const lat1 = (def.lat1 ?? def.lat0 ?? 0) * DEG;
  const lat2 = (def.lat2 ?? def.lat1 ?? def.lat0 ?? 0) * DEG;
  const m = (phi: number) => Math.cos(phi) / Math.sqrt(1 - ell.e2 * Math.sin(phi) ** 2);
  const t1 = lccT(lat1, e);
  const t2 = lccT(lat2, e);
  const n =
    Math.abs(lat1 - lat2) < 1e-9
      ? Math.sin(lat1)
      : (Math.log(m(lat1)) - Math.log(m(lat2))) / (Math.log(t1) - Math.log(t2));
  const F = (m(lat1) / (n * Math.pow(t1, n)));
  const rho0 = ell.a * F * Math.pow(lccT(lat0, e), n);
  return { ell, lat0, lat1, lat2, lon0: (def.lon0 ?? 0) * DEG, x0: def.x0 ?? 0, y0: def.y0 ?? 0, n, F, rho0 };
}

function lccForward(p: LccParams, lonDeg: number, latDeg: number): XY {
  const e = Math.sqrt(p.ell.e2);
  const rho = p.ell.a * p.F * Math.pow(lccT(latDeg * DEG, e), p.n);
  const theta = p.n * (lonDeg * DEG - p.lon0);
  return { x: p.x0 + rho * Math.sin(theta), y: p.y0 + p.rho0 - rho * Math.cos(theta) };
}

function lccInverse(p: LccParams, x: number, y: number): LonLat {
  const e = Math.sqrt(p.ell.e2);
  const dx = x - p.x0;
  const dy = p.rho0 - (y - p.y0);
  const rho = Math.sign(p.n) * Math.hypot(dx, dy);
  if (rho === 0) return { lon: p.lon0 / DEG, lat: (p.n > 0 ? 90 : -90) };
  const theta = Math.atan2(dx, dy);
  const t = Math.pow(rho / (p.ell.a * p.F), 1 / p.n);
  return {
    lon: ((p.lon0 + theta / p.n) / DEG + 540) % 360 - 180,
    lat: latFromT(t, e) / DEG,
  };
}

// --- CRS table -------------------------------------------------------------

/**
 * Definitions for the EPSG codes ITS_LIVE regions actually use (probed from
 * the COG headers). Stereographic definitions follow the standard EPSG
 * parameter sets (lat_ts for polar aspects).
 */
export const KNOWN_CRS: Record<number, CrsDefinition> = {
  3413: {
    epsg: 3413,
    name: 'WGS 84 / NSIDC Sea Ice Polar Stereographic North',
    proj: 'stere',
    ellipsoid: WGS84,
    latTs: 70,
    lat0: 90,
    lon0: -45,
  },
  3031: {
    epsg: 3031,
    name: 'WGS 84 / Antarctic Polar Stereographic',
    proj: 'stere',
    ellipsoid: WGS84,
    latTs: -71,
    lat0: -90,
    lon0: 0,
  },
  32610: { epsg: 32610, name: 'WGS 84 / UTM zone 10N', proj: 'utm', ellipsoid: WGS84, zone: 10 },
  32645: { epsg: 32645, name: 'WGS 84 / UTM zone 45N', proj: 'utm', ellipsoid: WGS84, zone: 45 },
  32632: { epsg: 32632, name: 'WGS 84 / UTM zone 32N', proj: 'utm', ellipsoid: WGS84, zone: 32 },
  32638: { epsg: 32638, name: 'WGS 84 / UTM zone 38N', proj: 'utm', ellipsoid: WGS84, zone: 38 },
  // RGI14A's COG carries ProjectedCSTypeGeoKey 32767 ("user-defined") but its
  // GeoKeys spell out Asia_North_Lambert_Conformal_Conic: standard parallels
  // 15/65, origin 95E 30N. Treating 32767 as UTM zone 67S would put the region
  // in the Ross Sea and make it unselectable for its actual data.
  32767: {
    epsg: 32767,
    name: 'Asia North Lambert Conformal Conic',
    proj: 'lcc',
    ellipsoid: WGS84,
    lat0: 30,
    lat1: 15,
    lat2: 65,
    lon0: 95,
  },
  32718: { epsg: 32718, name: 'WGS 84 / UTM zone 18S', proj: 'utm', ellipsoid: WGS84, zone: 18, south: true },
  32759: { epsg: 32759, name: 'WGS 84 / UTM zone 59S', proj: 'utm', ellipsoid: WGS84, zone: 59, south: true },
};

const crsCache = new Map<string, Crs>();

/**
 * Build a CRS from an EPSG code (looking up KNOWN_CRS) plus optional proj4
 * definition override. Throws for unknown codes with no definition.
 */
export function createCrs(epsg: number, proj4Def?: string): Crs {
  const key = `${epsg}|${proj4Def ?? ''}`;
  const cached = crsCache.get(key);
  if (cached) return cached;
  let def = KNOWN_CRS[epsg];
  if (proj4Def) def = parseProj4(epsg, proj4Def, def);
  if (!def) {
    throw new Error(
      `Unsupported CRS EPSG:${epsg}: no built-in definition and no proj4 definition supplied`,
    );
  }
  const crs: Crs =
    def.proj === 'stere'
      ? (() => {
          const p = stereParams(def);
          return {
            epsg,
            name: def.name,
            forward: (lon, lat) => stereForward(p, lon, lat),
            inverse: (x, y) => stereInverse(p, x, y),
            definition: def,
          };
        })()
      : def.proj === 'lcc'
        ? (() => {
            const p = lccParams(def);
            return {
              epsg,
              name: def.name,
              forward: (lon, lat) => lccForward(p, lon, lat),
              inverse: (x, y) => lccInverse(p, x, y),
              definition: def,
            };
          })()
        : (() => {
            const p = tmParamsForUtm(def);
            return {
              epsg,
              name: def.name,
              forward: (lon, lat) => tmForward(p, lon, lat),
              inverse: (x, y) => tmInverse(p, x, y),
              definition: def,
            };
          })();
  crsCache.set(key, crs);
  return crs;
}

/** Parse the subset of proj4 syntax ITS_LIVE definitions need. */
export function parseProj4(epsg: number, def: string, base?: CrsDefinition): CrsDefinition {
  const params = new Map<string, string>();
  for (const part of def.trim().split(/\s+/)) {
    const [k, v] = part.split('=');
    if (k && v !== undefined) params.set(k.replace(/^\+/, ''), v);
  }
  const proj = params.get('proj');
  const a = params.get('a');
  const ell = a
    ? { a: Number(a), e2: Number(params.get('rf') ?? 0) > 0 ? (() => {
        const f = 1 / Number(params.get('rf'));
        return f * (2 - f);
      })() : Number(params.get('es') ?? params.get('e2') ?? WGS84.e2) }
    : (base?.ellipsoid ?? WGS84);
  const common = {
    epsg,
    name: params.get('title') ?? base?.name ?? `EPSG:${epsg}`,
    ellipsoid: ell,
    lon0: params.has('lon_0') ? Number(params.get('lon_0')) : base?.lon0,
    k0: params.has('k') ? Number(params.get('k')) : params.has('k_0') ? Number(params.get('k_0')) : base?.k0,
    x0: params.has('x_0') ? Number(params.get('x_0')) : base?.x0,
    y0: params.has('y_0') ? Number(params.get('y_0')) : base?.y0,
  };
  if (proj === 'stere') {
    return {
      ...common,
      proj: 'stere',
      lat0: params.has('lat_0') ? Number(params.get('lat_0')) : base?.lat0,
      latTs: params.has('lat_ts') ? Number(params.get('lat_ts')) : base?.latTs,
    };
  }
  if (proj === 'utm') {
    return {
      ...common,
      proj: 'utm',
      zone: params.has('zone') ? Number(params.get('zone')) : base?.zone,
      south: params.get('south') !== undefined || base?.south,
    };
  }
  if (proj === 'tmerc') {
    return { ...common, proj: 'tmerc' };
  }
  throw new Error(`Unsupported proj4 projection "${proj ?? '(none)'}" for EPSG:${epsg}`);
}
