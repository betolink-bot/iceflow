/**
 * Time-series reader: one Zarr v3 ITS_LIVE datacube -> one point's velocity
 * time series.
 *
 * Every cube is a Zarr v3 group on public S3 with:
 *   x, y          512-element float64 axes (one ~61 km tile in the cube CRS)
 *   v             [time, y, x] int16 velocity magnitude, m/yr, missing -32767
 *   date_center   [time] int64, "nanoseconds since 1970-01-01" (units-driven)
 *   date_dt       [time] float32, days between the two acquisitions
 *   satellite_img1 [time] fixed-length strings, e.g. "2A" (not every cube has it)
 *
 * Only the metadata, the two axes, the 1D date/satellite vectors and ONE v
 * column are fetched (HTTP Range requests through zarrita's FetchStore): a
 * whole cube is tens of GB, a single time series is a few hundred KB.
 *
 * The per-observation velocity error (`v_error`, same layout as v) is NOT
 * read: it would be a second data column per request, and the speed chart is
 * the deliverable. The returned observations carry `days` (date_dt) so a
 * consumer can still weigh short vs long acquisition pairs.
 *
 * Zarr v3 string data types (`fixed_length_utf32`, ...) are not understood by
 * zarrita 0.7's dtype parser; they only appear on metadata the reader does not
 * need, but the store wrapper normalizes them anyway (same shim as mappin) so
 * opening the group never fails on an unrelated variable.
 */

import * as zarr from 'zarrita';

/** Typed error codes for the reader. */
export type TimeseriesErrorCode =
  /** The cube (or a needed array) does not exist / is not readable as Zarr v3. */
  | 'cube-unavailable'
  /** x/y/time arrays exist but have an unexpected shape or dtype. */
  | 'invalid-cube'
  /** date_center units are not a supported time unit. */
  | 'invalid-units'
  /** Network / HTTP failure while reading. */
  | 'fetch-failed'
  /** The point is outside the cube's x/y grid (no nearest cell). */
  | 'outside-grid';

export class TimeseriesError extends Error {
  readonly code: TimeseriesErrorCode;
  readonly url?: string;
  readonly cause?: unknown;

  constructor(code: TimeseriesErrorCode, message: string, url?: string, cause?: unknown) {
    super(message);
    this.name = 'TimeseriesError';
    this.code = code;
    this.url = url;
    this.cause = cause;
  }
}

export function isTimeseriesError(err: unknown): err is TimeseriesError {
  return err instanceof TimeseriesError;
}

/** Nearest cell in the cube grid and its centre coordinates. */
export interface NearestCell {
  xIndex: number;
  yIndex: number;
  /** Grid coordinate at that index (metres in the cube CRS). */
  x: number;
  y: number;
}

/** Speed at one date for one cell. */
export interface SpeedObservation {
  /** Pair centre date (UTC day precision is enough for the chart). */
  date: Date;
  /** Velocity magnitude, metres/year. */
  speed: number;
  /** Acquisition separation in days (date_dt). */
  days: number;
  /** Index in the cube's time axis (so the raw row can be inspected). */
  timeIndex: number;
  /**
   * Satellite that acquired image 1, as a display name ("Sentinel 2",
   * "Landsat 8", or "code XYZ" for an unknown code). Empty string when the
   * cube has no satellite_img1 array.
   */
  satellite: string;
}

/** One point's time series, plus what was read to get it. */
export interface Timeseries {
  /** Public Zarr root URL of the cube. */
  url: string;
  /** EPSG of the cube grid. */
  epsg: number;
  cell: NearestCell;
  /** Valid observations only (missing values skipped), sorted by date. */
  observations: SpeedObservation[];
  /** Number of time steps in the cube (valid or not). */
  totalTimeSteps: number;
  /** Speed units, from the v attributes (normally "meter/year"). */
  units: string;
}

// --- Zarr store --------------------------------------------------------------

type Store = InstanceType<typeof zarr.FetchStore>;

/** Zarr v3 data_type object shape (only what the shim inspects). */
interface V3DataType {
  name?: string;
  configuration?: { length_bytes?: number };
}

/**
 * Map Zarr v3 string data types onto the v2-style dtypes zarrita parses.
 * Anything else (numbers, bools) is returned unchanged.
 */
export function normalizeDataType(dataType: unknown): unknown {
  if (!dataType || typeof dataType !== 'object') return dataType;
  const dt = dataType as V3DataType;
  if (dt.name === 'fixed_length_utf32') return `v2:U${(dt.configuration?.length_bytes ?? 0) / 4}`;
  if (dt.name === 'fixed_length_utf8') return `v2:S${dt.configuration?.length_bytes ?? 0}`;
  if (dt.name === 'variable_length_utf8' || dt.name === 'variable_length_bytes') return 'string';
  return dataType;
}

/**
 * Create a zarrita store for a cube URL, with the dtype shim on `zarr.json`
 * responses. Exported for the probe/tests; the reader builds one per cube.
 */
export function createCubeStore(url: string): Store {
  const root = url.endsWith('/') ? url : `${url}/`;
  return new zarr.FetchStore(root, {
    fetch: async (request: Request) => {
      const response = await fetch(request);
      if (!response.ok || !request.url.endsWith('zarr.json')) return response;
      const metadata = (await response.clone().json()) as Record<string, unknown> & {
        data_type?: unknown;
      };
      const dataType = normalizeDataType(metadata.data_type);
      if (dataType === metadata.data_type) return response;
      metadata.data_type = dataType;
      return new Response(JSON.stringify(metadata), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
}

/** Wrap a zarrita failure in a TimeseriesError, keeping the cause. */
async function withCube<T>(url: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isTimeseriesError(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    // zarrita's NotFoundError / HTTP failures read as network problems here:
    // from the app's point of view the cube could not be read.
    throw new TimeseriesError('cube-unavailable', `Could not read ${url}: ${message}`, url, err);
  }
}

// --- indices -----------------------------------------------------------------

/**
 * Index of the element of a monotonic axis nearest to `value`.
 *
 * The datacube axes are x ascending (west -> east) and y descending
 * (north -> south); the search is direction-agnostic (it branches on the
 * direction of the axis), so either order works. Ties pick the lower index.
 * Returns null for an empty axis.
 */
export function nearestIndex(axis: ArrayLike<number>, value: number): number | null {
  const n = axis.length;
  if (n === 0) return null;
  const ascending = n < 2 || axis[n - 1]! >= axis[0]!;
  let lo = 0;
  let hi = n - 1;
  // Binary search for the first element not before `value` in axis order.
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ascending ? axis[mid]! < value : axis[mid]! > value) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return 0;
  return Math.abs(axis[lo]! - value) < Math.abs(axis[lo - 1]! - value) ? lo : lo - 1;
}

/** Nearest x/y cell for a point in cube CRS metres. */
export function nearestCell(
  xAxis: ArrayLike<number>,
  yAxis: ArrayLike<number>,
  x: number,
  y: number,
): NearestCell | null {
  const xIndex = nearestIndex(xAxis, x);
  const yIndex = nearestIndex(yAxis, y);
  if (xIndex === null || yIndex === null) return null;
  return { xIndex, yIndex, x: xAxis[xIndex]!, y: yAxis[yIndex]! };
}

// --- satellite ----------------------------------------------------------------

/**
 * satellite_img1 code -> short display name.
 *
 * The cube stores the satellite as a short string code (fixed-length UTF-32),
 * not an integer: Landsat is the platform number ("5", "7", "8", "9"), the
 * Sentinels are platform + letter ("1A", "2B", ...). The mapping was derived
 * from a live Greenland cube, whose sibling `mission_img1` codes are "L"
 * (Landsat) and "S" (Sentinel) and whose `sensor_img1` codes are "C"/"E"/"T"
 * (Landsat instruments) and "MSI" (Sentinel 2); it matches what the ITS_LIVE
 * viewer (mappin) displays for the same codes. Unknown codes fall back to
 * "code <value>" so a new platform is visible, never silently mislabelled.
 */
const SATELLITE_NAMES: Readonly<Record<string, string>> = {
  '1A': 'Sentinel 1',
  '1B': 'Sentinel 1',
  '1C': 'Sentinel 1',
  '2A': 'Sentinel 2',
  '2B': 'Sentinel 2',
  '2C': 'Sentinel 2',
  '4': 'Landsat 4',
  '5': 'Landsat 5',
  '7': 'Landsat 7',
  '8': 'Landsat 8',
  '9': 'Landsat 9',
};

/**
 * Display name for one satellite_img1 code. Codes are trimmed (fixed-length
 * strings are space/NUL padded); "" means the cube has no satellite data and
 * maps to "".
 */
export function satelliteName(code: string): string {
  const clean = code.replace(/\0/g, '').trim();
  if (!clean) return '';
  return SATELLITE_NAMES[clean] ?? `code ${clean}`;
}

/** Read one string element of a zarrita string chunk (.get for the v3 classes). */
export function stringAt(data: unknown, index: number): string {
  const strings = data as { get?: (i: number) => string } & ArrayLike<string>;
  if (typeof strings.get === 'function') return String(strings.get(index));
  const value = strings[index];
  return value === undefined ? '' : String(value);
}

/** Units accepted on date_center, as nanoseconds per unit. */
const TIME_UNIT_NS: Record<string, number> = {
  nanosecond: 1,
  microsecond: 1e3,
  millisecond: 1e6,
  second: 1e9,
  minute: 60e9,
  hour: 3600e9,
  day: 86_400e9,
};

/** Parse "nanoseconds since 1970-01-01" -> unit key ('nanosecond'). */
export function parseTimeUnits(units: string | undefined): string | null {
  if (!units) return null;
  const match = /^\s*([a-z]+)/i.exec(units);
  if (!match) return null;
  // CF units are plural ("nanoseconds"); the table is keyed by the singular.
  const unit = match[1]!.toLowerCase().replace(/s$/, '');
  return TIME_UNIT_NS[unit] ? unit : null;
}

/**
 * Convert a date_center value in its declared units to a Date.
 *
 * Values are bigint (int64) or number; units are CF-style ("nanoseconds since
 * 1970-01-01"). The epoch is always 1970-01-01 in these cubes; anything else
 * is rejected rather than silently shifted. Throws TimeseriesError
 * 'invalid-units' for unsupported units.
 */
export function dateFromUnits(value: number | bigint, units: string | undefined): Date {
  const unit = parseTimeUnits(units);
  if (!unit) {
    throw new TimeseriesError('invalid-units', `Unsupported date units: ${units ?? '(none)'}`);
  }
  const epoch = /since\s+(\d{4}-\d{2}-\d{2})/i.exec(units ?? '')?.[1];
  if (epoch && epoch !== '1970-01-01') {
    throw new TimeseriesError('invalid-units', `Unsupported date epoch: ${epoch}`);
  }
  const ns = Number(value) * TIME_UNIT_NS[unit]!;
  return new Date(ns / 1e6);
}

// --- reader ------------------------------------------------------------------

/** Arrays the reader consults. */
interface CubeArrays {
  x: zarr.Array<zarr.DataType, Store>;
  y: zarr.Array<zarr.DataType, Store>;
  v: zarr.Array<zarr.DataType, Store>;
  dateCenter: zarr.Array<zarr.DataType, Store>;
  dateDt: zarr.Array<zarr.DataType, Store>;
  /** Optional: older cubes may not carry it. */
  satellite: zarr.Array<zarr.DataType, Store> | null;
}

async function openCube(store: Store): Promise<CubeArrays> {
  const root = zarr.root(store);
  // Pin v3: the cubes are Zarr v3 (zarr.json), and auto-detection would first
  // probe v2 metadata (.zarray/.zattrs) on every array, wasting requests.
  const [x, y, v, dateCenter, dateDt] = await Promise.all([
    zarr.open.v3(root.resolve('x'), { kind: 'array' }),
    zarr.open.v3(root.resolve('y'), { kind: 'array' }),
    zarr.open.v3(root.resolve('v'), { kind: 'array' }),
    zarr.open.v3(root.resolve('date_center'), { kind: 'array' }),
    zarr.open.v3(root.resolve('date_dt'), { kind: 'array' }),
  ]);
  // The satellite labels are a nice-to-have: a cube without the array still
  // yields a full time series.
  const satellite = await zarr
    .open.v3(root.resolve('satellite_img1'), { kind: 'array' })
    .catch(() => null);
  return { x, y, v, dateCenter, dateDt, satellite };
}

/** Numeric view of a zarrita chunk (bigint -> number, strings rejected). */
export function toNumbers(data: ArrayLike<number | bigint>): Float64Array {
  const out = new Float64Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = Number(data[i]);
  return out;
}

/** Missing value declared by the v attributes (default ITS_LIVE -32767). */
export function missingValue(v: { attrs: Record<string, unknown> }): number {
  const m = v.attrs.missing_value ?? v.attrs._FillValue;
  return typeof m === 'number' ? m : -32767;
}

/**
 * Read one point's time series from a cube.
 *
 * @param url Zarr root URL (from lookup.ts)
 * @param epsg CRS of the cube grid (from lookup.ts)
 * @param x,y clicked point in that CRS, metres
 */
export async function readTimeseries(
  url: string,
  epsg: number,
  x: number,
  y: number,
): Promise<Timeseries> {
  const store = createCubeStore(url);
  const cube = await withCube(url, () => openCube(store));

  return withCube(url, async () => {
    const xAxis = toNumbers((await zarr.get(cube.x)).data as ArrayLike<number | bigint>);
    const yAxis = toNumbers((await zarr.get(cube.y)).data as ArrayLike<number | bigint>);
    const cell = nearestCell(xAxis, yAxis, x, y);
    if (!cell) {
      throw new TimeseriesError('outside-grid', `The cube at ${url} has no x/y axes`, url);
    }

    const [vColumn, dateCenter, dateDt, satellite] = await Promise.all([
      zarr.get(cube.v, [null, cell.yIndex, cell.xIndex]),
      zarr.get(cube.dateCenter),
      zarr.get(cube.dateDt),
      cube.satellite ? zarr.get(cube.satellite) : Promise.resolve(null),
    ]);
    const speeds = vColumn.data as ArrayLike<number | bigint>;
    const dates = dateCenter.data as ArrayLike<number | bigint>;
    const deltas = dateDt.data as ArrayLike<number | bigint>;
    if (speeds.length !== dates.length || dates.length !== deltas.length) {
      throw new TimeseriesError(
        'invalid-cube',
        `Inconsistent time axes in ${url}: v=${speeds.length}, date_center=${dates.length}, date_dt=${deltas.length}`,
        url,
      );
    }

    const missing = missingValue(cube.v);
    const units = typeof cube.v.attrs.units === 'string' ? cube.v.attrs.units : 'meter/year';
    const dateUnits = cube.dateCenter.attrs.units as string | undefined;
    // Fail before the loop for an unsupported unit, even if every value is missing.
    parseTimeUnits(dateUnits);

    const observations: SpeedObservation[] = [];
    for (let i = 0; i < speeds.length; i++) {
      const speed = Number(speeds[i]);
      if (!Number.isFinite(speed) || speed === missing) continue;
      observations.push({
        date: dateFromUnits(dates[i]!, dateUnits),
        speed,
        days: Number(deltas[i]),
        timeIndex: i,
        // satellite_img1 is indexed by time, like v: no extra dimension read.
        satellite: satellite ? satelliteName(stringAt(satellite.data, i)) : '',
      });
    }
    // One point can appear in several overlapping cubes; dates sort the chart
    // even when the cube's time axis is not chronological.
    observations.sort((a, b) => a.date.getTime() - b.date.getTime());

    return { url, epsg, cell, observations, totalTimeSteps: speeds.length, units };
  });
}
