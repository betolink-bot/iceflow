/**
 * Unit tests for the time-series modal controller (jsdom): open/close state,
 * the no-cube error path, title formatting, summary statistics and the
 * request-id guard (a slow read for an older click must not overwrite a newer
 * one). The real Zarr read is stubbed so this stays fast and offline; the
 * browser smoke test covers the real network path.
 */

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Timeseries } from '../data/timeseries/reader';

const findCubes = vi.fn();
const readTimeseries = vi.fn();
const getCompositeData = vi.fn();

vi.mock('../data/timeseries/lookup', () => ({
  findCubes: (...args: unknown[]) => findCubes(...args),
}));

vi.mock('../data/timeseries/reader', async (importOriginal) => {
  const original = await importOriginal<typeof import('../data/timeseries/reader')>();
  return {
    ...original,
    readTimeseries: (...args: unknown[]) => readTimeseries(...args),
  };
});

vi.mock('../data/timeseries/composite', async (importOriginal) => {
  const original = await importOriginal<typeof import('../data/timeseries/composite')>();
  return {
    ...original,
    getCompositeData: (...args: unknown[]) => getCompositeData(...args),
  };
});

const { createTimeseriesModal, formatLonLat, median, summarize } = await import('./timeseries-modal');

function ts(overrides: Partial<Timeseries> = {}): Timeseries {
  return {
    url: 'https://example.com/cube.zarr/',
    epsg: 3413,
    cell: { xIndex: 1, yIndex: 2, x: 120, y: 240 },
    units: 'meter/year',
    totalTimeSteps: 3,
    observations: [
      { date: new Date('2015-01-01T00:00:00Z'), speed: 100, days: 6, timeIndex: 0, satellite: 'Landsat 8' },
      { date: new Date('2016-01-01T00:00:00Z'), speed: 300, days: 12, timeIndex: 1, satellite: 'Sentinel 2' },
      { date: new Date('2017-01-01T00:00:00Z'), speed: 200, days: 12, timeIndex: 2, satellite: 'Sentinel 1' },
    ],
    ...overrides,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let root: HTMLElement;

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
  findCubes.mockReset();
  readTimeseries.mockReset();
  getCompositeData.mockReset();
});

afterEach(() => {
  root.remove();
  vi.restoreAllMocks();
});

describe('formatLonLat / median / summarize', () => {
  it('formats the title coordinates', () => {
    expect(formatLonLat(-49.5, 69.2)).toBe('69.2000°, -49.5000°');
  });

  it('computes the median for odd and even lengths', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });

  it('summarizes a series', () => {
    const s = summarize(ts());
    expect(s).toMatchObject({ count: 3, min: 100, median: 200, max: 300 });
    expect(s.first?.toISOString()).toBe('2015-01-01T00:00:00.000Z');
    expect(s.last?.toISOString()).toBe('2017-01-01T00:00:00.000Z');
  });
});

describe('createTimeseriesModal', () => {
  it('starts hidden and opens with the clicked point in the title', async () => {
    findCubes.mockReturnValue([]);
    const marker = vi.fn();
    const modal = createTimeseriesModal({ root, onMarker: marker });
    expect(modal.isOpen()).toBe(false);
    expect(modal.element.hidden).toBe(true);

    modal.open({ lon: -49.5, lat: 69.2 });
    expect(modal.isOpen()).toBe(true);
    expect(modal.element.hidden).toBe(false);
    expect(marker).toHaveBeenCalledWith({ lon: -49.5, lat: 69.2 });
    expect(modal.element.querySelector('.timeseries-title')?.textContent).toContain('69.2000°, -49.5000°');

    await flush();
    expect(modal.element.querySelector('.timeseries-status.error')?.textContent).toContain(
      'No time-series cube covers this point',
    );
    modal.destroy();
  });

  it('renders the chart and summary for a successful read', async () => {
    findCubes.mockReturnValue([{ url: 'https://example.com/cube.zarr/', epsg: 3413, x: 120, y: 240 }]);
    readTimeseries.mockResolvedValue(ts());
    const modal = createTimeseriesModal({ root });
    modal.open({ lon: -49.5, lat: 69.2 });
    await flush();
    await flush();

    expect(modal.element.querySelector('.timeseries-chart')).toBeTruthy();
    expect(modal.element.querySelector('.chart-monthly-point')).toBeTruthy();
    expect(modal.element.querySelector('.satellite-legend')).toBeNull();
    const fills = new Set(
      [...modal.element.querySelectorAll('.chart-point')].map((p) => p.getAttribute('fill')),
    );
    expect(fills).toEqual(new Set(['var(--chart-point)']));
    expect(modal.element.querySelector('.timeseries-summary')?.textContent).toContain('300.0 m/yr');
    expect(modal.element.querySelector('.timeseries-detail')?.textContent).toContain(
      'https://example.com/cube.zarr/',
    );
    expect(modal.element.querySelector('.timeseries-detail')?.textContent).toContain('EPSG:3413');
    const download = modal.element.querySelector('.timeseries-download') as HTMLButtonElement;
    expect(download.disabled).toBe(false);
    modal.destroy();
  });

  it('keeps the newest click when an older read resolves later', async () => {
    findCubes.mockImplementation((_lon: number, lat: number) =>
      lat === 1
        ? [{ url: 'https://example.com/slow.zarr/', epsg: 3413, x: 0, y: 0 }]
        : [{ url: 'https://example.com/fast.zarr/', epsg: 3413, x: 0, y: 0 }],
    );
    let resolveSlow: (value: Timeseries) => void = () => {};
    readTimeseries.mockImplementation((url: string) =>
      url.includes('slow')
        ? new Promise<Timeseries>((resolve) => (resolveSlow = resolve))
        : Promise.resolve(ts({ url, observations: [] })),
    );
    const modal = createTimeseriesModal({ root });
    modal.open({ lon: 0, lat: 1 }); // slow
    modal.open({ lon: 0, lat: 2 }); // fast, wins
    await flush();
    await flush();
    expect(modal.element.querySelector('.timeseries-detail')?.textContent).toContain('fast.zarr');

    // The stale read resolves after: the modal must not switch back to it.
    resolveSlow(ts({ url: 'https://example.com/slow.zarr/' }));
    await flush();
    await flush();
    expect(modal.element.querySelector('.timeseries-detail')?.textContent).toContain('fast.zarr');
    expect(modal.element.querySelector('.timeseries-detail')?.textContent).not.toContain('slow.zarr');
    modal.destroy();
  });

  it('re-renders the chart when the rolling-median window changes', async () => {
    findCubes.mockReturnValue([{ url: 'https://example.com/cube.zarr/', epsg: 3413, x: 120, y: 240 }]);
    readTimeseries.mockResolvedValue(ts());
    const modal = createTimeseriesModal({ root });
    modal.open({ lon: -49.5, lat: 69.2 });
    await flush();
    await flush();

    expect(modal.element.querySelector('.chart-rolling-points')).toBeNull();
    const select = modal.element.querySelector('.timeseries-window') as HTMLSelectElement;
    expect(select).toBeTruthy();
    select.value = '5';
    select.dispatchEvent(new Event('change'));
    const rolling = modal.element.querySelector('.chart-rolling-points');
    expect(rolling).toBeTruthy();
    expect(rolling!.querySelectorAll('circle.chart-rolling-point').length).toBeGreaterThan(0);
    // The monthly median points are unchanged by the toggle.
    expect(modal.element.querySelector('.chart-monthly-point')).toBeTruthy();
    modal.destroy();
  });

  it('offers default, satellites and annual composite chart views', async () => {
    findCubes.mockReturnValue([{ url: 'https://example.com/cube.zarr/', epsg: 3413, x: 120, y: 240 }]);
    readTimeseries.mockResolvedValue(ts());
    const modal = createTimeseriesModal({ root });
    modal.open({ lon: -49.5, lat: 69.2 });
    await flush();
    await flush();

    const select = modal.element.querySelector('.timeseries-view') as HTMLSelectElement;
    expect(select.value).toBe('default');
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['default', 'Default'],
      ['satellite', 'Satellites'],
      ['annual', 'Annual composite'],
    ]);
    modal.destroy();
  });

  it('toggles satellite points from the legend in satellites view', async () => {
    findCubes.mockReturnValue([{ url: 'https://example.com/cube.zarr/', epsg: 3413, x: 120, y: 240 }]);
    readTimeseries.mockResolvedValue(ts());
    const modal = createTimeseriesModal({ root });
    modal.open({ lon: -49.5, lat: 69.2 });
    await flush();
    await flush();

    const select = modal.element.querySelector('.timeseries-view') as HTMLSelectElement;
    select.value = 'satellite';
    select.dispatchEvent(new Event('change'));
    expect(modal.element.querySelector('.satellite-legend')).toBeTruthy();
    const satelliteFills = new Set(
      [...modal.element.querySelectorAll('.chart-point')].map((p) => p.getAttribute('fill')),
    );
    expect(satelliteFills.size).toBeGreaterThanOrEqual(2);

    expect(modal.element.querySelectorAll('.chart-point[data-satellite="Landsat 8"]')).toHaveLength(1);
    const item = modal.element.querySelector('.chart-legend-item[data-satellite="Landsat 8"]')!;
    item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(modal.element.querySelectorAll('.chart-point[data-satellite="Landsat 8"]')).toHaveLength(0);
    // Other satellites stay, and the hidden legend entry remains with its colour.
    expect(modal.element.querySelectorAll('.chart-point[data-satellite="Sentinel 2"]')).toHaveLength(1);
    const hiddenItem = modal.element.querySelector('.chart-legend-item[data-satellite="Landsat 8"]')!;
    expect(hiddenItem.getAttribute('data-hidden')).toBe('true');
    expect(hiddenItem.getAttribute('aria-pressed')).toBe('false');
    expect(hiddenItem.querySelector('.chart-legend-swatch')?.getAttribute('fill')).toBe('#B48EAD');

    // Keyboard activation toggles it back on.
    hiddenItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(modal.element.querySelectorAll('.chart-point[data-satellite="Landsat 8"]')).toHaveLength(1);
    const shownItem = modal.element.querySelector('.chart-legend-item[data-satellite="Landsat 8"]')!;
    expect(shownItem.getAttribute('data-hidden')).toBe('false');
    modal.destroy();
  });

  it('lazily loads the annual composite and switches views on success', async () => {
    findCubes.mockReturnValue([{ url: 'https://example.com/cube.zarr/', epsg: 3413, x: 120, y: 240 }]);
    readTimeseries.mockResolvedValue(ts());
    getCompositeData.mockResolvedValue({
      url: 'https://example.com/composite.zarr',
      v: [100, 200],
      time: [new Date(Date.UTC(2020, 5, 1)), new Date(Date.UTC(2021, 5, 1))],
      vAmp: 10,
      vPhase: 100,
      cell: { xIndex: 0, yIndex: 0, x: 0, y: 0 },
    });
    const modal = createTimeseriesModal({ root });
    modal.open({ lon: -49.5, lat: 69.2 });
    await flush();
    await flush();
    expect(getCompositeData).not.toHaveBeenCalled();

    const select = modal.element.querySelector('.timeseries-view') as HTMLSelectElement;
    select.value = 'annual';
    select.dispatchEvent(new Event('change'));
    expect(modal.element.querySelector('.timeseries-status.loading')).toBeTruthy();
    expect(getCompositeData).toHaveBeenCalledWith('https://example.com/cube.zarr/', {
      lon: -49.5,
      lat: 69.2,
    });
    await flush();
    await flush();

    expect(modal.element.querySelector('.timeseries-status.loading')).toBeNull();
    expect(modal.element.querySelectorAll('.chart-fitted-point').length).toBeGreaterThan(0);
    expect(modal.element.querySelectorAll('.chart-annual-point')).toHaveLength(2);
    expect(modal.element.querySelector('.chart-monthly-point')).toBeNull();
    expect(modal.element.querySelector('.satellite-legend')).toBeNull();
    expect(modal.element.querySelectorAll('.chart-backdrop-point').length).toBeGreaterThan(0);
    expect(modal.element.querySelectorAll('path, polyline')).toHaveLength(0);
    expect((modal.element.querySelector('.timeseries-view') as HTMLSelectElement).value).toBe('annual');

    // Switching back restores the default chart without refetching.
    const back = modal.element.querySelector('.timeseries-view') as HTMLSelectElement;
    back.value = 'default';
    back.dispatchEvent(new Event('change'));
    expect(modal.element.querySelector('.chart-monthly-point')).toBeTruthy();
    expect(modal.element.querySelector('.chart-fitted-point')).toBeNull();
    expect(getCompositeData).toHaveBeenCalledTimes(1);
    modal.destroy();
  });

  it('shows a non-blocking error line and stays on the default view when the composite fails', async () => {
    findCubes.mockReturnValue([{ url: 'https://example.com/cube.zarr/', epsg: 3413, x: 120, y: 240 }]);
    readTimeseries.mockResolvedValue(ts());
    getCompositeData.mockRejectedValue(new Error('HTTP 404 for composite'));
    const modal = createTimeseriesModal({ root });
    modal.open({ lon: -49.5, lat: 69.2 });
    await flush();
    await flush();

    const select = modal.element.querySelector('.timeseries-view') as HTMLSelectElement;
    select.value = 'annual';
    select.dispatchEvent(new Event('change'));
    await flush();
    await flush();

    const error = modal.element.querySelector('.timeseries-composite-error');
    expect(error?.textContent).toContain('Annual composite unavailable');
    expect(error?.textContent).toContain('HTTP 404 for composite');
    // The chart remains usable and the view stays default (not the error state).
    expect(modal.element.querySelector('.timeseries-chart')).toBeTruthy();
    expect(modal.element.querySelector('.chart-monthly-point')).toBeTruthy();
    expect(modal.element.querySelector('.chart-fitted-point')).toBeNull();
    expect((modal.element.querySelector('.timeseries-view') as HTMLSelectElement).value).toBe('default');
    expect(modal.element.querySelector('.timeseries-status.error')).toBeNull();
    modal.destroy();
  });

  it('reports a failed read as a typed error with the cube URL', async () => {
    findCubes.mockReturnValue([{ url: 'https://example.com/broken.zarr/', epsg: 3413, x: 0, y: 0 }]);
    readTimeseries.mockRejectedValue(new Error('HTTP 403'));
    const modal = createTimeseriesModal({ root });
    modal.open({ lon: 0, lat: 0 });
    await flush();
    await flush();
    const error = modal.element.querySelector('.timeseries-status.error');
    expect(error?.textContent).toContain('Could not read');
    expect(error?.textContent).toContain('broken.zarr');
    modal.destroy();
  });

  it('closes on Escape and on the close button, clearing the marker', async () => {
    findCubes.mockReturnValue([]);
    const marker = vi.fn();
    const modal = createTimeseriesModal({ root, onMarker: marker });
    modal.open({ lon: 1, lat: 2 });
    await flush();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(modal.isOpen()).toBe(false);
    expect(modal.element.hidden).toBe(true);
    expect(marker).toHaveBeenLastCalledWith(null);

    modal.open({ lon: 1, lat: 2 });
    await flush();
    (modal.element.querySelector('.timeseries-close') as HTMLButtonElement).click();
    expect(modal.isOpen()).toBe(false);
    modal.destroy();
  });
});
