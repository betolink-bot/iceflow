/**
 * Time-series modal: the dialog opened by clicking the map.
 *
 * Flow (all inside one modal, never blocking the particle renderer):
 *   click lon/lat -> open (loading) -> lookup.findCubes ->
 *     no cube: "No time-series cube covers this point"
 *     1+ cubes: reader.readTimeseries on the best cube(s) -> chart + summary
 *
 * Which cube: neighbouring cubes overlap at their edges, so a click can land
 * in several. All matches are read and the one with the most valid
 * observations is shown (mappin does the same); the others stay in the
 * "cube URL" line as alternatives.
 *
 * The chart has three views: default single-colour observations (with rolling
 * median), satellites (per-satellite colours, legend toggles and rolling
 * median), and a lazily fetched annual-composite view (fitted seasonal
 * sinusoid + annual velocity points). Satellite visibility is per-session
 * component state, never persisted.
 *
 * Clicking the map while the modal is open UPDATES it in place (same as
 * clicking a new point in the ITS_LIVE viewer): the modal is non-modal for the
 * map (no overlay blocking it) and the marker moves with the click. Escape and
 * the close button dismiss it.
 *
 * Independent of the particle renderer: it only needs the map's lon/lat
 * unprojection, passed in as a callback.
 */

import { findCubes } from '../data/timeseries/lookup';
import type { CubeMatch } from '../data/timeseries/lookup';
import { readTimeseries } from '../data/timeseries/reader';
import type { Timeseries } from '../data/timeseries/reader';
import { isTimeseriesError } from '../data/timeseries/reader';
import { buildAnnualSeries, getCompositeData } from '../data/timeseries/composite';
import type { CompositeData } from '../data/timeseries/composite';
import { timeseriesToCsv } from '../data/timeseries/csv';
import { createTimeseriesChart } from './timeseries-chart';

export interface TimeseriesModalOptions {
  /** Container the modal is appended to (usually #app). */
  root: HTMLElement;
  /**
   * Marker hook: called with the clicked point (and null on close) so the map
   * can show a small dot. Kept as callbacks so the modal never imports MapLibre.
   */
  onMarker?: (point: { lon: number; lat: number } | null) => void;
}

export interface TimeseriesModal {
  element: HTMLElement;
  /** Open (or update) the modal for a clicked point. */
  open(point: { lon: number; lat: number }): void;
  /** Close and clean up (removes the marker). */
  close(): void;
  isOpen(): boolean;
  destroy(): void;
}

type ViewMode = 'default' | 'satellite' | 'annual';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c);
  return node;
}

/** Format a lon/lat for the title: 4 decimals is ~10 m. */
export function formatLonLat(lon: number, lat: number): string {
  return `${lat.toFixed(4)}°, ${lon.toFixed(4)}°`;
}

/** Median of a numeric array (sorted copy; 0 for empty). */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Summary statistics shown under the chart. */
export function summarize(ts: Timeseries): {
  count: number;
  min: number;
  median: number;
  max: number;
  first: Date | null;
  last: Date | null;
} {
  const speeds = ts.observations.map((o) => o.speed);
  return {
    count: speeds.length,
    min: speeds.length ? Math.min(...speeds) : 0,
    median: median(speeds),
    max: speeds.length ? Math.max(...speeds) : 0,
    first: ts.observations[0]?.date ?? null,
    last: ts.observations[ts.observations.length - 1]?.date ?? null,
  };
}

/** ISO day for a Date, '' for null. */
function day(d: Date | null): string {
  return d ? d.toISOString().slice(0, 10) : '-';
}

export function createTimeseriesModal(options: TimeseriesModalOptions): TimeseriesModal {
  const { root, onMarker } = options;
  let open = false;
  let point: { lon: number; lat: number } | null = null;
  /** Request counter: a slow read for an older click must not overwrite. */
  let requestId = 0;
  /** Separate counter for the lazy annual-composite fetch. */
  let compositeRequestId = 0;
  let chartDestroy: (() => void) | null = null;

  const title = el('h2', { class: 'timeseries-title' });
  const subtitle = el('div', { class: 'timeseries-subtitle' });
  const body = el('div', { class: 'timeseries-body' });
  const footer = el('div', { class: 'timeseries-footer' });
  const closeBtn = el('button', { class: 'timeseries-close', type: 'button', 'aria-label': 'Close' }, ['×']);
  const downloadBtn = el('button', { class: 'timeseries-download', type: 'button' }, ['Download CSV']);

  const element = el('section', {
    class: 'timeseries-modal',
    role: 'dialog',
    'aria-modal': 'false',
    'aria-labelledby': 'timeseries-heading',
    hidden: '',
  }, [
    el('header', { class: 'timeseries-header' }, [
      el('div', {}, [title, subtitle]),
      closeBtn,
    ]),
    body,
    footer,
  ]);
  title.id = 'timeseries-heading';
  root.append(element);

  /** Latest successful read, for the CSV download and chart re-renders. */
  let latest: Timeseries | null = null;
  let currentOthers: CubeMatch[] = [];
  /** Rolling-median window for the chart (1 = off). */
  let rollingWindow = 1;
  /** Current chart view; errors stay on the previous view. */
  let viewMode: ViewMode = 'default';
  /** Per-session satellite visibility (component state only). */
  let hiddenSatellites = new Set<string>();
  /** Cached composite for the current cube (lazy). */
  let composite: CompositeData | null = null;
  let compositeError: string | null = null;
  /** Live chart host + its teardown. */
  let chartHost: HTMLElement | null = null;

  const clearChart = () => {
    chartDestroy?.();
    chartDestroy = null;
  };

  const setBody = (...children: (Node | string)[]) => {
    clearChart();
    body.replaceChildren(...children);
  };

  const loading = (text: string) => {
    chartHost = null;
    setBody(el('div', { class: 'timeseries-status loading' }, [text]));
  };

  const showError = (message: string, detail?: string) => {
    latest = null;
    currentOthers = [];
    composite = null;
    compositeError = null;
    compositeRequestId++;
    viewMode = 'default';
    hiddenSatellites = new Set();
    chartHost = null;
    footer.replaceChildren();
    downloadBtn.disabled = true;
    setBody(
      el('div', { class: 'timeseries-status error' }, [
        el('div', { class: 'timeseries-error' }, [message]),
        ...(detail ? [el('div', { class: 'timeseries-detail' }, [detail])] : []),
      ]),
    );
  };

  const loadComposite = async (ts: Timeseries) => {
    const id = ++compositeRequestId;
    const clicked = point;
    if (!clicked) return;
    loading('Loading annual composite data...');
    try {
      const data = await getCompositeData(ts.url, clicked);
      if (id !== compositeRequestId || latest !== ts) return;
      composite = data;
      compositeError = null;
      viewMode = 'annual';
      renderBody();
    } catch (err) {
      if (id !== compositeRequestId || latest !== ts) return;
      const message = err instanceof Error ? err.message : String(err);
      compositeError = `Annual composite unavailable: ${message}`;
      viewMode = 'default';
      renderBody();
    }
  };

  const renderBody = (focusSatellite?: string) => {
    const ts = latest;
    if (!ts) return;
    const s = summarize(ts);
    chartHost = el('div', { class: 'timeseries-chart-host' });

    const renderChart = (focusName?: string) => {
      if (!chartHost) return;
      clearChart();
      const annualSeries =
        viewMode === 'annual' && composite ? buildAnnualSeries(composite) : undefined;
      const chart = createTimeseriesChart(ts.observations, {
        rollingWindow,
        hiddenSatellites: [...hiddenSatellites],
        onToggleSatellite: (name) => {
          if (hiddenSatellites.has(name)) hiddenSatellites.delete(name);
          else hiddenSatellites.add(name);
          renderChart(name);
        },
        view: viewMode,
        annualSeries,
      });
      chartDestroy = chart.destroy;
      chartHost.replaceChildren(chart.element);
      if (focusName) {
        const item = [...chartHost.querySelectorAll('.chart-legend-item')].find(
          (node) => node.getAttribute('data-satellite') === focusName,
        ) as SVGElement | undefined;
        item?.focus();
      }
    };

    // Rolling-median window selector: re-renders just the chart.
    const windowSelect = el('select', { class: 'timeseries-window', 'aria-label': 'Rolling median window' });
    for (const [value, label] of [
      ['1', 'off'],
      ['5', '5 obs'],
      ['11', '11 obs'],
    ] as const) {
      const option = el('option', { value }, [label]);
      if (Number(value) === rollingWindow) option.selected = true;
      windowSelect.append(option);
    }
    windowSelect.addEventListener('change', () => {
      rollingWindow = Number(windowSelect.value);
      renderChart();
    });

    // Default / satellites / annual-composite view selector (annual fetch is lazy).
    const viewSelect = el('select', { class: 'timeseries-view', 'aria-label': 'Chart view' });
    for (const [value, label] of [
      ['default', 'Default'],
      ['satellite', 'Satellites'],
      ['annual', 'Annual composite'],
    ] as const) {
      const option = el('option', { value }, [label]);
      if (value === viewMode) option.selected = true;
      viewSelect.append(option);
    }
    viewSelect.addEventListener('change', () => {
      const requested = viewSelect.value as ViewMode;
      if (requested === 'default' || requested === 'satellite') {
        viewMode = requested;
        compositeError = null;
        renderBody();
        return;
      }
      if (composite) {
        viewMode = 'annual';
        compositeError = null;
        renderBody();
        return;
      }
      void loadComposite(ts);
    });

    setBody(
      chartHost,
      el('div', { class: 'timeseries-chart-options' }, [
        el('label', {}, ['Rolling median: ', windowSelect]),
        el('label', {}, ['View: ', viewSelect]),
      ]),
      ...(compositeError
        ? [el('div', { class: 'timeseries-composite-error', role: 'status' }, [compositeError])]
        : []),
      el('dl', { class: 'timeseries-summary' }, [
        el('div', {}, [el('dt', {}, ['Observations']), el('dd', {}, [String(s.count)])]),
        el('div', {}, [el('dt', {}, ['Min']), el('dd', {}, [`${s.min.toFixed(1)} m/yr`])]),
        el('div', {}, [el('dt', {}, ['Median']), el('dd', {}, [`${s.median.toFixed(1)} m/yr`])]),
        el('div', {}, [el('dt', {}, ['Max']), el('dd', {}, [`${s.max.toFixed(1)} m/yr`])]),
        el('div', {}, [el('dt', {}, ['Dates']), el('dd', {}, [`${day(s.first)} to ${day(s.last)}`])]),
      ]),
      el('div', { class: 'timeseries-detail' }, [
        `Cube: ${ts.url}`,
        el('br'),
        `Cell: x=${ts.cell.x.toFixed(1)} m, y=${ts.cell.y.toFixed(1)} m (EPSG:${ts.epsg}, index ${ts.cell.xIndex}, ${ts.cell.yIndex})`,
        ...(currentOthers.length
          ? [el('br'), `Overlapping cubes at this point: ${currentOthers.length} (showing the one with most observations)`]
          : []),
      ]),
    );
    renderChart(focusSatellite);
  };

  const showTimeseries = (ts: Timeseries, others: CubeMatch[]) => {
    latest = ts;
    currentOthers = others;
    viewMode = 'default';
    hiddenSatellites = new Set();
    composite = null;
    compositeError = null;
    compositeRequestId++;
    footer.replaceChildren(downloadBtn);
    downloadBtn.disabled = ts.observations.length === 0;
    renderBody();
  };

  const run = async (p: { lon: number; lat: number }) => {
    const id = ++requestId;
    compositeRequestId++;
    loading('Looking up the time-series cube...');
    const matches = findCubes(p.lon, p.lat);
    if (matches.length === 0) {
      showError('No time-series cube covers this point.');
      return;
    }
    loading(`Reading ${matches.length === 1 ? 'the cube' : `${matches.length} overlapping cubes`}...`);
    const results: Timeseries[] = [];
    const failures: string[] = [];
    for (const m of matches) {
      try {
        results.push(await readTimeseries(m.url, m.epsg, m.x, m.y));
      } catch (err) {
        // Keep going: an overlapping cube may still have data for the point.
        failures.push(
          `${m.url}: ${isTimeseriesError(err) ? err.message : String(err)}`,
        );
      }
      if (id !== requestId) return; // superseded by a newer click
    }
    if (id !== requestId) return;
    if (results.length === 0) {
      showError(
        'Could not read the time-series cube for this point.',
        failures.join('\n'),
      );
      return;
    }
    // All overlapping cubes hold the same cell; more valid observations wins.
    results.sort((a, b) => b.observations.length - a.observations.length);
    const best = results[0]!;
    showTimeseries(
      best,
      matches.filter((m) => m.url !== best.url),
    );
    if (best.observations.length === 0) {
      // Keep the chart frame (it explains the empty cell) but make the reason
      // explicit above it.
      body.prepend(
        el('div', { class: 'timeseries-status' }, ['The cube has no valid observations at this cell.']),
      );
    }
  };

  const openAt = (p: { lon: number; lat: number }) => {
    point = p;
    open = true;
    element.hidden = false;
    element.classList.add('visible');
    title.textContent = `Velocity time series at ${formatLonLat(p.lon, p.lat)}`;
    subtitle.textContent = 'ITS_LIVE datacube, 120 m grid';
    onMarker?.(p);
    void run(p);
  };

  const close = () => {
    open = false;
    requestId++; // cancel any in-flight read
    compositeRequestId++; // and any in-flight composite fetch
    element.hidden = true;
    element.classList.remove('visible');
    onMarker?.(null);
    clearChart();
    chartHost = null;
    latest = null;
    currentOthers = [];
    composite = null;
    compositeError = null;
    viewMode = 'default';
    hiddenSatellites = new Set();
    body.replaceChildren();
    footer.replaceChildren();
  };

  closeBtn.addEventListener('click', close);
  downloadBtn.addEventListener('click', () => {
    if (!latest || !point) return;
    const p = point;
    const csv = timeseriesToCsv(latest, p);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: `iceflow-timeseries-${p.lat.toFixed(4)}_${p.lon.toFixed(4)}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    // Revoke after the click has been handled.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  });

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && open) {
      close();
      event.stopPropagation();
    }
  };
  document.addEventListener('keydown', onKey);

  return {
    element,
    open: openAt,
    close,
    isOpen: () => open,
    destroy: () => {
      document.removeEventListener('keydown', onKey);
      clearChart();
      element.remove();
    },
  };
}
