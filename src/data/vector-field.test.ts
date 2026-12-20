/**
 * Vector-field core tests: masking, magnitude, NoData-aware bilinear
 * resampling and point sampling.
 */

import { describe, expect, it } from 'vitest';
import {
  buildVectorField,
  computeMagnitude,
  maskComponents,
  resampleBilinear,
  resampleVectorField,
  sampleField,
} from './vector-field';
import { fieldToTextureData } from './field-builder';
import type { VectorField } from './vector-field';

const NO_DATA = -32767;

describe('maskComponents', () => {
  it('masks NoData, NaN and Infinity in either component', () => {
    const vx = [1, NO_DATA, 3, NaN, 5, Infinity, -2];
    const vy = [1, 2, NO_DATA, 4, 5, 6, -2];
    expect(Array.from(maskComponents(vx, vy, NO_DATA))).toEqual([1, 0, 0, 0, 1, 0, 1]);
  });

  it('rejects mismatched lengths', () => {
    expect(() => maskComponents([1, 2], [1], NO_DATA)).toThrow(/length mismatch/);
  });
});

describe('computeMagnitude', () => {
  it('is hypot(vx, vy) where masked and 0 elsewhere', () => {
    const vx = [3, 6, 0];
    const vy = [4, 8, 7];
    const mask = [1, 1, 0];
    expect(Array.from(computeMagnitude(vx, vy, mask))).toEqual([5, 10, 0]);
  });
});

describe('buildVectorField', () => {
  it('derives mask, magnitude and validCount', () => {
    const field = buildVectorField({
      vx: new Float32Array([3, NO_DATA, 1]),
      vy: new Float32Array([4, 1, 1]),
      width: 3,
      height: 1,
      bbox: { minX: 0, minY: 0, maxX: 3, maxY: 1 },
      noData: NO_DATA,
    });
    expect(Array.from(field.mask)).toEqual([1, 0, 1]);
    expect(field.magnitude[0]).toBeCloseTo(5);
    expect(field.magnitude[1]).toBe(0);
    expect(field.validCount).toBe(2);
  });

  it('rejects size mismatches', () => {
    expect(() =>
      buildVectorField({
        vx: new Float32Array(2),
        vy: new Float32Array(2),
        width: 3,
        height: 1,
        bbox: { minX: 0, minY: 0, maxX: 3, maxY: 1 },
        noData: NO_DATA,
      }),
    ).toThrow(/does not match/);
  });
});

describe('resampleBilinear', () => {
  it('is the identity when source and destination sizes match', () => {
    const src = [1, 2, 3, 4, 5, 6];
    const mask = [1, 1, 1, 1, 1, 1];
    const out = resampleBilinear(src, mask, 3, 2, 3, 2);
    expect(Array.from(out.data)).toEqual(src);
    expect(Array.from(out.mask)).toEqual(mask);
  });

  it('upscales a constant field exactly', () => {
    const out = resampleBilinear([7, 7, 7, 7], [1, 1, 1, 1], 2, 2, 5, 5);
    for (const v of out.data) expect(v).toBeCloseTo(7);
    for (const m of out.mask) expect(m).toBe(1);
  });

  it('does not let NoData bleed into neighbours', () => {
    // [10, NoData] resampled to 4 columns: the two middle samples are
    // dominated by the valid texel and must stay 10, never -32767.
    const out = resampleBilinear([10, NO_DATA], [1, 0], 2, 1, 4, 1);
    expect(out.data[0]).toBeCloseTo(10);
    expect(out.data[1]).toBeCloseTo(10);
    expect(out.data[2]).toBeCloseTo(10);
    expect(out.mask[3]).toBe(0); // closest texel is NoData
    for (const v of out.data) expect(v).not.toBe(NO_DATA);
  });

  it('masks destinations whose valid weight is below the threshold', () => {
    const out = resampleBilinear([5, NO_DATA, NO_DATA, NO_DATA], [1, 0, 0, 0], 2, 2, 2, 2);
    expect(out.mask[0]).toBe(1);
    expect(out.mask[1]).toBe(0);
    expect(out.mask[2]).toBe(0);
    expect(out.mask[3]).toBe(0);
  });

  it('interpolates a linear ramp', () => {
    const out = resampleBilinear([0, 10], [1, 1], 2, 1, 3, 1);
    expect(Array.from(out.data)).toEqual([0, 5, 10]);
  });

  it('returns empty arrays for empty input', () => {
    const out = resampleBilinear([], [], 0, 0, 4, 4);
    expect(out.data.length).toBe(0);
    expect(out.mask.length).toBe(0);
  });
});

describe('resampleVectorField', () => {
  it('preserves the bbox and recomputes magnitude', () => {
    const field: VectorField = buildVectorField({
      vx: new Float32Array([3, 0, 0, 3]),
      vy: new Float32Array([4, 0, 0, 4]),
      width: 2,
      height: 2,
      bbox: { minX: -10, minY: -20, maxX: 10, maxY: 20 },
      noData: NO_DATA,
    });
    const out = resampleVectorField(field, 4, 4);
    expect(out.width).toBe(4);
    expect(out.height).toBe(4);
    expect(out.bbox).toEqual(field.bbox);
    expect(out.magnitude[0]).toBeCloseTo(5);
    expect(out.validCount).toBeGreaterThan(0);
  });
});

describe('sampleField', () => {
  const field: VectorField = buildVectorField({
    vx: new Float32Array([1, 1, 1, 1]),
    vy: new Float32Array([0, 0, 0, 0]),
    width: 2,
    height: 2,
    bbox: { minX: 0, minY: 0, maxX: 2, maxY: 2 },
    noData: NO_DATA,
  });

  it('samples uniformly valid data', () => {
    const s = sampleField(field, 0.5, 0.5);
    expect(s.mask).toBe(1);
    expect(s.vx).toBeCloseTo(1);
    expect(s.magnitude).toBeCloseTo(1);
  });

  it('returns zeros outside the field', () => {
    expect(sampleField(field, -0.1, 0.5)).toEqual({ vx: 0, vy: 0, magnitude: 0, mask: 0 });
    expect(sampleField(field, 0.5, 1.2)).toEqual({ vx: 0, vy: 0, magnitude: 0, mask: 0 });
  });

  it('returns mask 0 on fully masked regions', () => {
    const masked = buildVectorField({
      vx: new Float32Array([NO_DATA]),
      vy: new Float32Array([NO_DATA]),
      width: 1,
      height: 1,
      bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
      noData: NO_DATA,
    });
    expect(sampleField(masked, 0.5, 0.5).mask).toBe(0);
  });
});

describe('orientation convention (row 0 = north, shader v = 0 = south)', () => {
  // 1 column x 4 rows, bbox 0..4 in northing: only the NORTHERN row (row 0,
  // y in [3, 4]) is valid. Row 0 is north because the GeoTIFF GeoTransform has
  // a negative Y step. The other rows are NoData, not zero (0 m/yr is valid).
  const northOnly: VectorField = buildVectorField({
    vx: new Float32Array([50, NO_DATA, NO_DATA, NO_DATA]),
    vy: new Float32Array([0, NO_DATA, NO_DATA, NO_DATA]),
    width: 1,
    height: 4,
    bbox: { minX: 0, minY: 0, maxX: 1, maxY: 4 },
    noData: NO_DATA,
  });

  it('samples a north-only field as valid at a northern RP point', () => {
    // RP y = 4 is the north edge; the shader v for it is (4 - 0) / 4 = 1
    // (v = 1 at the north edge), which lands exactly on source row 0.
    const vNorth = (4 - 0) / 4;
    const north = sampleField(northOnly, 0.5, vNorth);
    expect(north.mask).toBe(1);
    expect(north.vx).toBeCloseTo(50);
  });

  it('samples the mirrored (southern) RP point as invalid', () => {
    // The vertically mirrored position: RP y = 0 -> shader v = 0, which lands
    // on the southern row (row 3 from the north), a NoData row.
    const south = sampleField(northOnly, 0.5, 0);
    expect(south.mask).toBe(0);
    expect(south.vx).toBe(0);
  });

  it('uploads the field texture south-origin (row 0 of the texture is the south row)', () => {
    const tex = fieldToTextureData(northOnly);
    // Texture row 0 must be the southern, invalid row...
    expect(tex[2]).toBe(0);
    // ...and the last texture row the northern, valid one.
    const last = (northOnly.height - 1) * northOnly.width * 4;
    expect(tex[last + 2]).toBe(1);
    expect(tex[last]).toBeCloseTo(50);
  });
});
