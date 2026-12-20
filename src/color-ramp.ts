/**
 * Log-scaled magnitude color ramp shared by the WebGL shader and the UI legend.
 *
 * The ramp maps speed (m/yr) to color on a log scale between `min` and `max`
 * (default 1..3000 m/yr), clamped at both ends. The stops must match
 * `colorRampGradient` in particles/shaders/common.glsl.ts; the test suite
 * checks the GLSL gradient table against this one.
 */

export interface RampStop {
  /** Normalized position in [0, 1] on the log scale. */
  t: number;
  /** RGB in [0, 1]. */
  color: [number, number, number];
}

/** Blue -> cyan -> green -> yellow -> orange -> magenta, log-spaced. */
export const RAMP_STOPS: RampStop[] = [
  { t: 0.0, color: [0.05, 0.08, 0.35] },
  { t: 0.2, color: [0.0, 0.45, 0.85] },
  { t: 0.4, color: [0.0, 0.8, 0.75] },
  { t: 0.6, color: [0.35, 0.9, 0.25] },
  { t: 0.8, color: [1.0, 0.85, 0.1] },
  { t: 0.92, color: [1.0, 0.45, 0.05] },
  { t: 1.0, color: [0.95, 0.15, 0.5] },
];

/** Map speed (m/yr) to normalized ramp position t in [0, 1], log scale. */
export function speedToT(speed: number, min = 1, max = 3000): number {
  if (!(speed > 0) || !(min > 0) || !(max > min)) return 0;
  const t = Math.log(Math.max(min, Math.min(max, speed)) / min) / Math.log(max / min);
  return Math.max(0, Math.min(1, t));
}

/** Inverse of speedToT: t in [0, 1] -> speed in m/yr. */
export function tToSpeed(t: number, min = 1, max = 3000): number {
  const tc = Math.max(0, Math.min(1, t));
  return min * Math.pow(max / min, tc);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Sample the ramp at t, returning RGB in [0, 1]. */
export function rampColor(t: number, stops: RampStop[] = RAMP_STOPS): [number, number, number] {
  const tc = Math.max(0, Math.min(1, t));
  if (tc <= stops[0]!.t) return [...stops[0]!.color];
  for (let i = 1; i < stops.length; i++) {
    const b = stops[i]!;
    if (tc <= b.t) {
      const a = stops[i - 1]!;
      const f = (tc - a.t) / (b.t - a.t || 1);
      return [
        lerp(a.color[0], b.color[0], f),
        lerp(a.color[1], b.color[1], f),
        lerp(a.color[2], b.color[2], f),
      ];
    }
  }
  return [...stops[stops.length - 1]!.color];
}

/** CSS color for the legend at t. */
export function rampCssColor(t: number): string {
  const [r, g, b] = rampColor(t);
  const to255 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255);
  return `rgb(${to255(r)}, ${to255(g)}, ${to255(b)})`;
}

/** CSS linear-gradient for the legend bar (log scale, left = min). */
export function rampCssGradient(min = 1, max = 3000, steps = 12): string {
  const parts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    parts.push(`${rampCssColor(t)} ${(t * 100).toFixed(1)}%`);
  }
  void min;
  void max;
  return `linear-gradient(to right, ${parts.join(', ')})`;
}
