/**
 * Data-support fade reference implementation.
 *
 * The draw shader (DRAW_VERT in shaders/simulation.glsl.ts) fades particle
 * brightness by the local valid-mask support around the particle instead of
 * by distance to the square field bbox. This module is the CPU mirror of that
 * GLSL function: the unit tests pin its shape and the shader test pins that
 * the GLSL uses the same threshold and smoothstep.
 */

/**
 * Fraction of local valid-mask support (0..1) needed for full brightness.
 * Must match SUPPORT_FADE_FULL in DRAW_VERT. Below this the trail fades
 * smoothly to 0 at mask/NoData boundaries.
 */
export const SUPPORT_FADE_FULL = 0.8;

/**
 * Fade factor from the fraction of valid cells around a field point.
 *
 * @param support local valid-mask support in [0,1] (5x5 texel neighbourhood)
 * @param full support fraction at which the fade reaches 1
 * @returns 0 at/below zero support, 1 at/above `full`, smoothstep in between.
 */
export function supportFadeFactor(support: number, full = SUPPORT_FADE_FULL): number {
  if (!(support > 0)) return 0;
  const t = Math.min(1, support / full);
  return t * t * (3 - 2 * t);
}
