/** Shared ITS_LIVE data types (kept separate to avoid import cycles). */

import type { BBox } from '../projection';

export interface RawComponents {
  vx: Float32Array;
  vy: Float32Array;
  width: number;
  height: number;
  bbox: BBox;
  noData: number;
}
