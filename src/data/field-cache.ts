/**
 * LRU cache of VectorFields keyed by dataset + region + bbox + width + height.
 *
 * The bbox is quantized before hashing so tiny floating-point differences from
 * viewport math don't defeat the cache. Entries are weighted by their pixel
 * count (`maxPixels`) rather than a plain entry count, so a few 1024x1024
 * fields can't blow up memory.
 */

import { LruCache } from './itslive/cog-reader';
import type { BBox } from './projection';
import type { VectorField } from './vector-field';

export type FieldCacheKey = string;

export interface FieldCacheRequest {
  datasetId: string;
  regionId: string;
  bbox: BBox;
  width: number;
  height: number;
  /** Speed floor (m/yr) the field was built with; part of the cache key. */
  speedFloor?: number;
}

/** Quantize a bbox to ~1 m so equivalent viewports share a cache entry. */
export function quantizeBBox(bbox: BBox, quantum = 1): BBox {
  const q = (v: number) => Math.round(v / quantum) * quantum;
  return {
    minX: q(bbox.minX),
    minY: q(bbox.minY),
    maxX: q(bbox.maxX),
    maxY: q(bbox.maxY),
  };
}

export function fieldCacheKey(req: FieldCacheRequest): FieldCacheKey {
  const b = quantizeBBox(req.bbox);
  return `${req.datasetId}|${req.regionId}|${b.minX},${b.minY},${b.maxX},${b.maxY}|${req.width}x${req.height}|f${req.speedFloor ?? 0}`;
}

export class FieldCache {
  private readonly cache: LruCache<FieldCacheKey, VectorField>;
  private readonly maxPixels: number;
  private pixels = 0;
  /** Number of cache hits / misses, for the UI status line. */
  readonly counters = { hits: 0, misses: 0 };

  constructor(maxPixels = 8 * 1024 * 1024) {
    this.maxPixels = maxPixels;
    this.cache = new LruCache(Infinity);
  }

  get(req: FieldCacheRequest): VectorField | undefined {
    const key = fieldCacheKey(req);
    const hit = this.cache.get(key);
    if (hit) this.counters.hits++;
    else this.counters.misses++;
    return hit;
  }

  has(req: FieldCacheRequest): boolean {
    return this.cache.has(fieldCacheKey(req));
  }

  set(req: FieldCacheRequest, field: VectorField): void {
    const key = fieldCacheKey(req);
    if (this.cache.has(key)) return;
    this.cache.set(key, field);
    this.pixels += field.width * field.height;
    // Evict oldest entries until under the pixel budget.
    while (this.pixels > this.maxPixels) {
      const oldest = this.cache.keys()[0];
      if (oldest === undefined) break;
      const evicted = this.cache.get(oldest);
      this.cache.delete(oldest);
      if (evicted) this.pixels -= evicted.width * evicted.height;
    }
  }

  get pixelCount(): number {
    return this.pixels;
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
    this.pixels = 0;
  }
}
