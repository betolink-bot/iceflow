/**
 * Time-series probe: clicks a real Greenland point through the same code the
 * modal uses (catalog lookup -> Zarr reads over HTTP Range requests) and
 * reports what was actually fetched. Network test: S3 must be reachable. Not
 * part of `npm test`.
 *
 * Default point: lat 69.2, lon -49.5 (Greenland ice sheet margin).
 * Override: npx tsx scripts/probe-timeseries.ts <lat> <lon>
 *
 * Prints: cube URL, nearest cell, number of observations, date range,
 * min/median/max speed, and the bytes/requests fetched (counted by wrapping
 * global fetch for the duration of the reads).
 */

import { findCubes } from '../src/data/timeseries/lookup';
import { isTimeseriesError, readTimeseries, TimeseriesError } from '../src/data/timeseries/reader';
import { buildAnnualSeries, getCompositeData } from '../src/data/timeseries/composite';
import { summarize } from '../src/ui/timeseries-modal';

const DEFAULT_LAT = 69.2;
const DEFAULT_LON = -49.5;

/**
 * fetch wrapper accounting: requests and response bytes. Bodies are counted
 * (a GET range answer is a few hundred KB); HEAD answers carry only headers,
 * so their Content-Length describes the whole shard and is NOT counted as
 * fetched bytes.
 */
interface FetchStats {
  requests: number;
  bytes: number;
}

/** Install a counting wrapper over global fetch; returns the stats + restore. */
function countFetches(): { stats: FetchStats; restore: () => void } {
  const original = globalThis.fetch;
  const stats: FetchStats = { requests: 0, bytes: 0 };
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const response = await original(request);
    stats.requests++;
    if (request.method !== 'HEAD') {
      const length = Number(response.headers.get('content-length') ?? 0);
      if (Number.isFinite(length)) stats.bytes += length;
    }
    return response;
  };
  return { stats, restore: () => (globalThis.fetch = original) };
}

async function main(): Promise<void> {
  const lat = Number(process.argv[2] ?? DEFAULT_LAT);
  const lon = Number(process.argv[3] ?? DEFAULT_LON);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    console.error(`usage: tsx scripts/probe-timeseries.ts [lat] [lon]`);
    process.exitCode = 2;
    return;
  }
  console.log(`point: lat ${lat}, lon ${lon}`);

  const matches = findCubes(lon, lat);
  console.log(`catalog matches: ${matches.length}`);
  for (const m of matches) {
    console.log(`  ${m.url} (EPSG:${m.epsg}, x=${m.x.toFixed(1)}, y=${m.y.toFixed(1)})`);
  }
  if (matches.length === 0) {
    console.log('No time-series cube covers this point.');
    return;
  }

  const { stats, restore } = countFetches();
  try {
    const results = [];
    for (const m of matches) {
      try {
        results.push(await readTimeseries(m.url, m.epsg, m.x, m.y));
      } catch (err) {
        const code = isTimeseriesError(err) ? err.code : 'error';
        console.log(`  read failed (${code}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    results.sort((a, b) => b.observations.length - a.observations.length);
    const ts = results[0];
    if (!ts) {
      throw new TimeseriesError('cube-unavailable', 'No cube could be read for this point');
    }
    const s = summarize(ts);
    console.log(`cube URL: ${ts.url}`);
    console.log(`nearest cell: x=${ts.cell.x} m, y=${ts.cell.y} m (x index ${ts.cell.xIndex}, y index ${ts.cell.yIndex}, EPSG:${ts.epsg})`);
    console.log(`observations: ${s.count} valid of ${ts.totalTimeSteps} time steps`);
    console.log(`date range: ${s.first?.toISOString().slice(0, 10) ?? '-'} to ${s.last?.toISOString().slice(0, 10) ?? '-'}`);
    console.log(`speed (m/yr): min ${s.min.toFixed(2)}, median ${s.median.toFixed(2)}, max ${s.max.toFixed(2)}`);
    // Satellite mix of the valid observations (from the 1D satellite_img1 read).
    const bySatellite = new Map<string, number>();
    for (const o of ts.observations) {
      const key = o.satellite || '(none)';
      bySatellite.set(key, (bySatellite.get(key) ?? 0) + 1);
    }
    console.log(
      `satellites: ${[...bySatellite.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name, n]) => `${name} ${n}`)
        .join(', ')}`,
    );

    // Annual composite for the same cube / clicked point (real S3 fetch).
    const composite = await getCompositeData(ts.url, { lon, lat });
    const vMin = composite.v.length ? Math.min(...composite.v) : NaN;
    const vMax = composite.v.length ? Math.max(...composite.v) : NaN;
    const amp = Number.isFinite(composite.vAmp) ? composite.vAmp.toFixed(2) : 'fill (32767)';
    const phase = Number.isFinite(composite.vPhase) ? composite.vPhase.toFixed(2) : 'fill (32767)';
    console.log(`composite URL: ${composite.url}`);
    console.log(
      `composite cell: x=${composite.cell.x} m, y=${composite.cell.y} m (index ${composite.cell.xIndex}, ${composite.cell.yIndex})`,
    );
    console.log(`composite annual observations: ${composite.v.length} valid`);
    console.log(
      `composite time range: ${composite.time[0]?.toISOString().slice(0, 10) ?? '-'} to ${composite.time[composite.time.length - 1]?.toISOString().slice(0, 10) ?? '-'}`,
    );
    console.log(
      `composite v (m/yr) range: ${Number.isFinite(vMin) ? vMin.toFixed(2) : '-'} to ${Number.isFinite(vMax) ? vMax.toFixed(2) : '-'}`,
    );
    console.log(`composite v_amp: ${amp} m/yr; v_phase: ${phase} day-of-year (both scalar at the cell)`);
    const annual = buildAnnualSeries(composite);
    console.log(`composite fitted samples: ${annual.fittedV.length}; annual points: ${annual.annualV.length}`);
    if (annual.fittedV.length) {
      const first = annual.fittedDates
        .slice(0, 5)
        .map((d, i) => `${d.toISOString().slice(0, 10)}=${annual.fittedV[i]!.toFixed(2)}`);
      console.log(`first fitted values (date=m/yr): ${first.join(', ')}`);
    }
    if (annual.annualV.length) {
      const firstAnnual = annual.annualDates
        .slice(0, 5)
        .map((d, i) => `${d.toISOString().slice(0, 4)}=${annual.annualV[i]!.toFixed(2)}`);
      console.log(`first annual values (year=m/yr): ${firstAnnual.join(', ')}`);
    }

    console.log(`fetched: ${stats.requests} requests, ${(stats.bytes / 1024).toFixed(1)} KiB of response bodies`);
  } finally {
    restore();
  }
}

void main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
