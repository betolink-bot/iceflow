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
  return applySpeedFloor(field, opts.speedFloor ?? 0);
}

/** Interleave vx/vy/mask into the RGBA32F layout the shaders sample. */
export function fieldToTextureData(field: VectorField): Float32Array {
  const n = field.width * field.height;
  const out = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (field.mask[i]) {
      out[o] = field.vx[i] ?? 0;
      out[o + 1] = field.vy[i] ?? 0;
      out[o + 2] = 1;
      out[o + 3] = field.magnitude[i] ?? 0;
    }
    // masked texels stay (0, 0, 0, 0)
  }
  return out;
}
