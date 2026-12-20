/// <reference lib="webworker" />
/**
 * Web Worker entry: wires the raster worker protocol to the worker global.
 * Bundled by Vite via `new Worker(new URL(...), { type: 'module' })`.
 */

import { attachRasterWorker } from './raster-worker';

declare const self: DedicatedWorkerGlobalScope;

attachRasterWorker({
  get onmessage() {
    return self.onmessage;
  },
  set onmessage(handler) {
    self.onmessage = handler;
  },
  postMessage: (msg, transfer) => self.postMessage(msg, { transfer: transfer ?? [] }),
});
