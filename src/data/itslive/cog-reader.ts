/**
 * Reusable remote COG reader for ITS_LIVE GeoTIFFs.
 *
 * Design:
 *  - Each remote GeoTIFF is opened once per URL and the geotiff `GeoTIFF`
 *    handle is reused for every window read (`openCog` memoizes by URL).
 *  - Reads go through a custom geotiff `BaseClient` so we control HTTP
 *    (timeouts, typed errors) and can account for requests and bytes fetched.
 *  - `windowAtLevel` maps a full-resolution pixel window to the smallest
 *    internal overview IFD that still covers the requested output size, so a
 *    small viewport never pulls full-resolution tiles.
 *  - Decoded tiles are cached in an LRU keyed by IFD + tile index (geotiff's
 *    own tile cache is disabled; we own the policy), and the byte-level block
 *    cache inside geotiff's source is bounded via `blockSize`/`cacheSize`.
 *  - Overviews inherit the full-resolution georeferencing (the overview IFDs
 *    in this COG carry no ModelTiepoint/GeoKeys), so geometry always comes
 *    from IFD 0.
 */

import {
  BaseClient,
  BaseResponse,
  GeoTIFF,
  GeoTIFFImage,
  fromCustomClient,
} from 'geotiff';
import { CogError } from './errors';

export interface CogStats {
  requests: number;
  bytesFetched: number;
}

export interface CogLevel {
  index: number;
  width: number;
  height: number;
}

export interface CogWindow {
  /** Level (IFD index) the data was read from. */
  level: number;
  /** Window in full-resolution pixel coordinates. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Output raster dimensions (after geotiff resampling). */
  outWidth: number;
  outHeight: number;
  /** Raster values, row-major, single band. */
  data: Float32Array;
}

export interface CogInfo {
  url: string;
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  noData: number;
  originX: number;
  originY: number;
  resX: number;
  resY: number;
  levels: CogLevel[];
  /** Proj4 / EPSG style CRS code from the GeoKeys, if present. */
  epsg: number | null;
  sampleFormat: number;
  bitsPerSample: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** HTTP client for geotiff that adds a timeout, typed errors and stats. */
class HttpRangeClient extends BaseClient {
  private readonly timeoutMs: number;
  private readonly stats: CogStats;

  constructor(url: string, timeoutMs: number, stats: CogStats) {
    super(url);
    this.timeoutMs = timeoutMs;
    this.stats = stats;
  }

  override async request({ headers, signal }: { headers?: HeadersInit; signal?: AbortSignal } = {}): Promise<BaseResponse> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetch(this.url, { headers, signal: controller.signal });
      } catch (err) {
        if (signal?.aborted) {
          throw new CogError('aborted', 'COG request aborted', this.url);
        }
        if (controller.signal.aborted) {
          throw new CogError('timeout', `COG request timed out after ${this.timeoutMs} ms`, this.url);
        }
        throw new CogError('network', `COG request failed: ${String(err)}`, this.url);
      }
      if (!response.ok) {
        throw new CogError(
          response.status === 416 ? 'range-unsupported' : 'http',
          `COG request failed with HTTP ${response.status}`,
          this.url,
          response.status,
        );
      }
      const url = this.url;
      const stats = this.stats;
      stats.requests++;
      // geotiff's published .d.ts declares `status: void`, a synchronous
      // `getData(): ArrayBuffer` and `getHeader(): string`, while its runtime
      // (see source/remote.js) uses `await response.getData()`, `ok`,
      // `getHeader` and a number status. Implement the runtime shape.
      const body = {
        get ok(): boolean {
          return response.status >= 200 && response.status <= 299;
        },
        get status(): number {
          return response.status;
        },
        getHeader: (name: string): string | null => response.headers.get(name),
        getData: async (): Promise<ArrayBuffer> => {
          try {
            const data = await response.arrayBuffer();
            stats.bytesFetched += data.byteLength;
            return data;
          } catch (err) {
            throw new CogError('network', `Failed reading response body: ${String(err)}`, url);
          }
        },
      };
      return body as unknown as BaseResponse;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** Minimal LRU (Map preserves insertion order). */
export class LruCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly capacity: number) {}

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }

  keys(): K[] {
    return [...this.map.keys()];
  }
}

/** A single opened remote COG. */
export class RemoteCog {
  readonly info: CogInfo;
  readonly stats: CogStats;
  private readonly images: GeoTIFFImage[] = [];
  private readonly tileCache: LruCache<string, Float32Array>;

  private constructor(info: CogInfo, tileCacheCapacity: number, stats: CogStats) {
    this.info = info;
    this.stats = stats;
    this.tileCache = new LruCache(tileCacheCapacity);
  }

  /** Open (or reuse) a remote COG. Headers are read once. */
  static async open(
    url: string,
    opts: {
      timeoutMs?: number;
      tileCacheCapacity?: number;
      blockSize?: number | null;
      blockCacheSize?: number;
    } = {},
  ): Promise<RemoteCog> {
    const existing = openCache.get(url);
    if (existing) return existing;
    const promise = RemoteCog.openUncached(url, opts);
    openCache.set(url, promise);
    try {
      return await promise;
    } catch (err) {
      openCache.delete(url);
      throw err;
    }
  }

  private static async openUncached(
    url: string,
    opts: {
      timeoutMs?: number;
      tileCacheCapacity?: number;
      blockSize?: number | null;
      blockCacheSize?: number;
    },
  ): Promise<RemoteCog> {
    const stats: CogStats = { requests: 0, bytesFetched: 0 };
    const client = new HttpRangeClient(url, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, stats);
    let tiff: GeoTIFF;
    try {
      tiff = await fromCustomClient(client, {
        // geotiff's byte-level block cache (bounded, in bytes/blockSize blocks);
        // decoded tiles are cached separately in our own LRU below.
        blockSize: opts.blockSize ?? 65536,
        cacheSize: opts.blockCacheSize ?? 256,
      });
    } catch (err) {
      throw new CogError('not-a-cog', `Could not open remote GeoTIFF: ${String(err)}`, url);
    }
    const count = await tiff.getImageCount();
    if (count < 1) throw new CogError('not-a-cog', 'GeoTIFF has no IFDs', url);
    const full = await tiff.getImage(0);
    const levels: CogLevel[] = [];
    for (let i = 0; i < count; i++) {
      const img = await tiff.getImage(i);
      levels.push({ index: i, width: img.getWidth(), height: img.getHeight() });
    }
    const origin = full.getOrigin();
    const res = full.getResolution();
    const fd = full.getFileDirectory();
    const noDataRaw = fd.GDAL_NODATA;
    const noData =
      typeof noDataRaw === 'string' ? parseFloat(noDataRaw) : Number.NaN;
    const geoKeys = full.getGeoKeys();
    const info: CogInfo = {
      url,
      width: full.getWidth(),
      height: full.getHeight(),
      tileWidth: full.getTileWidth(),
      tileHeight: full.getTileHeight(),
      noData,
      originX: origin[0] ?? 0,
      originY: origin[1] ?? 0,
      resX: res[0] ?? 1,
      resY: res[1] ?? -1,
      levels,
      epsg: geoKeys?.ProjectedCSTypeGeoKey ?? null,
      sampleFormat: full.getSampleFormat(),
      bitsPerSample: full.getBitsPerSample(),
    };
    const cog = new RemoteCog(info, opts.tileCacheCapacity ?? 64, stats);
    for (let i = 0; i < count; i++) cog.images.push(await tiff.getImage(i));
    return cog;
  }

  /**
   * Pick the IFD whose native resolution best matches the requested output.
   *
   * The requested downsample factor is `s = windowWidth / outWidth`. The
   * ideal level has a resolution scale (full-res / level) close to `s`,
   * without exceeding it (reading a coarser overview than needed would blur
   * the field; reading a finer one wastes bandwidth). Among levels with
   * scale <= s we take the finest; if none fits, level 0.
   */
  chooseLevel(windowWidth: number, windowHeight: number, outWidth: number, outHeight: number): number {
    const s = Math.min(windowWidth / Math.max(1, outWidth), windowHeight / Math.max(1, outHeight));
    let best = 0;
    for (const level of this.info.levels) {
      const scale = this.info.width / level.width;
      if (scale <= s * 1.05) best = level.index;
      else break;
    }
    return best;
  }

  /**
   * Read a full-resolution pixel window, choosing an overview when the
   * requested output is smaller than the window. Returns Float32 data
   * (NoData values are preserved; masking happens downstream).
   *
   * `opts.level` forces a specific IFD (used by the probe to demonstrate
   * overview reads); otherwise the level is chosen from the output size.
   * `opts.native` returns the window at the level's native resolution
   * (outWidth/outHeight are ignored) so callers can do their own,
   * mask-aware resampling.
   */
  async readWindow(
    win: { x: number; y: number; width: number; height: number },
    outWidth: number,
    outHeight: number,
    opts: { level?: number; native?: boolean; signal?: AbortSignal } = {},
  ): Promise<CogWindow> {
    const { x, y, width, height } = clampWindow(win, this.info.width, this.info.height);
    if (width <= 0 || height <= 0) {
      throw new CogError('decode', 'Requested window is outside the raster', this.info.url);
    }
    const level =
      opts.level !== undefined
        ? Math.max(0, Math.min(this.info.levels.length - 1, Math.floor(opts.level)))
        : this.chooseLevel(width, height, outWidth, outHeight);
    const signal = opts.signal;
    const img = this.images[level];
    if (!img) throw new CogError('not-a-cog', `Missing IFD ${level}`, this.info.url);
    const scale = this.info.width / this.info.levels[level]!.width;
    const lx = Math.floor(x / scale);
    const ly = Math.floor(y / scale);
    const lw = Math.max(1, Math.ceil((x + width) / scale) - lx);
    const lh = Math.max(1, Math.ceil((y + height) / scale) - ly);
    const ow = opts.native ? lw : outWidth;
    const oh = opts.native ? lh : outHeight;
    const key = `${level}:${lx}:${ly}:${lw}:${lh}:${ow}x${oh}`;
    let data = this.tileCache.get(key);
    if (!data) {
      try {
        const rasters = await img.readRasters({
          window: [lx, ly, lx + lw, ly + lh],
          width: ow,
          height: oh,
          resampleMethod: 'nearest',
          pool: null,
          signal,
        });
        const band = Array.isArray(rasters) ? rasters[0] : rasters;
        if (!band) throw new Error('no raster band returned');
        data = toFloat32(band);
      } catch (err) {
        if (err instanceof CogError) throw err;
        throw new CogError('decode', `Failed reading COG window: ${String(err)}`, this.info.url);
      }
      this.tileCache.set(key, data);
    }
    return { level, x, y, width, height, outWidth: ow, outHeight: oh, data };
  }
}

const openCache = new Map<string, Promise<RemoteCog>>();

/** Clear the process-wide open cache (tests). */
export function clearCogCache(): void {
  openCache.clear();
}

export function clampWindow(
  win: { x: number; y: number; width: number; height: number },
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } {
  const x = Math.max(0, Math.min(width, Math.floor(win.x)));
  const y = Math.max(0, Math.min(height, Math.floor(win.y)));
  return {
    x,
    y,
    width: Math.max(0, Math.min(width - x, Math.ceil(win.width))),
    height: Math.max(0, Math.min(height - y, Math.ceil(win.height))),
  };
}

function toFloat32(band: ArrayLike<number>): Float32Array {
  return band instanceof Float32Array ? band : Float32Array.from(band);
}
