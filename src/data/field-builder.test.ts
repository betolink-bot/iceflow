import { describe, expect, it } from 'vitest';
import { fieldFromComponents } from './field-builder';

const raw = {
  vx: new Float32Array([1, 2, 3, 4]),
  vy: new Float32Array([0, 0, 0, 0]),
  width: 2,
  height: 2,
  bbox: { minX: 0, maxX: 2, minY: 0, maxY: 2 },
  noData: -32767,
};

describe('fieldFromComponents footprint', () => {
  it('masks cells whose centre fails the footprint test', () => {
    // Cell centres: (0.5, 1.5), (1.5, 1.5), (0.5, 0.5), (1.5, 0.5).
    const field = fieldFromComponents(raw, 2, 2, {
      footprint: (x, y) => x < 1 && y < 1,
    });
    expect(field.validCount).toBe(1);
    expect(Array.from(field.mask)).toEqual([0, 0, 1, 0]);
    expect(Array.from(field.vx)).toEqual([0, 0, 3, 0]);
    expect(Array.from(field.magnitude)).toEqual([0, 0, 3, 0]);
  });

  it('applies the speed floor after footprint clipping', () => {
    const field = fieldFromComponents(raw, 2, 2, {
      footprint: (x, y) => x < 1 && y < 1,
      speedFloor: 5,
    });
    expect(field.validCount).toBe(0);
    expect(Array.from(field.mask)).toEqual([0, 0, 0, 0]);
  });
});
