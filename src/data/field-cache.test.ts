/**
 * FieldCache tests: bbox quantization, LRU ordering and the pixel budget.
 */

import { describe, expect, it } from 'vitest';
import { FieldCache, fieldCacheKey, quantizeBBox } from './field-cache';
import type { FieldCacheRequest } from './field-cache';
import type { VectorField } from './vector-field';

function makeField(width: number, height: number): VectorField {
  const n = width * height;
  return {
    width,
    height,
    vx: new Float32Array(n),
    vy: new Float32Array(n),
    magnitude: new Float32Array(n),
    mask: new Uint8Array(n),
    bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
    validCount: 0,
  };
}

function req(minX: number, size = 4): FieldCacheRequest {
  return {
    datasetId: 'ds',
    regionId: 'rg',
    bbox: { minX, minY: 0, maxX: minX + 10, maxY: 10 },
    width: size,
    height: size,
  };
}

describe('quantizeBBox', () => {
  it('rounds to the quantum', () => {
    expect(quantizeBBox({ minX: 0.4, minY: 1.6, maxX: -2.2, maxY: 9.9 })).toEqual({
      minX: 0,
      minY: 2,
      maxX: -2,
      maxY: 10,
    });
  });
});

describe('fieldCacheKey', () => {
  it('ignores sub-quantum bbox differences', () => {
    const a = req(100.2);
    const b = req(100.4);
    expect(fieldCacheKey(a)).toBe(fieldCacheKey(b));
  });

  it('distinguishes size and dataset', () => {
    expect(fieldCacheKey(req(0, 4))).not.toBe(fieldCacheKey(req(0, 8)));
    expect(fieldCacheKey(req(0))).not.toBe(fieldCacheKey({ ...req(0), datasetId: 'other' }));
  });
});

describe('FieldCache', () => {
  it('returns hits and counts them', () => {
    const cache = new FieldCache(1024);
    const field = makeField(4, 4);
    cache.set(req(0), field);
    expect(cache.get(req(0))).toBe(field);
    expect(cache.counters.hits).toBe(1);
    expect(cache.get(req(999))).toBeUndefined();
    expect(cache.counters.misses).toBe(1);
  });

  it('evicts least-recently-used entries when over the pixel budget', () => {
    // Budget fits exactly two 4x4 fields.
    const cache = new FieldCache(32);
    const a = makeField(4, 4);
    const b = makeField(4, 4);
    const c = makeField(4, 4);
    cache.set(req(0), a);
    cache.set(req(100), b);
    // Touch a so b becomes the LRU entry.
    expect(cache.get(req(0))).toBe(a);
    cache.set(req(200), c);
    expect(cache.size).toBe(2);
    expect(cache.has(req(0))).toBe(true);
    expect(cache.has(req(100))).toBe(false);
    expect(cache.has(req(200))).toBe(true);
    expect(cache.pixelCount).toBe(32);
  });

  it('does not double-count an existing key', () => {
    const cache = new FieldCache(1024);
    cache.set(req(0), makeField(4, 4));
    cache.set(req(0), makeField(4, 4));
    expect(cache.size).toBe(1);
    expect(cache.pixelCount).toBe(16);
  });

  it('clears', () => {
    const cache = new FieldCache(1024);
    cache.set(req(0), makeField(2, 2));
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.pixelCount).toBe(0);
  });
});
