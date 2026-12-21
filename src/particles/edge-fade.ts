/**
 * Edge fade reference implementation.
 *
 * The draw shader (DRAW_VERT in shaders/simulation.glsl.ts) fades particles out
 * near the boundary of the field's rectangular bbox, so the bbox does not show
 * as a hard rim (the "circle" artifact around the Arctic field). This module is
 * the CPU mirror of that GLSL function: the unit tests pin its shape (1 in the
 * middle, 0 at the boundary) and the shader test pins that the GLSL uses the
 * same width and smoothstep.
 */

/**
 * Fraction of the field over which particles fade near each edge. Must match
 * EDGE_FADE_WIDTH in the draw shader. Wide enough that a polar field window (a
 * square around the pole) does not read as a bright ring at its rim.
 */
export const EDGE_FADE_WIDTH = 0.25;

/**
 * Distance-to-edge factor for a field UV point.
 *
 * @param u field UV x in [0,1] (0 = west edge, 1 = east edge)
 * @param v field UV y in [0,1] (0 = south edge, 1 = north edge)
 * @returns 0 exactly at the boundary, 1 once the point is EDGE_FADE_WIDTH
 *   inside it, a smoothstep ramp in between; 0 outside [0,1]^2.
 */
export function edgeFadeFactor(u: number, v: number, width = EDGE_FADE_WIDTH): number {
  if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return 0;
  const d = Math.min(u, 1 - u, v, 1 - v);
  const t = Math.min(1, Math.max(0, d / width));
  // GLSL smoothstep: 3t^2 - 2t^3.
  return t * t * (3 - 2 * t);
}
