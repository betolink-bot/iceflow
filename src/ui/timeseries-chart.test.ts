/**
 * Unit tests for the SVG time-series chart (jsdom): scale choice, tick
 * generation, and the rendered elements (line path, points, empty state).
 */

// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { chooseSpeedScale, createTimeseriesChart, linearTicks, logTicks } from './timeseries-chart';
import type { SpeedObservation } from '../data/timeseries/reader';

function obs(speeds: number[]): SpeedObservation[] {
  return speeds.map((speed, i) => ({
    date: new Date(Date.UTC(2015 + i, 0, 1)),
    speed,
    days: 6,
    timeIndex: i,
  }));
}

describe('chooseSpeedScale', () => {
  it('is logarithmic when the speeds span decades', () => {
    expect(chooseSpeedScale([1, 10, 100, 1000])).toBe('log');
  });

  it('is linear for a narrow range', () => {
    expect(chooseSpeedScale([100, 120, 150])).toBe('linear');
  });

  it('is linear when there are no positive speeds', () => {
    expect(chooseSpeedScale([0, 0])).toBe('linear');
    expect(chooseSpeedScale([])).toBe('linear');
  });
});

describe('linearTicks', () => {
  it('produces 1/2/5 * 10^k steps inside the range', () => {
    const ticks = linearTicks(0, 100);
    expect(ticks.length).toBeGreaterThan(2);
    for (const t of ticks) {
      expect(t).toBeGreaterThanOrEqual(0);
      expect(t).toBeLessThanOrEqual(100);
    }
  });

  it('degenerates for an empty range', () => {
    expect(linearTicks(5, 5)).toEqual([5]);
  });
});

describe('logTicks', () => {
  it('returns the decades inside the range', () => {
    expect(logTicks(2, 2000)).toEqual([10, 100, 1000]);
  });

  it('returns the min for a non-positive or empty range', () => {
    expect(logTicks(0, 10)).toEqual([0]);
    expect(logTicks(5, 5)).toEqual([5]);
  });
});

describe('createTimeseriesChart', () => {
  it('renders an SVG with a line path and the axis frame', () => {
    const { element, destroy } = createTimeseriesChart(obs([10, 100, 50, 300]));
    expect(element.tagName.toLowerCase()).toBe('svg');
    expect(element.querySelector('.chart-frame')).toBeTruthy();
    const path = element.querySelector('.chart-line');
    expect(path).toBeTruthy();
    // One move + 3 line commands for 4 observations.
    expect(path!.getAttribute('d')!.match(/[ML]/g)).toHaveLength(4);
    expect(element.querySelectorAll('.chart-grid').length).toBeGreaterThan(0);
    destroy();
  });

  it('renders the empty state for no observations', () => {
    const { element } = createTimeseriesChart([]);
    expect(element.querySelector('.chart-empty')).toBeTruthy();
    expect(element.querySelector('.chart-line')).toBeNull();
  });
});
