/**
 * ITS_LIVE adapter: viewport -> raster window -> raw component arrays.
 *
 * This is the only place that knows how ITS_LIVE rasters map onto the
 * VectorField abstraction. It reads vx and vy for the same window (the grids
 * are identical), never reads the `v` raster at runtime (it exists only for
 * validation), and returns raw Float32 components plus the bbox actually
 * covered by the (clamped) window.
 */

import type { BBox } from '../projection';
import { bboxToWindow, windowToBBox } from '../projection';
import { maskComponents, resampleBilinear } from '../vector-field';
import type { DatasetDescriptor } from './catalog';
import type { RemoteCog } from './cog-reader';
import { RawComponents } from './types';

export interface AdapterOptions {
  /** Output raster size for vx/vy. */
  width: number;
  height: number;
  signal?: AbortSignal;
}

export interface ItsLiveComponents extends RawComponents {
  /** Window actually read (full-resolution pixels). */
  window: { x: number; y: number; width: number; height: number };
  /** Overview level used for vx / vy. */
  levels: { vx: number; vy: number };
  /** Bytes fetched by this call (vx + vy), for diagnostics. */
  bytesFetched: number;
  requests: number;
}

/**
 * Read vx/vy for a viewport bbox from the dataset COGs.
 *
 * The bbox is in EPSG:3413 metres. The raster window is clamped to the mosaic
 * grid; when the viewport falls outside the mosaic the result has zero size
 * and `empty` is true.
 */
export async function readComponents(
  dataset: DatasetDescriptor,
  cogs: { vx: RemoteCog; vy: RemoteCog },
  bbox: BBox,
  opts: AdapterOptions,
): Promise<ItsLiveComponents> {
  const grid = {
    originX: cogs.vx.info.originX,
    originY: cogs.vx.info.originY,
    resX: cogs.vx.info.resX,
    resY: cogs.vx.info.resY,
    width: cogs.vx.info.width,
    height: cogs.vx.info.height,
  };
  const win = bboxToWindow(grid, bbox);
  if (win.width <= 0 || win.height <= 0) {
    return {
      vx: new Float32Array(0),
      vy: new Float32Array(0),
      width: 0,
      height: 0,
      bbox,
      noData: dataset.noData,
      window: win,
      levels: { vx: 0, vy: 0 },
      bytesFetched: 0,
      requests: 0,
    };
  }
  const beforeVx = { ...cogs.vx.stats };
  const beforeVy = { ...cogs.vy.stats };
  // Read the window at the selected overview's native resolution and resample
  // here with mask-aware bilinear weights: geotiff's own nearest resampling
  // would let NoData bleed into valid neighbours along ice margins.
  const [rx, ry] = await Promise.all([
    cogs.vx.readWindow(win, opts.width, opts.height, { native: true, signal: opts.signal }),
    cogs.vy.readWindow(win, opts.width, opts.height, { native: true, signal: opts.signal }),
  ]);
  const noData = dataset.noData;
  const vxMask = maskComponents(rx.data, ry.data, noData); // shared validity
  const vx = resampleBilinear(rx.data, vxMask, rx.outWidth, rx.outHeight, opts.width, opts.height);
  const vy = resampleBilinear(ry.data, vxMask, rx.outWidth, rx.outHeight, opts.width, opts.height);
  const bytesFetched =
    cogs.vx.stats.bytesFetched - beforeVx.bytesFetched +
    (cogs.vy.stats.bytesFetched - beforeVy.bytesFetched);
  const requests =
    cogs.vx.stats.requests - beforeVx.requests + (cogs.vy.stats.requests - beforeVy.requests);
  return {
    vx: vx.data,
    vy: vy.data,
    width: opts.width,
    height: opts.height,
    bbox: windowToBBox(grid, win),
    noData,
    window: win,
    levels: { vx: rx.level, vy: ry.level },
    bytesFetched,
    requests,
  };
}
