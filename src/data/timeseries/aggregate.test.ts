/**
 * Unit tests for the chart aggregation: quantiles, monthly medians and band,
 * and the centred rolling median with shrinking edge windows.
 */

import { describe, expect, it } from 'vitest';
import { median, monthlyBand, monthlyMedian, quantile, rollingMedian } from './aggregate';
import type { DatedValue } from './aggregate';

function series(pairs: [string, number][]): DatedValue[] {
  return pairs.map(([date, speed]) => ({ date: new Date(`${date}T12:00:00Z`), speed }));
}

describe('quantile / median', () => {
  it('interpolates between sorted values', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.25)).toBe(1.75);
    expect(quantile([10], 0.75)).toBe(10);
  });

  it('is 0 for an empty array and clamps q', () => {
    expect(quantile([], 0.5)).toBe(0);
    expect(quantile([1, 2, 3], -1)).toBe(1);
    expect(quantile([1, 2, 3], 2)).toBe(3);
  });

  it('medians unsorted input without mutating it', () => {
    const input = [3, 1, 2];
    expect(median(input)).toBe(2);
    expect(input).toEqual([3, 1, 2]);
  });
});

describe('monthlyMedian', () => {
  it('groups by UTC month and takes the median speed', () => {
    const out = monthlyMedian(
      series([
        ['2020-01-05', 30],
        ['2020-01-20', 10],
        ['2020-01-28', 20],
        ['2020-02-02', 500],
        ['2020-02-20', 700],
      ]),
    );
    expect(out.map((p) => p.value)).toEqual([20, 600]);
    expect(out.map((p) => p.date.toISOString().slice(0, 7))).toEqual(['2020-01', '2020-02']);
  });

  it('dates each month at its middle observation, not the 1st', () => {
    // Three January observations: the middle date is the 20th.
    const out = monthlyMedian(
      series([
        ['2020-01-05', 1],
        ['2020-01-28', 2],
        ['2020-01-20', 3],
      ]),
    );
    expect(out[0]!.date.toISOString()).toBe('2020-01-20T12:00:00.000Z');
  });

  it('sorts months chronologically regardless of input order', () => {
    const out = monthlyMedian(
      series([
        ['2021-03-01', 3],
        ['2019-06-01', 1],
        ['2020-12-31', 2],
      ]),
    );
    expect(out.map((p) => p.value)).toEqual([1, 2, 3]);
  });

  it('is empty for no observations', () => {
    expect(monthlyMedian([])).toEqual([]);
  });
});

describe('monthlyBand', () => {
  it('computes p25 and p75 per month', () => {
    const out = monthlyBand(
      series([
        ['2020-01-01', 10],
        ['2020-01-02', 20],
        ['2020-01-03', 30],
        ['2020-01-04', 40],
        ['2020-01-05', 50],
      ]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.p25).toBe(20);
    expect(out[0]!.p75).toBe(40);
  });

  it('has a zero-width band for a single observation', () => {
    const out = monthlyBand(series([['2020-01-01', 42]]));
    expect(out[0]).toMatchObject({ p25: 42, p75: 42 });
  });
});

describe('rollingMedian', () => {
  it('centres an odd window and shrinks it at the edges', () => {
    // Window 5 (radius 2): index 0 sees [1,2,3] -> 2, index 1 sees [1..4] -> 2.5,
    // index 2 sees all five -> 3, index 3 sees [2..5] -> 3.5, index 4 sees [3,4,5] -> 4.
    expect(rollingMedian([1, 2, 3, 4, 5], 5)).toEqual([2, 2.5, 3, 3.5, 4]);
  });

  it('removes a single spike with window 5', () => {
    const out = rollingMedian([10, 10, 1000, 10, 10], 5);
    expect(out[2]).toBe(10);
  });

  it('is a copy for window 1 (or less) and keeps the length', () => {
    const input = [3, 1, 2];
    const out = rollingMedian(input, 1);
    expect(out).toEqual(input);
    expect(out).not.toBe(input);
    expect(rollingMedian(input, 0)).toEqual(input);
    expect(rollingMedian(input, 3)).toHaveLength(3);
  });

  it('treats an even window as the next odd one', () => {
    // 4 -> radius 2 -> a 5-wide window (same as 5 at the centre).
    expect(rollingMedian([1, 2, 3, 4, 5, 6, 7], 4)).toEqual(rollingMedian([1, 2, 3, 4, 5, 6, 7], 5));
  });

  it('is empty for an empty input', () => {
    expect(rollingMedian([], 5)).toEqual([]);
  });
});
