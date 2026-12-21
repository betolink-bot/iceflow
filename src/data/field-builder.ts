/**
 * Field building: raw ITS_LIVE components -> VectorField, with the field LRU.
 *
 * Kept separate from the worker transport so it can be unit-tested without a
 * Worker, and so the app can fall back to computing in the main thread when
 * workers are unavailable.
 */

import { applySpeedFloor, buildVectorField, resampleVectorField } from './vector-field';
import type { VectorField } from './vector-field';
import type { RawComponents } from './itslive/types';

export interface FieldBuildOptions {
  /**
   * Speed floor (m/yr): cells slower than this are masked out, exactly like
   * NoData. Applied after final resampling so mask = valid AND |V| >= floor
   * holds for the field the shaders actually sample.
   */
  speedFloor?: number;
  /**
   * Keep test in field CRS metres: return true to keep a cell. Cells outside
   * are masked out.
   *
   * The ITS_LIVE mosaics carry valid velocities over open ocean (sea ice and
   * iceberg drift); around Antarctica that drift circles the pole and reads as
   * concentric arcs. The app passes a land-plus-ice-shelf mask here so only
   * ice velocity is shown.
   */
  footprint?: (x: number, y: number) => boolean;
}

/**
 * Build a VectorField from raw components, then resample it to the requested
 * display resolution. The raw read is at `outW x outH` already (the COG
 * reader resamples server-side), but this guarantees the final dimensions and
 * recomputes magnitude from the final components.
 *
 * The speed floor is applied *after* resampling: resampling weights by the
 * validity mask, and a sub-floor cell must not leak its velocity into a valid
 * neighbour's bilinear average.
 */
export function fieldFromComponents(
  raw: RawComponents,
  targetW: number,
  targetH: number,
  opts: FieldBuildOptions = {},
): VectorField {
  const base = buildVectorField(raw);
  const field =
    base.width === targetW && base.height === targetH
      ? base
      : resampleVectorField(base, targetW, targetH);
  const clipped = opts.footprint ? maskOutside(field, opts.footprint) : field;
  return applySpeedFloor(clipped, opts.speedFloor ?? 0);
}

/**
 * Mask out cells whose centre fails the keep test. Cell centres are computed
 * in CRS metres with the same convention as `VectorField.bbox` (x grows east,
 * y grows north, row 0 is north).
 */
function maskOutside(field: VectorField, keep: (x: number, y: number) => boolean): VectorField {
  const { width, height, bbox } = field;
  const spanX = bbox.maxX - bbox.minX;
  const spanY = bbox.maxY - bbox.minY;
  const mask = new Uint8Array(field.mask);
  const vx = new Float32Array(field.vx);
  const vy = new Float32Array(field.vy);
  const magnitude = new Float32Array(field.magnitude);
  let validCount = 0;
  for (let row = 0; row < height; row++) {
    const y = bbox.maxY - (spanY * (row + 0.5)) / height;
    for (let col = 0; col < width; col++) {
      const i = row * width + col;
      const x = bbox.minX + (spanX * (col + 0.5)) / width;
      if (mask[i] && !keep(x, y)) {
        mask[i] = 0;
        vx[i] = 0;
        vy[i] = 0;
        magnitude[i] = 0;
      }
      if (mask[i]) validCount++;
    }
  }
  return { ...field, mask, vx, vy, magnitude, validCount };
}

/**
 * Interleave vx/vy/mask into the RGBA32F layout the shaders sample.
 *
 * Row order: VectorField storage is row 0 = north, but the shader samples the
 * texture with v = 0 at the south edge (rpToFieldUV: v = (rpY - minY) / spanY,
 * so v = 1 is north). WebGL's texImage2D maps the FIRST data row to texture
 * coordinate t = 0 (it treats data as bottom-up), so the array must be
 * south-first: this function flips it once, here. The mercator LUT
 * (app.ts `mercatorLutData`) is built south-first too, so the field texture,
 * the LUT and the spawn/simulation sampling all agree on the same v.
 */
export function fieldToTextureData(field: VectorField): Float32Array {
  const n = field.width * field.height;
  const out = new Float32Array(n * 4);
  const { width, height } = field;
  for (let row = 0; row < height; row++) {
    // Source row 0 is north; destination row 0 is south.
    const srcRow = height - 1 - row;
    for (let col = 0; col < width; col++) {
      const i = srcRow * width + col;
      const o = (row * width + col) * 4;
      if (field.mask[i]) {
        out[o] = field.vx[i] ?? 0;
        out[o + 1] = field.vy[i] ?? 0;
        out[o + 2] = 1;
        out[o + 3] = field.magnitude[i] ?? 0;
      }
      // masked texels stay (0, 0, 0, 0)
    }
  }
  return out;
}
