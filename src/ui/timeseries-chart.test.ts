/**
 * Unit tests for the SVG time-series chart (jsdom): scale choice, tick
 * generation, satellite colours/filtering, and the rendered elements (raw
 * points, monthly median, rolling median, toggle legend, annual composite
 * view, tooltip, empty state). Points only: no band or connecting paths.
 */

// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import {
  chooseSpeedScale,
  createTimeseriesChart,
  filterBySatellites,
  linearTicks,
  logTicks,
  logTicksWithMinor,
  satelliteColor,
  satellitesOf,
} from './timeseries-chart';
import type { SpeedObservation } from '../data/timeseries/reader';

const SATELLITES = ['Landsat 8', 'Sentinel 2', 'Sentinel 1'];

function obs(speeds: number[]): SpeedObservation[] {
  return speeds.map((speed, i) => ({
    date: new Date(Date.UTC(2015 + i, 0, 1)),
    speed,
    days: 6,
    timeIndex: i,
    satellite: SATELLITES[i % SATELLITES.length]!,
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

describe('logTicksWithMinor', () => {
  it('labels decades and 3x, adds unlabelled 2x/5x gridlines', () => {
    const ticks = logTicksWithMinor(100, 10000);
    expect(ticks.filter((t) => t.labeled).map((t) => t.value)).toEqual([
      100, 300, 1000, 3000, 10000,
    ]);
    expect(ticks.map((t) => t.value)).toContain(200);
    expect(ticks.map((t) => t.value)).toContain(5000);
    expect(ticks.find((t) => t.value === 200)?.labeled).toBe(false);
  });

  it('keeps only ticks inside the range', () => {
    for (const t of logTicksWithMinor(120, 900)) {
      expect(t.value).toBeGreaterThanOrEqual(120);
      expect(t.value).toBeLessThanOrEqual(900);
    }
  });

  it('degenerates for a non-positive or empty range', () => {
    expect(logTicksWithMinor(0, 10)).toEqual([{ value: 0, labeled: true }]);
    expect(logTicksWithMinor(5, 5)).toEqual([{ value: 5, labeled: true }]);
  });
});

describe('satelliteColor', () => {
  it('gives each known satellite a distinct colour', () => {
    const names = ['Sentinel 1', 'Sentinel 2', 'Landsat 5', 'Landsat 7', 'Landsat 8', 'Landsat 9'];
    const colors = names.map(satelliteColor);
    expect(new Set(colors).size).toBe(names.length);
    expect(satelliteColor('Landsat 8')).toBe(satelliteColor('Landsat 8'));
  });

  it('is stable for unknown codes and falls back to the accent for empty', () => {
    expect(satelliteColor('code 3')).toBe(satelliteColor('code 3'));
    expect(satelliteColor('')).toBe('#8FBCBB');
  });
});

describe('satellite filtering', () => {
  it('extracts unique satellite names in first-appearance order, skipping empty', () => {
    const data: SpeedObservation[] = [
      { date: new Date(), speed: 1, days: 1, timeIndex: 0, satellite: 'Sentinel 2' },
      { date: new Date(), speed: 2, days: 1, timeIndex: 1, satellite: '' },
      { date: new Date(), speed: 3, days: 1, timeIndex: 2, satellite: 'Landsat 8' },
      { date: new Date(), speed: 4, days: 1, timeIndex: 3, satellite: 'Sentinel 2' },
    ];
    expect(satellitesOf(data)).toEqual(['Sentinel 2', 'Landsat 8']);
    expect(satellitesOf([])).toEqual([]);
  });

  it('filters out hidden satellites', () => {
    const data = obs([10, 20, 30, 40]);
    expect(filterBySatellites(data, ['Landsat 8']).map((o) => o.satellite)).toEqual([
      'Sentinel 2',
      'Sentinel 1',
    ]);
    expect(filterBySatellites(data, []).length).toBe(4);
    expect(filterBySatellites(data, SATELLITES).length).toBe(0);
  });
});

describe('createTimeseriesChart', () => {
  it('renders the default view with one point colour and no satellite legend', () => {
    const { element, destroy } = createTimeseriesChart(obs([10, 100, 50, 300]));
    expect(element.tagName.toLowerCase()).toBe('svg');
    expect(element.querySelector('.chart-frame')).toBeTruthy();
    // The monthly median is drawn as points, never a connecting trace.
    expect(element.querySelector('.chart-monthly-point')).toBeTruthy();
    expect(element.querySelectorAll('path, polyline')).toHaveLength(0);
    expect(element.querySelectorAll('.chart-point').length).toBe(4);
    const fills = new Set(
      [...element.querySelectorAll('.chart-point')].map((p) => p.getAttribute('fill')),
    );
    expect(fills.size).toBe(1); // single colour in the default view
    expect([...fills][0]).toBe('var(--chart-point)');
    expect(element.querySelector('.satellite-legend')).toBeNull();
    expect(element.querySelectorAll('.chart-grid').length).toBeGreaterThan(0);
    destroy();
  });

  it('colours points per satellite and shows the legend in satellites view', () => {
    const { element } = createTimeseriesChart(obs([10, 100, 50, 300]), {
      view: 'satellite',
    });
    const points = [...element.querySelectorAll('.chart-point')];
    expect(points.length).toBe(4);
    const fills = new Set(points.map((p) => p.getAttribute('fill')));
    expect(fills.size).toBe(3); // one per satellite
    expect(element.querySelector('.satellite-legend')).toBeTruthy();
  });

  it('draws a labelled minor grid for a log speed range', () => {
    const { element } = createTimeseriesChart(obs([10, 100, 1000, 3000, 10000]));
    expect(element.querySelectorAll('.chart-grid-minor').length).toBeGreaterThan(0);
    const labels = [...element.querySelectorAll('.chart-tick')].map((t) => t.textContent);
    expect(labels).toContain('100');
    expect(labels).toContain('300');
    expect(labels).toContain('1000');
  });

  it('draws points only: no band or connected data path even with many months', () => {
    const many: SpeedObservation[] = [];
    for (let m = 0; m < 6; m++) {
      for (const speed of [10 + m, 20 + m, 30 + m]) {
        many.push({
          date: new Date(Date.UTC(2020, m, 10)),
          speed,
          days: 6,
          timeIndex: many.length,
          satellite: 'Landsat 8',
        });
      }
    }
    const { element } = createTimeseriesChart(many);
    expect(element.querySelector('.chart-band')).toBeNull();
    expect(element.querySelectorAll('path, polyline')).toHaveLength(0);
    expect(element.querySelector('.chart-monthly-point')).toBeTruthy();
  });

  it('adds rolling-median points only when a window is set', () => {
    const data = obs([100, 1000, 100, 1000, 100]);
    expect(createTimeseriesChart(data).element.querySelector('.chart-rolling-points')).toBeNull();
    const { element } = createTimeseriesChart(data, { rollingWindow: 5 });
    const rolling = element.querySelector('.chart-rolling-points');
    expect(rolling).toBeTruthy();
    expect(rolling!.querySelectorAll('circle.chart-rolling-point').length).toBeGreaterThan(0);
    expect(element.querySelectorAll('path.chart-rolling-line')).toHaveLength(0);
  });

  it('builds a legend with one entry per satellite and a speed-scaled marker', () => {
    const { element } = createTimeseriesChart(obs([10, 100]), { view: 'satellite' });
    const items = [...element.querySelectorAll('.chart-legend-item')];
    expect(items.map((i) => i.getAttribute('data-satellite'))).toEqual(['Landsat 8', 'Sentinel 2']);
    const points = [...element.querySelectorAll('.chart-point')];
    // Faster observation: bigger marker.
    expect(Number(points[1]!.getAttribute('r'))).toBeGreaterThan(Number(points[0]!.getAttribute('r')));
  });

  it('hides points for hidden satellites while keeping every legend entry dimmed', () => {
    const { element } = createTimeseriesChart(obs([10, 100, 50, 300]), {
      view: 'satellite',
      hiddenSatellites: ['Landsat 8'],
    });
    expect(element.querySelectorAll('.chart-point[data-satellite="Landsat 8"]')).toHaveLength(0);
    expect(element.querySelectorAll('.chart-point[data-satellite="Sentinel 2"]').length).toBeGreaterThan(0);
    const items = [...element.querySelectorAll('.chart-legend-item')];
    expect(items.map((i) => i.getAttribute('data-satellite'))).toEqual(SATELLITES);
    const hidden = element.querySelector('.chart-legend-item[data-satellite="Landsat 8"]')!;
    expect(hidden.getAttribute('data-hidden')).toBe('true');
    expect(hidden.getAttribute('aria-pressed')).toBe('false');
    // Swatch colour is still present when hidden.
    expect(hidden.querySelector('.chart-legend-swatch')?.getAttribute('fill')).toBe(satelliteColor('Landsat 8'));
    expect(element.querySelector('.chart-legend-item[data-satellite="Sentinel 2"]')?.getAttribute('data-hidden')).toBe('false');
  });

  it('wires the legend toggle to click and keyboard activation', () => {
    const toggled: string[] = [];
    const { element } = createTimeseriesChart(obs([10, 100]), {
      view: 'satellite',
      onToggleSatellite: (name) => toggled.push(name),
    });
    const item = element.querySelector('.chart-legend-item[data-satellite="Landsat 8"]')!;
    expect(item.getAttribute('tabindex')).toBe('0');
    expect(item.getAttribute('role')).toBe('button');
    item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    item.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(toggled).toEqual(['Landsat 8', 'Landsat 8', 'Landsat 8']);
  });

  it('renders the annual composite as fitted points behind annual points', () => {
    const { element } = createTimeseriesChart([], {
      view: 'annual',
      annualSeries: {
        annualDates: [new Date(Date.UTC(2020, 6, 1)), new Date(Date.UTC(2021, 6, 1))],
        annualV: [100, 200],
        fittedDates: [new Date(Date.UTC(2020, 0, 1)), new Date(Date.UTC(2020, 6, 1))],
        fittedV: [80, 110],
      },
    });
    expect(element.querySelectorAll('path, polyline')).toHaveLength(0);
    expect(element.querySelectorAll('.chart-fitted-point').length).toBe(2);
    expect(element.querySelectorAll('.chart-annual-point').length).toBe(2);
    const fitted = element.querySelector('.chart-fitted-points')!;
    const annual = element.querySelector('.chart-annual-points')!;
    expect(fitted.compareDocumentPosition(annual) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(element.querySelector('.satellite-legend')).toBeNull();
  });

  it('draws raw observations as a faded single-colour backdrop in annual view', () => {
    const { element } = createTimeseriesChart(obs([10, 100, 50, 300]), {
      view: 'annual',
      annualSeries: {
        annualDates: [new Date(Date.UTC(2020, 6, 1)), new Date(Date.UTC(2021, 6, 1))],
        annualV: [100, 200],
        fittedDates: [new Date(Date.UTC(2020, 0, 1)), new Date(Date.UTC(2020, 6, 1))],
        fittedV: [80, 110],
      },
    });
    const backdrop = [...element.querySelectorAll('.chart-backdrop-point')];
    expect(backdrop.length).toBe(4);
    expect(new Set(backdrop.map((p) => p.getAttribute('fill'))).size).toBe(1);
    expect(backdrop[0]!.getAttribute('fill')).toBe('var(--chart-point)');
    expect(backdrop[0]!.getAttribute('fill-opacity')).toBe('0.25');
    expect(element.querySelector('.satellite-legend')).toBeNull();
  });

  it('shows date, speed and satellite in the hover tooltip', () => {
    const { element, destroy } = createTimeseriesChart(obs([10, 100, 50, 300]));
    element.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 100, bubbles: true }));
    const tooltip = element.querySelector('.chart-tooltip')!;
    expect(tooltip.getAttribute('visibility')).toBe('visible');
    expect(tooltip.textContent).toContain('m/yr');
    expect(tooltip.textContent).toContain('Landsat 8');
    element.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
    expect(tooltip.getAttribute('visibility')).toBe('hidden');
    destroy();
  });

  it('renders the empty state for no observations', () => {
    const { element } = createTimeseriesChart([]);
    expect(element.querySelector('.chart-empty')).toBeTruthy();
    expect(element.querySelector('.chart-monthly-point')).toBeNull();
    expect(element.querySelector('.satellite-legend')).toBeNull();
  });
});
