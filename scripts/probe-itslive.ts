/**
 * ITS_LIVE probe: opens the real remote vx/vy COGs over HTTP range requests
 * and reports what was actually read. This is a network test (S3 must be
 * reachable) and is not part of `npm test`.
 *
 * Prints:
 *   - IFD count, full grid, CRS, NoData for vx and vy
 *   - a 64x64 window read at overview level 2 (forced)
 *   - min/max velocity with NoData excluded
 *   - bytes fetched and request count for that window
 */

import { ITSLIVE_GREENLAND } from '../src/data/itslive/catalog';
import { RemoteCog } from '../src/data/itslive/cog-reader';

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

async function probeComponent(label: 'vx' | 'vy'): Promise<void> {
  const url = ITSLIVE_GREENLAND.components[label];
  const cog = await RemoteCog.open(url);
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
  // A window in the north-east interior of the grid, read at a forced
  // overview level so this exercises overview tile addressing.
  const level = info.levels[PROBE_LEVEL]!;
  const scale = info.width / level.width;
  const winWidth = Math.min(info.width, Math.round(1024 * scale));
  const winHeight = Math.min(info.height, Math.round(1024 * scale));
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

async function main(): Promise<void> {
  console.log(`ITS_LIVE probe - dataset ${ITSLIVE_GREENLAND.id}`);
  console.log(`CRS EPSG:${ITSLIVE_GREENLAND.crs.epsg} (${ITSLIVE_GREENLAND.crs.name})`);
  await probeComponent('vx');
  await probeComponent('vy');
}

main().catch((err) => {
  // Rethrowing keeps the exit code non-zero without needing Node typings.
  console.error(err);
  throw err;
});
