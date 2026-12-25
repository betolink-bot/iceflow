/**
 * Annual composite reader: resolves a datacube's matching annual-composite
 * Zarr store, fetches the fitted annual velocity and seasonal terms for one
 * clicked point, and evaluates the ITS_LIVE seasonal sinusoid.
 *
 * Composite stores are public S3 Zarr v2 groups (`.zmetadata` / `.zarray`,
 * with blosc-compressed chunks), unlike the v3 datacubes, so they are opened
 * with zarrita's auto-detecting `zarr.open`. They hold:
 *   x, y      float64 axes (the composite's own 120 m grid)
 *   v         [time, y, x] float32 annual velocity, missing -32767
 *   v_amp     [y, x] uint16 seasonal amplitude, missing 32767
 *   v_phase   [y, x] uint16 day of maximum seasonal velocity, missing 32767
 *   time      [time] int64 days since 1970-01-01 (units-driven)
 *
 * URL derivation mirrors mappin's getCompositeUrl: regular datacubes map
 * directly onto composites/annual; time-series cubes have no matching
 * composite yet, so they fall back to the legacy 100 km composite tile that
 * covers the clicked marker. The composite's own x/y grid is used to pick the
 * nearest cell, which may differ from the cube grid.
 */

import * as zarr from 'zarrita';
import { createCrs } from '../crs';
import { DATACUBE_PROJ4 } from './lookup';
import { createCubeStore, dateFromUnits, nearestCell, toNumbers } from './reader';

/** A clicked lon/lat marker used to resolve legacy composite tiles. */
export interface LonLat {
  lon: number;
  lat: number;
}

/** Annual composite values at one cell. */
export interface CompositeData {
  /** Resolved public Zarr URL of the composite. */
  url: string;
  /** Valid annual velocities (m/yr), oldest first. */
  v: number[];
  /** Dates of the valid annual velocities, oldest first. */
  time: Date[];
  /** Seasonal amplitude (m/yr); NaN when the fill value (32767) is stored. */
  vAmp: number;
  /** Day of year of maximum seasonal velocity; NaN for fill (32767). */
  vPhase: number;
  /** Nearest cell in the composite's own grid. */
  cell: { xIndex: number; yIndex: number; x: number; y: number };
}

/** Dense annual-composite series ready for the chart (points only). */
export interface AnnualSeries {
  annualDates: Date[];
  annualV: number[];
  fittedDates: Date[];
  fittedV: number[];
}

/** Typed errors for composite lookup / reads. */
export type CompositeErrorCode = 'no-url' | 'unavailable' | 'invalid-units';

export class CompositeError extends Error {
  readonly code: CompositeErrorCode;
  readonly url?: string;
  readonly cause?: unknown;

  constructor(code: CompositeErrorCode, message: string, url?: string, cause?: unknown) {
    super(message);
    this.name = 'CompositeError';
    this.code = code;
    this.url = url;
    this.cause = cause;
  }
}

export function isCompositeError(err: unknown): err is CompositeError {
  return err instanceof CompositeError;
}

const LEGACY_COMPOSITE_VERSION = 'v2-updated-september2025';
const LEGACY_COMPOSITE_TILE_SIZE = 100_000;
const COMPOSITE_ROOT = 'https://its-live-data.s3.amazonaws.com/composites/annual/';

/** ITS_LIVE fill values: v stores -32767, v_amp / v_phase store 32767. */
const V_FILL_VALUE = -32767;
const V_AMP_PHASE_FILL_VALUE = 32767;

/** 10-degree region key from a tile-centre lon/lat, e.g. N60W040. */
export function regionFromLonLat(lon: number, lat: number): string {
  const latBand = Math.floor(Math.abs(lat) / 10) * 10;
  const lonBand = Math.floor(Math.abs(lon) / 10) * 10;
  const latPart = `${lat >= 0 ? 'N' : 'S'}${String(latBand).padStart(2, '0')}`;
  const lonPart = `${lon >= 0 ? 'E' : 'W'}${String(lonBand).padStart(3, '0')}`;
  return `${latPart}${lonPart}`;
}

function getLegacyCompositeUrl(zarrUrl: string, marker: LonLat): string {
  const epsgMatch = /_EPSG(\d+)_/.exec(zarrUrl);
  if (!epsgMatch) return '';
  const epsg = Number(epsgMatch[1]);
  const def = DATACUBE_PROJ4[epsg];
  if (!def) return '';
  let crs: ReturnType<typeof createCrs>;
  try {
    crs = createCrs(epsg, def);
  } catch {
    return '';
  }

  let projected: { x: number; y: number };
  try {
    projected = crs.forward(marker.lon, marker.lat);
  } catch {
    return '';
  }

  const tileX =
    Math.floor(projected.x / LEGACY_COMPOSITE_TILE_SIZE) * LEGACY_COMPOSITE_TILE_SIZE +
    LEGACY_COMPOSITE_TILE_SIZE / 2;
  const tileY =
    Math.floor(projected.y / LEGACY_COMPOSITE_TILE_SIZE) * LEGACY_COMPOSITE_TILE_SIZE +
    LEGACY_COMPOSITE_TILE_SIZE / 2;

  let tileCenterLonLat: LonLat;
  try {
    tileCenterLonLat = crs.inverse(tileX, tileY);
  } catch {
    return '';
  }

  const region = regionFromLonLat(tileCenterLonLat.lon, tileCenterLonLat.lat);
  return (
    `${COMPOSITE_ROOT}${LEGACY_COMPOSITE_VERSION}/${region}/` +
    `ITS_LIVE_velocity_EPSG${epsg}_120m_X${tileX}_Y${tileY}.zarr`
  );
}

/**
 * Derives the annual composite Zarr URL from a datacube Zarr URL.
 *
 * Regular cubes map directly: datacubes/ -> composites/annual/, the October
 * 2024 cubes onto v2-updated-september2025, ITS_LIVE_vel_ -> ITS_LIVE_velocity_
 * and G0120 -> 120m. Time-series cubes use the legacy 100 km composite tile
 * covering the clicked marker (the tile is resolved from its centre lon/lat).
 */
export function getCompositeUrl(zarrUrl: string, marker?: LonLat): string {
  if (zarrUrl.includes('/datacubes/timeseries/')) {
    return marker ? getLegacyCompositeUrl(zarrUrl, marker) : '';
  }
  return zarrUrl
    .replace('datacubes/', 'composites/annual/')
    .replace('v2-updated-october2024', LEGACY_COMPOSITE_VERSION)
    .replace('ITS_LIVE_vel_', 'ITS_LIVE_velocity_')
    .replace('G0120', '120m');
}

/** Number from a zarrita scalar result (bare number/bigint or length-1 chunk). */
function scalarNumber(result: unknown): number {
  if (typeof result === 'number' || typeof result === 'bigint') return Number(result);
  if (result && typeof result === 'object' && 'data' in result) {
    const data = (result as { data: unknown }).data;
    if (typeof data === 'number' || typeof data === 'bigint') return Number(data);
    if (data && typeof (data as ArrayLike<unknown>).length === 'number') {
      return Number((data as ArrayLike<unknown>)[0]);
    }
  }
  return NaN;
}

/**
 * Fetch annual composite data for one cube and clicked lon/lat marker.
 * Uses the composite's own x/y grids to find the nearest cell. Throws a
 * `CompositeError` when the URL cannot be resolved or the store cannot be read.
 */
export async function getCompositeData(cubeUrl: string, marker: LonLat): Promise<CompositeData> {
  const compositeUrl = getCompositeUrl(cubeUrl, marker);
  if (!compositeUrl) {
    throw new CompositeError(
      'no-url',
      `No annual composite URL could be derived from ${cubeUrl}`,
    );
  }
  const epsgMatch = /_EPSG(\d+)_/.exec(cubeUrl);
  const epsg = epsgMatch ? Number(epsgMatch[1]) : NaN;
  const def = DATACUBE_PROJ4[epsg];
  if (!Number.isFinite(epsg) || !def) {
    throw new CompositeError(
      'no-url',
      `No projection definition for cube EPSG in ${cubeUrl}`,
      compositeUrl,
    );
  }

  let projected: { x: number; y: number };
  try {
    projected = createCrs(epsg, def).forward(marker.lon, marker.lat);
  } catch (err) {
    throw new CompositeError(
      'unavailable',
      `Could not project the marker into EPSG:${epsg}`,
      compositeUrl,
      err,
    );
  }

  try {
    const store = createCubeStore(compositeUrl);
    const root = zarr.root(store);
    const [xArr, yArr, vArr, vAmpArr, vPhaseArr, timeArr] = await Promise.all([
      zarr.open(root.resolve('x'), { kind: 'array' }),
      zarr.open(root.resolve('y'), { kind: 'array' }),
      zarr.open(root.resolve('v'), { kind: 'array' }),
      zarr.open(root.resolve('v_amp'), { kind: 'array' }),
      zarr.open(root.resolve('v_phase'), { kind: 'array' }),
      zarr.open(root.resolve('time'), { kind: 'array' }),
    ]);

    const [xRaw, yRaw] = await Promise.all([zarr.get(xArr), zarr.get(yArr)]);
    const xAxis = toNumbers(xRaw.data as ArrayLike<number | bigint>);
    const yAxis = toNumbers(yRaw.data as ArrayLike<number | bigint>);
    const cell = nearestCell(xAxis, yAxis, projected.x, projected.y);
    if (!cell) {
      throw new CompositeError(
        'unavailable',
        `Annual composite ${compositeUrl} has no x/y axes`,
        compositeUrl,
      );
    }

    const [vChunk, vAmpRaw, vPhaseRaw, timeChunk] = await Promise.all([
      zarr.get(vArr, [null, cell.yIndex, cell.xIndex]),
      zarr.get(vAmpArr, [cell.yIndex, cell.xIndex]),
      zarr.get(vPhaseArr, [cell.yIndex, cell.xIndex]),
      zarr.get(timeArr),
    ]);
    const speeds = vChunk.data as ArrayLike<number | bigint>;
    const timeData = timeChunk.data as ArrayLike<number | bigint>;
    if (speeds.length !== timeData.length) {
      throw new CompositeError(
        'unavailable',
        `Inconsistent time axes in ${compositeUrl}: v=${speeds.length}, time=${timeData.length}`,
        compositeUrl,
      );
    }

    const vAmpNumber = scalarNumber(vAmpRaw);
    const vPhaseNumber = scalarNumber(vPhaseRaw);
    const vAmp = vAmpNumber === V_AMP_PHASE_FILL_VALUE ? NaN : vAmpNumber;
    const vPhase = vPhaseNumber === V_AMP_PHASE_FILL_VALUE ? NaN : vPhaseNumber;
    const timeUnits = timeArr.attrs.units as string | undefined;

    const v: number[] = [];
    const time: Date[] = [];
    for (let i = 0; i < speeds.length; i++) {
      const speed = Number(speeds[i]);
      if (!Number.isFinite(speed) || speed === V_FILL_VALUE) continue;
      try {
        time.push(dateFromUnits(timeData[i]!, timeUnits));
      } catch (err) {
        throw new CompositeError(
          'invalid-units',
          `Invalid composite time units: ${timeUnits ?? '(none)'}`,
          compositeUrl,
          err,
        );
      }
      v.push(speed);
    }

    return { url: compositeUrl, v, time, vAmp, vPhase, cell };
  } catch (err) {
    if (isCompositeError(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new CompositeError(
      'unavailable',
      `Could not read annual composite ${compositeUrl}: ${message}`,
      compositeUrl,
      err,
    );
  }
}

// --- seasonal fit -------------------------------------------------------------

/**
 * Converts a Date to a decimal year (e.g. 2020.5 for mid-2020). Uses UTC so
 * the fit does not shift with the browser's timezone.
 */
export function dateToDecimalYear(date: Date): number {
  const year = date.getUTCFullYear();
  const startOfYear = Date.UTC(year, 0, 1);
  const endOfYear = Date.UTC(year + 1, 0, 1);
  const elapsed = date.getTime() - startOfYear;
  return year + elapsed / (endOfYear - startOfYear);
}

/**
 * Evaluate the annual sinusoid: vAmp * sin(2*pi*(decimalYear + 0.25 -
 * vPhase/365.25)). Faithful TypeScript port of ITS_LIVE's MATLAB sineval.
 */
export function sineval(vAmp: number, vPhase: number, date: Date): number {
  const ph = 0.25 - vPhase / 365.25;
  const decimalYear = dateToDecimalYear(date);
  return vAmp * Math.sin((decimalYear + ph) * 2 * Math.PI);
}

/**
 * Linear interpolation with linear extrapolation outside the annual points,
 * matching mappin's fittedSeries / sineval.generateFittedTimeseries.
 */
function linearInterp(xs: number[], ys: number[], x: number): number {
  if (xs.length === 0 || ys.length === 0) return NaN;
  if (xs.length === 1) return ys[0]!;
  let i = 0;
  while (i < xs.length - 1 && xs[i + 1]! < x) i++;
  if (i >= xs.length - 1) i = xs.length - 2;
  if (i < 0) i = 0;
  const x0 = xs[i]!;
  const x1 = xs[i + 1]!;
  const y0 = ys[i]!;
  const y1 = ys[i + 1]!;
  const t = (x - x0) / (x1 - x0);
  return y0 + t * (y1 - y0);
}

/**
 * Interpolate annual velocities at `dates` and add the seasonal sinusoid.
 * NaN amplitude/phase adds no seasonal term (fill-value handling upstream).
 */
export function fittedSeries(
  annualV: number[],
  annualDates: Date[],
  vAmp: number,
  vPhase: number,
  dates: Date[],
): number[] {
  if (annualV.length === 0 || annualDates.length === 0) return [];
  const annualDecimalYears = annualDates.map(dateToDecimalYear);
  const hasSeasonal = Number.isFinite(vAmp) && Number.isFinite(vPhase);
  return dates.map((date) => {
    const interpV = linearInterp(annualDecimalYears, annualV, dateToDecimalYear(date));
    const seasonal = hasSeasonal ? sineval(vAmp, vPhase, date) : 0;
    return interpV + seasonal;
  });
}

/** Mid-year dates (July 1 UTC) for each composite time entry. */
export function midYearDates(time: readonly Date[]): Date[] {
  return time.map((d) => new Date(Date.UTC(d.getUTCFullYear(), 6, 1)));
}

/** Dense evenly spaced dates from start to end (inclusive). */
export function generateDenseDates(
  startDate: Date,
  endDate: Date,
  numPoints = 500,
): Date[] {
  if (numPoints <= 1) return [new Date(startDate.getTime())];
  const start = startDate.getTime();
  const end = endDate.getTime();
  const step = (end - start) / (numPoints - 1);
  return Array.from({ length: numPoints }, (_, i) => new Date(start + i * step));
}

/**
 * Build the annual-composite chart series from fetched composite data:
 * annual velocity points at mid-year dates plus a densely sampled fitted
 * seasonal curve (empty fitted series when amp/phase are fill values or there
 * are fewer than two annual points).
 */
export function buildAnnualSeries(data: CompositeData, numPoints = 500): AnnualSeries {
  const n = Math.min(data.v.length, data.time.length);
  const annualV = data.v.slice(0, n);
  const annualDates = midYearDates(data.time.slice(0, n));
  if (annualV.length < 2 || !Number.isFinite(data.vAmp) || !Number.isFinite(data.vPhase)) {
    return { annualDates, annualV, fittedDates: [], fittedV: [] };
  }

  const times = annualDates.map((d) => d.getTime());
  const start = new Date(Math.min(...times));
  start.setUTCMonth(start.getUTCMonth() - 6);
  const end = new Date(Math.max(...times));
  const fittedDates = generateDenseDates(start, end, numPoints);
  const fittedV = fittedSeries(annualV, annualDates, data.vAmp, data.vPhase, fittedDates);
  return { annualDates, annualV, fittedDates, fittedV };
}
