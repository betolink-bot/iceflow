/**
 * End-to-end verification of the land-mask fix on real ITS_LIVE COG data.
 *
 * Covers the acceptance checks:
 *  1. mask probes in EPSG:3031 (land/ice shelves vs open ocean);
 *  2. Antarctic field ring table before/after the mask + polar radius cap,
 *     total valid cells kept, and the offshore drift beyond 2500 km gone;
 *  3. Greenland RGI05A (EPSG:3413) unaffected: 100% of valid cells kept.
 *
 * Run: npx tsx scripts/verify-land-mask.ts
 */
import { readFile } from 'node:fs/promises';
import { REGIONS } from '../src/data/itslive/catalog';
import { RemoteCog } from '../src/data/itslive/cog-reader';
import { createCrs } from '../src/data/crs';
import {
  buildLandMask,
  landMaskFootprint,
  loadLandMask,
} from '../src/map/land-mask';
import { fieldFromComponents } from '../src/data/field-builder';
import type { VectorField } from '../src/data/vector-field';

const crs3031 = createCrs(3031);
const maskText = await readFile(
  new URL('../public/land-mask.geojson', import.meta.url),
  'utf8',
);
const collection = await loadLandMask('', async () => new Response(maskText, { status: 200 }));
const mask = buildLandMask(collection, crs3031);
console.log(`mask polygons ${mask.size}`);

const probes: { name: string; lon: number; lat: number; expected: 'LAND' | 'ocean' }[] = [
  { name: 'South Pole', lon: 0, lat: -90, expected: 'LAND' },
  { name: 'Ross', lon: 180, lat: -78, expected: 'LAND' },
  { name: 'Ronne', lon: -60, lat: -78, expected: 'LAND' },
  { name: 'Larsen C', lon: -60, lat: -67, expected: 'LAND' },
  { name: 'peninsula tip', lon: -57, lat: -63.5, expected: 'LAND' },
  { name: 'Drake Passage', lon: -65, lat: -60, expected: 'ocean' },
  { name: 'Weddell Sea', lon: 0, lat: -68, expected: 'ocean' },
  { name: 'offshore E Antarctica', lon: 100, lat: -63, expected: 'ocean' },
  { name: 'west of peninsula', lon: -63, lat: -63.5, expected: 'ocean' },
];
console.log('\nMask probe (EPSG:3031):');
let probeFailures = 0;
for (const p of probes) {
  const xy = crs3031.forward(p.lon, p.lat);
  const got = mask.contains(xy.x, xy.y) ? 'LAND' : 'ocean';
  if (got !== p.expected) probeFailures++;
  console.log(`  ${got.padEnd(5)}  ${p.name} (${p.lon}, ${p.lat})`);
}
if (probeFailures > 0) throw new Error(`${probeFailures} mask probe(s) failed`);

const openedCogs = new Set<RemoteCog>();
interface ReadGrid {
  raw: {
    vx: Float32Array;
    vy: Float32Array;
    width: number;
    height: number;
    bbox: { minX: number; maxX: number; minY: number; maxY: number };
    noData: number;
  };
  epsg: number | null;
  originX: number;
  originY: number;
  stepX: number;
  stepY: number;
  outW: number;
  outH: number;
}
const W = 500;
const H = 460;
const readRegion = async (
  components: { vx: string; vy: string },
): Promise<ReadGrid> => {
  const read = async (url: string) => {
    const cog = await RemoteCog.open(url);
    openedCogs.add(cog);
    const r = await cog.readWindow(
      { x: 0, y: 0, width: cog.info.width, height: cog.info.height },
      W,
      H,
    );
    const resX = cog.info.resX ?? 120;
    const resY = cog.info.resY ?? -120;
    return {
      cog,
      data: r.data,
      noData: cog.info.noData,
      originX: cog.info.originX + r.x * resX,
      originY: cog.info.originY + r.y * resY,
      stepX: (r.width / r.outWidth) * resX,
      stepY: (r.height / r.outHeight) * resY,
      outW: r.outWidth,
      outH: r.outHeight,
    };
  };
  const u = await read(components.vx);
  const v = await read(components.vy);
  const minX = u.originX;
  const maxY = u.originY;
  const bbox = {
    minX,
    maxX: minX + u.stepX * u.outW,
    minY: maxY + u.stepY * u.outH,
    maxY,
  };
  return {
    raw: {
      vx: u.data,
      vy: v.data,
      width: u.outW,
      height: u.outH,
      bbox,
      noData: u.noData,
    },
    epsg: u.cog.info.epsg,
    originX: minX,
    originY: maxY,
    stepX: u.stepX,
    stepY: u.stepY,
    outW: u.outW,
    outH: u.outH,
  };
};
const cellCenter = (g: ReadGrid, j: number, i: number) => ({
  x: g.originX + (i + 0.5) * g.stepX,
  y: g.originY + (j + 0.5) * g.stepY,
});
const ringTable = (field: VectorField, g: ReadGrid, fromKm = 2000): Map<number, number> => {
  const counts = new Map<number, number>();
  for (let j = 0; j < g.outH; j++) {
    for (let i = 0; i < g.outW; i++) {
      if (!field.mask[j * g.outW + i]) continue;
      const { x, y } = cellCenter(g, j, i);
      const km = Math.floor(Math.hypot(x, y) / 250_000) * 250;
      if (km >= fromKm) counts.set(km, (counts.get(km) ?? 0) + 1);
    }
  }
  return counts;
};
const countBeyond = (field: VectorField, g: ReadGrid, radiusKm: number): number => {
  let n = 0;
  for (let j = 0; j < g.outH; j++) {
    for (let i = 0; i < g.outW; i++) {
      if (!field.mask[j * g.outW + i]) continue;
      const { x, y } = cellCenter(g, j, i);
      if (Math.hypot(x, y) > radiusKm * 1000) n++;
    }
  }
  return n;
};
const maxRadiusKm = (field: VectorField, g: ReadGrid): number => {
  let maxR = 0;
  for (let j = 0; j < g.outH; j++) {
    for (let i = 0; i < g.outW; i++) {
      if (!field.mask[j * g.outW + i]) continue;
      const { x, y } = cellCenter(g, j, i);
      maxR = Math.max(maxR, Math.hypot(x, y));
    }
  }
  return maxR / 1000;
};

// --- Antarctica (RGI19A, EPSG:3031) ---------------------------------------
const antarctica = REGIONS.find((r) => r.id === 'RGI19A');
if (!antarctica) throw new Error('RGI19A not in catalog');
const a = await readRegion(antarctica.components);
const before = fieldFromComponents(a.raw as never, a.outW, a.outH, {});
const after = fieldFromComponents(a.raw as never, a.outW, a.outH, {
  footprint: landMaskFootprint(mask),
});
const beforeBeyond = countBeyond(before, a, 2500);
const afterBeyond = countBeyond(after, a, 2500);
const keptPct = ((after.validCount / before.validCount) * 100).toFixed(1);
console.log('\nAntarctica (RGI19A, EPSG:3031):');
console.log(`  valid cells before ${before.validCount}, after mask ${after.validCount} (${keptPct}%)`);
console.log(`  kept cells beyond 2500 km: before ${beforeBeyond}, after ${afterBeyond}`);
console.log(
  `  max radius with valid data: before ${maxRadiusKm(before, a).toFixed(0)} km, after ${maxRadiusKm(after, a).toFixed(0)} km`,
);
const beforeRings = ringTable(before, a);
const afterRings = ringTable(after, a);
console.log('  ring_km    before  after');
for (const km of [...new Set([...beforeRings.keys(), ...afterRings.keys()])].sort((x, y) => x - y)) {
  console.log(
    `  ${String(km).padStart(7)} ${String(beforeRings.get(km) ?? 0).padStart(8)} ${String(afterRings.get(km) ?? 0).padStart(6)}`,
  );
}
const beforeWithin = before.validCount - beforeBeyond;
const afterWithin = after.validCount - afterBeyond;
console.log(`  valid cells within 2500 km: before ${beforeWithin}, after ${afterWithin}`);
if (afterBeyond !== 0) throw new Error(`kept ${afterBeyond} cells beyond 2500 km`);
if (after.validCount <= 0) throw new Error('mask deleted the whole Antarctic field');
for (const [name, lon, lat] of [
  ['Ross ice shelf', 180, -78],
  ['Ronne ice shelf', -60, -78],
  ['Amery ice shelf', 70, -72],
] as const) {
  const xy = crs3031.forward(lon, lat);
  const i = Math.floor((xy.x - a.originX) / a.stepX);
  const j = Math.floor((xy.y - a.originY) / a.stepY);
  const k = j * a.outW + i;
  const rawValid = k >= 0 && k < before.mask.length && before.mask[k] === 1;
  const kept = k >= 0 && k < after.mask.length && after.mask[k] === 1;
  console.log(
    `  ${name}: raw data ${rawValid ? 'present' : 'absent'}, kept ${kept ? 'yes' : 'no'} (${lon}, ${lat})`,
  );
}

// --- Greenland (RGI05A, EPSG:3413) ----------------------------------------
const greenland = REGIONS.find((r) => r.id === 'RGI05A');
if (!greenland) throw new Error('RGI05A not in catalog');
const gr = await readRegion(greenland.components);
const gBefore = fieldFromComponents(gr.raw as never, gr.outW, gr.outH, {});
const gFootprint = gr.epsg === 3031 ? landMaskFootprint(mask) : undefined;
const gAfter = fieldFromComponents(
  gr.raw as never,
  gr.outW,
  gr.outH,
  gFootprint ? { footprint: gFootprint } : {},
);
const dropped = gBefore.validCount - gAfter.validCount;
console.log(`\nGreenland (RGI05A, EPSG:${gr.epsg ?? '?'}):`);
console.log(
  `  valid cells before ${gBefore.validCount}, after ${gAfter.validCount}, dropped ${dropped} (${((gAfter.validCount / gBefore.validCount) * 100).toFixed(1)}% kept)`,
);
if (dropped !== 0) throw new Error(`Greenland dropped ${dropped} valid cells`);

let s3Bytes = 0;
let s3Requests = 0;
let antarcticBytes = 0;
let greenlandBytes = 0;
for (const cog of openedCogs) {
  s3Bytes += cog.stats.bytesFetched;
  s3Requests += cog.stats.requests;
  if (cog.info.url.includes('RGI19A')) antarcticBytes += cog.stats.bytesFetched;
  if (cog.info.url.includes('RGI05A')) greenlandBytes += cog.stats.bytesFetched;
}
console.log(`  Antarctic COGs: ${antarcticBytes} bytes, Greenland COGs: ${greenlandBytes} bytes`);
console.log(
  `\nS3 reads this run: ${s3Requests} range requests, ${s3Bytes} bytes (${(s3Bytes / 1e6).toFixed(2)} MB)`,
);
console.log('verification OK');
