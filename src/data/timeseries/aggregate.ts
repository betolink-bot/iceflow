/**
 * Aggregation for the time-series chart: monthly medians, a monthly p25-p75
 * band and a centred rolling median.
 *
 * Pure and dependency-free (the chart stays a rendering concern), so every
 * function here is unit-tested directly. Dates are grouped in UTC: the cube's
 * dates are UTC instants, so a local-time zone must not shift a January
 * observation into December.
 */

/** One aggregated point: a representative date and a speed value. */
export interface SeriesPoint {
  date: Date;
  value: number;
}

/** One month's interquartile band. */
export interface BandPoint {
  date: Date;
  p25: number;
  p75: number;
}

/** The minimum an observation needs to be aggregated. */
export interface DatedValue {
  date: Date;
  speed: number;
}

/** Sorted copy of an array of numbers (the input is never mutated). */
function sorted(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

/**
 * Linear-interpolated quantile of a SORTED array, q in [0, 1].
 * Returns 0 for an empty array.
 */
export function quantile(sortedValues: readonly number[], q: number): number {
  const n = sortedValues.length;
  if (n === 0) return 0;
  const pos = (n - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sortedValues[lo]! + (sortedValues[hi]! - sortedValues[lo]!) * (pos - lo);
}

/** Median of unsorted values (0 for empty). */
export function median(values: readonly number[]): number {
  return quantile(sorted(values), 0.5);
}

/** UTC month key, e.g. 2015-01. */
function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Middle timestamp of a group (mean of the two middle for an even count). */
function middleTime(dates: readonly Date[]): number {
  const times = dates.map((d) => d.getTime()).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return times.length % 2 ? times[mid]! : (times[mid - 1]! + times[mid]!) / 2;
}

/** Group observations by UTC month, preserving nothing about the input order. */
function byMonth(observations: readonly DatedValue[]): Map<string, DatedValue[]> {
  const groups = new Map<string, DatedValue[]>();
  for (const o of observations) {
    const key = monthKey(o.date);
    const group = groups.get(key);
    if (group) group.push(o);
    else groups.set(key, [o]);
  }
  return groups;
}

/**
 * Monthly median speed, one point per UTC month, oldest first.
 *
 * The point's date is the middle observation date of the month (not the 1st)
 * so the line sits where the data actually is; a month with an even number of
 * observations uses the mean of its two middle dates.
 */
export function monthlyMedian(observations: readonly DatedValue[]): SeriesPoint[] {
  const out: SeriesPoint[] = [];
  for (const group of byMonth(observations).values()) {
    out.push({
      date: new Date(middleTime(group.map((o) => o.date))),
      value: median(group.map((o) => o.speed)),
    });
  }
  return out.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/**
 * Monthly p25-p75 band, one point per UTC month, oldest first. Same date rule
 * as monthlyMedian. Cheap: one sorted copy per month.
 */
export function monthlyBand(observations: readonly DatedValue[]): BandPoint[] {
  const out: BandPoint[] = [];
  for (const group of byMonth(observations).values()) {
    const speeds = sorted(group.map((o) => o.speed));
    out.push({
      date: new Date(middleTime(group.map((o) => o.date))),
      p25: quantile(speeds, 0.25),
      p75: quantile(speeds, 0.75),
    });
  }
  return out.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/**
 * Centred rolling median with shrinking windows at the edges.
 *
 * `window` is treated as odd (`2 * floor(window / 2) + 1`): with 5, index i
 * uses the up to 5 values in [i - 2, i + 2], so the first and last values are
 * medians of 3 instead of 5 (never of a padded or wrapped window). A window
 * of 1 (or less) returns a copy of the input.
 */
export function rollingMedian(values: readonly number[], window: number): number[] {
  const w = Math.max(1, Math.floor(window));
  if (w === 1 || values.length === 0) return [...values];
  const radius = Math.floor(w / 2);
  return values.map((_, i) =>
    median(values.slice(Math.max(0, i - radius), Math.min(values.length, i + radius + 1))),
  );
}
