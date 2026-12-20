/**
 * Field building: raw ITS_LIVE components -> VectorField, with the field LRU.
 *
 * Kept separate from the worker transport so it can be unit-tested without a
 * Worker, and so the app can fall back to computing in the main thread when
 * workers are unavailable.
 */

import { buildVectorField, resampleVectorField } from './vector-field';
import type { VectorField } from './vector-field';
import type { RawComponents } from './itslive/types';

/**
 * Build a VectorField from raw components, then resample it to the requested
 * display resolution. The raw read is at `outW x outH` already (the COG
 * reader resamples server-side), but this guarantees the final dimensions and
 * recomputes magnitude from the final components.
 */
export function fieldFromComponents(raw: RawComponents, targetW: number, targetH: number): VectorField {
  const base = buildVectorField(raw);
  if (base.width === targetW && base.height === targetH) return base;
  return resampleVectorField(base, targetW, targetH);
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
