/**
 * Raster worker: reads a COG window for vx/vy, resamples and returns
 * Float32Array transferables.
 *
 * Runs in a Web Worker in the app; the message handler is exported so the
 * same code can be driven in tests (and so the worker entry stays tiny).
 */

import type { DatasetDescriptor } from '../data/itslive/catalog';
import { readComponents } from '../data/itslive/adapter';
import { RemoteCog } from '../data/itslive/cog-reader';
import type { BBox } from '../data/projection';

export interface RasterRequest {
  type: 'read-field';
  requestId: number;
  dataset: DatasetDescriptor;
  bbox: BBox;
  width: number;
  height: number;
  /**
   * Speed floor (m/yr) to mask the field with. Optional: the app applies the
   * floor itself, so the worker leaving it out costs nothing but a full mask.
   */
  speedFloor?: number;
}

export interface RasterSuccess {
  type: 'field';
  requestId: number;
  /** Geometry of the field actually produced. */
  bbox: BBox;
  width: number;
  height: number;
  noData: number;
  vx: Float32Array;
  vy: Float32Array;
  levels: { vx: number; vy: number };
  bytesFetched: number;
  requests: number;
  /** EPSG code declared by the region COG headers (null if absent). */
  epsg: number | null;
  /** Full-resolution grid of the region mosaic (CRS units). */
  grid: {
    originX: number;
    originY: number;
    resX: number;
    resY: number;
    width: number;
    height: number;
  };
}

export interface RasterFailure {
  type: 'error';
  requestId: number;
  message: string;
}

export type RasterResponse = RasterSuccess | RasterFailure;

const cogCache = new Map<string, Promise<{ vx: RemoteCog; vy: RemoteCog }>>();

async function cogsFor(dataset: DatasetDescriptor) {
  let entry = cogCache.get(dataset.id);
  if (!entry) {
    entry = Promise.all([
      RemoteCog.open(dataset.components.vx),
      RemoteCog.open(dataset.components.vy),
    ]).then(([vx, vy]) => ({ vx, vy }));
    cogCache.set(dataset.id, entry);
    entry.catch(() => cogCache.delete(dataset.id));
  }
  return entry;
}

/** Handle one raster request; pure of worker globals so it is testable. */
export async function handleRasterRequest(req: RasterRequest): Promise<RasterResponse> {
  try {
    const cogs = await cogsFor(req.dataset);
    const comps = await readComponents(req.dataset, cogs, req.bbox, {
      width: req.width,
      height: req.height,
    });
    const info = cogs.vx.info;
    return {
      type: 'field',
      requestId: req.requestId,
      bbox: comps.bbox,
      width: comps.width,
      height: comps.height,
      noData: comps.noData,
      vx: comps.vx,
      vy: comps.vy,
      levels: comps.levels,
      bytesFetched: comps.bytesFetched,
      requests: comps.requests,
      epsg: info.epsg,
      grid: {
        originX: info.originX,
        originY: info.originY,
        resX: info.resX,
        resY: info.resY,
        width: info.width,
        height: info.height,
      },
    };
  } catch (err) {
    return {
      type: 'error',
      requestId: req.requestId,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Worker entrypoint wiring. Called by src/workers/raster-worker-entry.ts.
 * Transfers the Float32 buffers instead of copying them.
 */
export function attachRasterWorker(scope: {
  onmessage: ((e: MessageEvent<RasterRequest>) => void) | null;
  postMessage: (msg: RasterResponse, transfer?: Transferable[]) => void;
}): void {
  scope.onmessage = (e) => {
    void handleRasterRequest(e.data).then((res) => {
      if (res.type === 'field') {
        scope.postMessage(res, [res.vx.buffer, res.vy.buffer]);
      } else {
        scope.postMessage(res);
      }
    });
  };
}
