/**
 * Log-scaled magnitude color ramp shared by the WebGL shader and the UI legend.
 *
 * The ramp maps speed (m/yr) to color on a log scale between `min` and `max`
 * (default 100..3000 m/yr), clamped at both ends. Speeds below `min` are not
 * drawn at all (the speed floor), so the ramp's low end coincides with the
 * lowest speed that can produce a particle.
 *
 * The stops must match `colorRampGradient` in particles/shaders/common.glsl.ts;
 * the test suite checks the GLSL gradient table against this one.
 */

export interface RampStop {
  /** Normalized position in [0, 1] on the log scale. */
  t: number;
  /** RGB in [0, 1]. */
  color: [number, number, number];
}

/**
 * Default speed floor (m/yr): slower ice is treated as NoData. 25 m/yr is
 * above ITS_LIVE's formal error for the 120 m mosaic (tens of m/yr on slow
 * ice) but low enough that the interior ice sheet (tens of m/yr) is
 * populated, not just the fast outlet margins. It is a display choice; the UI
 * lists other floors (SPEED_FLOORS).
 */
export const DEFAULT_SPEED_FLOOR = 25;
/** Default upper end of the color scale (m/yr). */
/** Default top of the color ramp (m/yr). 1k, not 3k: typical Greenland ice at
 * 25-500 m/yr then spans the blue-to-yellow band, and only the fastest
 * outlet glaciers reach the warm end. Values above it are clamped. */
export const DEFAULT_SPEED_CAP = 1000;
/** Floor values offered by the UI (m/yr). */
export const SPEED_FLOORS = [10, 25, 50, 100, 200, 500] as const;

/**
 * Nord progression: deep frost blue (nord10) -> cyan-frost (nord8/nord7) ->
 * aurora green (nord14) -> yellow (nord13) -> orange (nord12) -> red (nord11),
 * log-spaced.
 *
 * The green stop starts at t = 0.2 and holds to t = 0.6 (a plateau), so
 * mid-range ice renders green: slow ice is frost blue/cyan, fast ice yellow to
 * orange/red, and the geometric middle of [floor, cap] (t = 0.5) is green as
 * well. With the defaults (25..1000 m/yr) the plateau covers ~52-229 m/yr,
 * i.e. the interior-sheet speeds the 25 m/yr floor newly admits sit in the
 * green.
 */
export const RAMP_STOPS: RampStop[] = [
  { t: 0.0, color: [0.505882, 0.631373, 0.756863] },
  { t: 0.1, color: [0.533333, 0.752941, 0.815686] },
  { t: 0.18, color: [0.560784, 0.737255, 0.733333] },
  { t: 0.2, color: [0.639216, 0.745098, 0.54902] },
  { t: 0.6, color: [0.639216, 0.745098, 0.54902] },
  { t: 0.82, color: [0.921569, 0.796078, 0.545098] },
  { t: 0.93, color: [0.815686, 0.529412, 0.439216] },
  { t: 1.0, color: [0.74902, 0.380392, 0.415686] },
];

/** Map speed (m/yr) to normalized ramp position t in [0, 1], log scale. */
export function speedToT(
  speed: number,
  min = DEFAULT_SPEED_FLOOR,
  max = DEFAULT_SPEED_CAP,
): number {
  if (!(speed > 0) || !(min > 0) || !(max > min)) return 0;
  const t = Math.log(Math.max(min, Math.min(max, speed)) / min) / Math.log(max / min);
  return Math.max(0, Math.min(1, t));
}

/** Inverse of speedToT: t in [0, 1] -> speed in m/yr. */
export function tToSpeed(
  t: number,
  min = DEFAULT_SPEED_FLOOR,
  max = DEFAULT_SPEED_CAP,
): number {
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
export function rampCssGradient(steps = 12): string {
  const parts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    parts.push(`${rampCssColor(t)} ${(t * 100).toFixed(1)}%`);
  }
  return `linear-gradient(to right, ${parts.join(', ')})`;
}

/** Compact human label for a speed, e.g. 100 -> "100", 3000 -> "3k". */
export function formatSpeed(speed: number): string {
  if (speed >= 1000) {
    const k = speed / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return `${Math.round(speed)}`;
}

/**
 * Tick speeds for a log ramp over [min, max]: powers of ten inside the range
 * plus both endpoints, de-duplicated and sorted. Kept small (<= ~6 ticks) so
 * the labels never crowd.
 */
export function rampTicks(min = DEFAULT_SPEED_FLOOR, max = DEFAULT_SPEED_CAP): number[] {
  const ticks = new Set<number>([min, max]);
  for (let p = Math.ceil(Math.log10(min)); p <= Math.floor(Math.log10(max)); p++) {
    const v = Math.pow(10, p);
    if (v > min && v < max) ticks.add(v);
  }
  return [...ticks].sort((a, b) => a - b);
}
