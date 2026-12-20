/**
 * ITS_LIVE probe: opens the real remote vx/vy COGs over HTTP range requests
 * and reports what was actually read. This is a network test (S3 must be
 * reachable) and is not part of `npm test`.
 *
 * Regions probed by default: RGI05A (Greenland) and RGI01A (Alaska / western
 * Canada-US) - two regions with different CRSs (EPSG:3413 vs a UTM zone), so
 * the probe also demonstrates that nothing assumes a single projection.
 *
 * Prints, per region and component:
 *   - IFD count, full grid, tile size, CRS/EPSG, NoData, sample format
 *   - origin/resolution and overview levels
 *   - a small window read at overview level 2: min/max velocity with NoData
 *     excluded, valid count, and bytes/requests used for that window
 * and per region:
 *   - the lon/lat extent derived from the COG's own CRS and grid geometry
 *   - whether vx and vy headers agree
 */

import { getRegion } from '../src/data/itslive/catalog';
import type { RegionDescriptor } from '../src/data/itslive/catalog';
import { RemoteCog } from '../src/data/itslive/cog-reader';
import type { CogInfo } from '../src/data/itslive/cog-reader';
import { createCrs } from '../src/data/crs';
import { gridLonLatBBox } from '../src/data/itslive/regions';
import type { GridGeometry } from '../src/data/projection';

/** RGI regions to probe. */
const PROBE_REGIONS = ['RGI05A', 'RGI01A'];
/** Overview level the probe demonstrates an overview read on. */
const PROBE_LEVEL = 2;
/** Output size of the probe window. */
const PROBE_SIZE = 64;

function fmt(n: number, digits = 2): string {
  return Number.isFinite(n) ? n.toFixed(digits) : String(n);
}

function minMax(data: Float32Array, noData: number): { min: number; max: number; valid: number } {
  let min = Infinity;
  let max = -Infinity;
  let valid = 0;
  for (const v of data) {
    if (!Number.isFinite(v) || v === noData) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    valid++;
  }
  return valid ? { min, max, valid } : { min: NaN, max: NaN, valid: 0 };
}

function gridOf(info: CogInfo): GridGeometry {
  return {
    originX: info.originX,
    originY: info.originY,
    resX: info.resX,
    resY: info.resY,
    width: info.width,
    height: info.height,
  };
}

async function probeComponent(cog: RemoteCog, label: 'vx' | 'vy'): Promise<void> {
  const { info } = cog;
  console.log(`\n[${label}] ${info.url}`);
  console.log(
    `  IFDs: ${info.levels.length}  grid: ${info.width} x ${info.height}  tile: ${info.tileWidth} x ${info.tileHeight}`,
  );
  console.log(
    `  CRS: EPSG:${info.epsg ?? '?'}  NoData: ${info.noData}  sampleFormat: ${info.sampleFormat}  bits: ${info.bitsPerSample}`,
  );
  console.log(
    `  origin: (${info.originX}, ${info.originY})  res: (${info.resX}, ${info.resY})`,
  );
  console.log(`  overviews: ${info.levels.map((l) => `${l.width}x${l.height}`).join(', ')}`);

  const before = { ...cog.stats };
  // A window in the centre of the grid, read at a forced overview level so
  // this exercises overview tile addressing.
  const level = info.levels[PROBE_LEVEL]!;
  const scale = info.width / level.width;
  const winWidth = Math.min(info.width, Math.round(512 * scale));
  const winHeight = Math.min(info.height, Math.round(512 * scale));
  const x = Math.max(0, Math.floor((info.width - winWidth) / 2));
  const y = Math.max(0, Math.floor((info.height - winHeight) / 2));
  const result = await cog.readWindow(
    { x, y, width: winWidth, height: winHeight },
    PROBE_SIZE,
    PROBE_SIZE,
    { level: PROBE_LEVEL },
  );
  const stats = minMax(result.data, info.noData);
  const bytes = cog.stats.bytesFetched - before.bytesFetched;
  const requests = cog.stats.requests - before.requests;
  console.log(
    `  read ${PROBE_SIZE}x${PROBE_SIZE} from level ${result.level} (IFD ${PROBE_LEVEL}), full-res window ${result.width}x${result.height} at (${result.x}, ${result.y})`,
  );
  console.log(
    `  velocity m/yr excluding NoData: min ${fmt(stats.min)}  max ${fmt(stats.max)}  valid ${stats.valid}/${PROBE_SIZE * PROBE_SIZE}`,
  );
  console.log(`  network: ${requests} request(s), ${bytes} bytes fetched`);
}

async function probeRegion(region: RegionDescriptor): Promise<void> {
  console.log(`\n================ ${region.id} - ${region.name} ================`);
  const vx = await RemoteCog.open(region.components.vx);
  const vy = await RemoteCog.open(region.components.vy);

  // Extent from the COG's own CRS + grid geometry (no assumption that the
  // region uses EPSG:3413 or any other fixed CRS).
  const info = vx.info;
  if (info.epsg === null) {
    console.log('  lon/lat extent: unavailable (COG declares no EPSG code)');
  } else {
    try {
      const crs = createCrs(info.epsg);
      const ext = gridLonLatBBox(crs, gridOf(info));
      console.log(`  CRS: EPSG:${crs.epsg} (${crs.name})`);
      console.log(
        `  lon/lat extent: lon ${fmt(ext.minLon, 2)} .. ${fmt(ext.maxLon, 2)}  lat ${fmt(ext.minLat, 2)} .. ${fmt(ext.maxLat, 2)}`,
      );
    } catch (err) {
      console.log(`  lon/lat extent unavailable for EPSG:${info.epsg}: ${String(err)}`);
    }
  }
  const sameGrid =
    vy.info.width === info.width &&
    vy.info.height === info.height &&
    vy.info.epsg === info.epsg &&
    vy.info.originX === info.originX &&
    vy.info.originY === info.originY &&
    vy.info.resX === info.resX &&
    vy.info.resY === info.resY;
  console.log(`  vx/vy headers agree: ${sameGrid ? 'yes' : 'NO'}`);

  await probeComponent(vx, 'vx');
  await probeComponent(vy, 'vy');
}

async function main(): Promise<void> {
  console.log(`ITS_LIVE probe - ${PROBE_REGIONS.join(', ')}`);
  for (const id of PROBE_REGIONS) {
    const region = getRegion(id);
    if (!region) throw new Error(`unknown region ${id}`);
    await probeRegion(region);
  }
}

main().catch((err) => {
  // Rethrowing keeps the exit code non-zero without needing Node typings.
  console.error(err);
  throw err;
});
