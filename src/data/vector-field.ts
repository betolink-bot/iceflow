/**
 * VectorField: a gridded (vx, vy) velocity field in EPSG:3413 with a validity
 * mask and derived magnitude. Pure data structures + resampling/masking/magnitude
 * helpers; no DOM or GPU dependencies.
 *
 * Units: vx, vy and magnitude are metres per year; grid coordinates are metres
 * in the EPSG:3413 plane. Arrays are row-major, `width * height` elements, row 0
 * at the northern edge of `bbox` (i.e. texel (0,0) is the NW corner).
 *
 * ORIENTATION CONVENTION (load-bearing, documented here only):
 *  - VectorField storage: row 0 = NORTH, the raster's GeoTIFF order (the
 *    GeoTransform has a negative Y step, so the first row read is the top one).
 *  - Field texture: data row 0 = SOUTH. `fieldToTextureData` (field-builder.ts)
 *    flips the rows on upload, because texImage2D maps the first data row to
 *    texture coordinate t = 0 while the shader samples v = 1 at the north edge
 *    (`rpToFieldUV`: v = (rpY - minY) / spanY, v = 1 is north).
 *  - CPU reference `sampleField` below takes v = 0 at the SOUTH edge, the same
 *    convention as the shader UV, so it validates the GPU sampling exactly.
 * The mercator LUT is built in the same south-origin texture order (app.ts
 * `mercatorLutData`), so field sampling, the LUT and the spawn/simulation
 * sampling all agree. See the pinning test in vector-field.test.ts.
 */

import type { BBox } from './projection';
import type { RawComponents } from './itslive/types';

export type { RawComponents } from './itslive/types';

export interface VectorField {
  width: number;
  height: number;
  /** Easting component, m/yr. */
  vx: Float32Array;
  /** Northing component, m/yr. */
  vy: Float32Array;
  /** hypot(vx, vy), m/yr (0 where masked). */
  magnitude: Float32Array;
  /** 1 = valid, 0 = NoData/invalid. */
  mask: Uint8Array;
  /** Bounding box in EPSG:3413 metres covered by the grid. */
  bbox: BBox;
  /** Number of valid cells. */
  validCount: number;
}

/** A cell is valid when both components are finite and not NoData. */
export function isValidValue(v: number, noData: number): boolean {
  return Number.isFinite(v) && v !== noData;
}

/**
 * Build a mask from raw components. A cell is masked out if either component
 * is NoData, NaN, or infinite.
 */
export function maskComponents(
  vx: ArrayLike<number>,
  vy: ArrayLike<number>,
  noData: number,
): Uint8Array {
  if (vx.length !== vy.length) {
    throw new Error(`vx/vy length mismatch: ${vx.length} vs ${vy.length}`);
  }
  const mask = new Uint8Array(vx.length);
  for (let i = 0; i < vx.length; i++) {
    const a = vx[i];
    const b = vy[i];
    if (a === undefined || b === undefined) continue;
    mask[i] = isValidValue(a, noData) && isValidValue(b, noData) ? 1 : 0;
  }
  return mask;
}

/** magnitude = hypot(vx, vy), zero where masked. */
export function computeMagnitude(
  vx: ArrayLike<number>,
  vy: ArrayLike<number>,
  mask: ArrayLike<number>,
): Float32Array {
  const out = new Float32Array(vx.length);
  for (let i = 0; i < vx.length; i++) {
    if (!mask[i]) continue;
    out[i] = Math.hypot(vx[i] ?? 0, vy[i] ?? 0);
  }
  return out;
}

/**
 * Apply a speed floor in place: a cell is valid only when it was valid AND
 * |V| >= floor. Magnitude is recomputed from the components, so
 * mask = valid pixel AND |V| >= floor always holds afterwards. A floor of 0
 * (or less) is a no-op.
 */
export function applySpeedFloor(field: VectorField, floor: number): VectorField {
  if (!(floor > 0)) return field;
  let validCount = 0;
  for (let i = 0; i < field.mask.length; i++) {
    const m = Math.hypot(field.vx[i] ?? 0, field.vy[i] ?? 0);
    if (field.mask[i] && m >= floor) {
      field.magnitude[i] = m;
      validCount++;
    } else {
      field.mask[i] = 0;
      field.magnitude[i] = 0;
    }
  }
  field.validCount = validCount;
  return field;
}

/** Assemble a VectorField from raw components (mask + magnitude). */
export function buildVectorField(raw: RawComponents, opts: { speedFloor?: number } = {}): VectorField {
  const { vx, vy, width, height, bbox, noData } = raw;
  if (vx.length !== width * height || vy.length !== width * height) {
    throw new Error(
      `component size ${vx.length}/${vy.length} does not match ${width}x${height}`,
    );
  }
  const mask = maskComponents(vx, vy, noData);
  const magnitude = computeMagnitude(vx, vy, mask);
  let validCount = 0;
  for (let i = 0; i < mask.length; i++) validCount += mask[i] ?? 0;
  const field: VectorField = { width, height, vx, vy, magnitude, mask, bbox, validCount };
  return applySpeedFloor(field, opts.speedFloor ?? 0);
}

/**
 * NoData-aware bilinear resample of a scalar grid.
 *
 * Each source texel contributes value * weight only when it is valid
 * (mask = 1); the result is normalized by the sum of valid weights. If the
 * valid weight is below `minWeight` the destination is masked (0) and the
 * value is NoData. This prevents NoData (-32767) from bleeding into valid
 * neighbours along ice margins.
 *
 * Sampling uses texel centres: source coordinate u in [0, width-1].
 */
export function resampleBilinear(
  src: ArrayLike<number>,
  srcMask: ArrayLike<number>,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  minWeight = 0.25,
): { data: Float32Array; mask: Uint8Array } {
  if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) {
    return { data: new Float32Array(0), mask: new Uint8Array(0) };
  }
  const data = new Float32Array(dstW * dstH);
  const mask = new Uint8Array(dstW * dstH);
  const scaleX = dstW > 1 ? (srcW - 1) / (dstW - 1) : 0;
  const scaleY = dstH > 1 ? (srcH - 1) / (dstH - 1) : 0;

  for (let j = 0; j < dstH; j++) {
    const sy = j * scaleY;
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;
    for (let i = 0; i < dstW; i++) {
      const sx = i * scaleX;
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;

      let acc = 0;
      let wsum = 0;
      // 4 taps
      const taps: [number, number, number][] = [
        [x0, y0, (1 - fx) * (1 - fy)],
        [x1, y0, fx * (1 - fy)],
        [x0, y1, (1 - fx) * fy],
        [x1, y1, fx * fy],
      ];
      for (const [x, y, w] of taps) {
        if (w === 0) continue;
        const idx = y * srcW + x;
        if (!srcMask[idx]) continue;
        acc += (src[idx] ?? 0) * w;
        wsum += w;
      }
      const di = j * dstW + i;
      if (wsum >= minWeight) {
        data[di] = acc / wsum;
        mask[di] = 1;
      } else {
        data[di] = Number.NaN;
        mask[di] = 0;
      }
    }
  }
  return { data, mask };
}

/**
 * Resample a full VectorField to new dimensions, preserving its bbox.
 * Components and mask are resampled with NoData-aware bilinear weights; the
 * magnitude is recomputed from the resampled components (never resampled
 * directly).
 */
export function resampleVectorField(field: VectorField, dstW: number, dstH: number): VectorField {
  const vx = resampleBilinear(field.vx, field.mask, field.width, field.height, dstW, dstH);
  const vy = resampleBilinear(field.vy, field.mask, field.width, field.height, dstW, dstH);
  // A cell is valid only if both components were valid.
  const mask = new Uint8Array(dstW * dstH);
  for (let i = 0; i < mask.length; i++) {
    mask[i] = vx.mask[i] && vy.mask[i] ? 1 : 0;
  }
  const magnitude = computeMagnitude(vx.data, vy.data, mask);
  let validCount = 0;
  for (let i = 0; i < mask.length; i++) validCount += mask[i] ?? 0;
  return {
    width: dstW,
    height: dstH,
    vx: vx.data,
    vy: vy.data,
    magnitude,
    mask,
    bbox: field.bbox,
    validCount,
  };
}

/**
 * Bilinear sample of a VectorField at normalized coordinates (u, v) in
 * [0, 1] (u across x/easting, v from the SOUTH edge, matching the shader's
 * rpToFieldUV so this is an exact CPU reference for the GPU sampler; returns
 * masked values as zeros).
 *
 * Storage is row 0 = north, so v maps to the source row from the bottom:
 * row = (1 - v) * (height - 1).
 */
export function sampleField(
  field: VectorField,
  u: number,
  v: number,
): { vx: number; vy: number; magnitude: number; mask: number } {
  if (u < 0 || u > 1 || v < 0 || v > 1) return { vx: 0, vy: 0, magnitude: 0, mask: 0 };
  const sx = u * (field.width - 1);
  const sy = (1 - v) * (field.height - 1);
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(field.width - 1, x0 + 1);
  const y1 = Math.min(field.height - 1, y0 + 1);
  const fx = sx - x0;
  const fy = sy - y0;

  let vx = 0;
  let vy = 0;
  let mag = 0;
  let wsum = 0;
  const taps: [number, number, number][] = [
    [x0, y0, (1 - fx) * (1 - fy)],
    [x1, y0, fx * (1 - fy)],
    [x0, y1, (1 - fx) * fy],
    [x1, y1, fx * fy],
  ];
  for (const [x, y, w] of taps) {
    if (w === 0) continue;
    const idx = y * field.width + x;
    if (!field.mask[idx]) continue;
    vx += (field.vx[idx] ?? 0) * w;
    vy += (field.vy[idx] ?? 0) * w;
    mag += (field.magnitude[idx] ?? 0) * w;
    wsum += w;
  }
  if (wsum === 0) return { vx: 0, vy: 0, magnitude: 0, mask: 0 };
  return { vx: vx / wsum, vy: vy / wsum, magnitude: mag / wsum, mask: 1 };
}

/** Statistics of the valid magnitudes (used by the UI / probe). */
export function fieldStats(field: VectorField): { min: number; max: number; mean: number; valid: number } {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < field.magnitude.length; i++) {
    if (!field.mask[i]) continue;
    const m = field.magnitude[i] ?? 0;
    if (m < min) min = m;
    if (m > max) max = m;
    sum += m;
    n++;
  }
  if (n === 0) return { min: 0, max: 0, mean: 0, valid: 0 };
  return { min, max, mean: sum / n, valid: n };
}
