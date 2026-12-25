/**
 * Hand-rolled SVG line chart for a velocity time series: no chart library.
 *
 * What it draws, back to front:
 *   - a light frame, log/linear speed gridlines and labelled ticks,
 *   - the monthly p25-p75 band (optional, cheap),
 *   - the raw observations as satellite-coloured markers whose
 *     radius/opacity grow with speed (points only, no connecting line, to
 *     match the mappin aesthetic),
 *   - the monthly median as denser `.chart-line` points,
 *   - an optional centred rolling-median set of points,
 *   - a satellite colour legend (SVG, wraps into rows at the top),
 *   - a hover tooltip: date + speed + satellite of the nearest observation.
 *
 * The speed axis is logarithmic when the valid speeds span at least
 * `LOG_SPAN_DECADES` decades (typical: 10 to 1000 m/yr), linear otherwise, so
 * slow-ice points are not flattened onto the zero line.
 *
 * Pure DOM/SVG: works in jsdom for tests, no canvas, no WebGL.
 */

import { monthlyBand, monthlyMedian, rollingMedian } from '../data/timeseries/aggregate';
import type { SpeedObservation } from '../data/timeseries/reader';

export interface ChartMargin {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ChartOptions {
  width?: number;
  height?: number;
  /** Margin around the plot area (the legend is laid out inside it). */
  margin?: ChartMargin;
  /** Span in decades above which the speed axis is logarithmic. */
  logSpanDecades?: number;
  /**
   * Rolling-median window in observations drawn as an extra line.
   * 1 (or less) disables it.
   */
  rollingWindow?: number;
  /** Draw the monthly p25-p75 band (default true). */
  showBand?: boolean;
}

const DEFAULTS = {
  width: 760,
  height: 320,
  margin: { top: 10, right: 16, bottom: 36, left: 58 },
  logSpanDecades: 1.5,
  rollingWindow: 1,
  showBand: true,
};

/** One y tick: its value and whether it gets a text label. */
export interface ChartTick {
  value: number;
  labeled: boolean;
}

// --- satellite colours ---------------------------------------------------------

/**
 * Colour per satellite display name (see reader.satelliteName for the codes).
 * One hue family per satellite from the Nord aurora/frost tones; Landsat 8
 * differs from Landsat 4 there (both were blue), because a legend needs
 * distinct hues.
 */
const SATELLITE_COLORS: Readonly<Record<string, string>> = {
  'Sentinel 1': '#BF616A', // Nord11 red
  'Sentinel 2': '#D08770', // Nord12 orange
  'Landsat 4': '#81A1C1', // Nord10 frost blue
  'Landsat 5': '#A3BE8C', // Nord14 aurora green
  'Landsat 7': '#88C0D0', // Nord8 frost cyan
  'Landsat 8': '#B48EAD', // Nord15 aurora purple
  'Landsat 9': '#EBCB8B', // Nord13 aurora yellow
};

/**
 * Extra hues for unknown codes ("code 3"), picked deterministically. Nord
 * frost/aurora tints (55% hue + 45% Nord6) keep them light and distinct on
 * Nordic dark panels.
 */
const EXTRA_COLORS = ['#8FBCBB', '#B1C4D8', '#C4D4BB', '#CDBACD', '#D3A1A8', '#DDB6AB'];

/** Colour for a satellite name; empty names use the accent colour. */
export function satelliteColor(name: string): string {
  if (!name) return '#8FBCBB';
  const known = SATELLITE_COLORS[name];
  if (known) return known;
  // Stable hash so the same unknown code keeps its colour across re-renders.
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return EXTRA_COLORS[hash % EXTRA_COLORS.length]!;
}

// --- scales and ticks ----------------------------------------------------------

/** Pick the y scale for a set of speeds (log when they span decades). */
export function chooseSpeedScale(
  speeds: readonly number[],
  logSpanDecades = DEFAULTS.logSpanDecades,
): 'log' | 'linear' {
  const positive = speeds.filter((s) => s > 0);
  if (positive.length === 0) return 'linear';
  const min = Math.min(...positive);
  const max = Math.max(...positive);
  return Math.log10(max) - Math.log10(min) >= logSpanDecades ? 'log' : 'linear';
}

/** "Nice" tick values for a linear range: 1/2/5 * 10^k steps, ~4-6 ticks. */
export function linearTicks(min: number, max: number, target = 5): number[] {
  if (!(max > min)) return [min];
  const raw = (max - min) / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) {
    out.push(Number(v.toFixed(10)));
  }
  return out;
}

/** Decade ticks (1, 10, 100, ...) inside a log range. */
export function logTicks(min: number, max: number): number[] {
  if (!(max > min) || min <= 0) return [min];
  const out: number[] = [];
  for (let p = Math.floor(Math.log10(min)); p <= Math.ceil(Math.log10(max)); p++) {
    const v = Math.pow(10, p);
    if (v >= min && v <= max) out.push(v);
  }
  return out;
}

/**
 * Log ticks with minor steps: 1x, 2x, 3x and 5x each decade inside the range.
 * Decades and 3x values are labelled (the task's 100/300/1000/3000/10000
 * reading), 2x and 5x are unlabelled gridlines so the eye can interpolate.
 */
export function logTicksWithMinor(min: number, max: number): ChartTick[] {
  if (!(max > min) || min <= 0) return [{ value: min, labeled: true }];
  const factors: ReadonlyArray<readonly [number, boolean]> = [
    [1, true],
    [2, false],
    [3, true],
    [5, false],
  ];
  const out: ChartTick[] = [];
  for (let p = Math.floor(Math.log10(min)); p <= Math.ceil(Math.log10(max)); p++) {
    for (const [factor, labeled] of factors) {
      const value = factor * Math.pow(10, p);
      if (value >= min && value <= max) out.push({ value, labeled });
    }
  }
  return out;
}

// --- SVG helpers ----------------------------------------------------------------

/** SVG namespace element helper. */
function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Compact speed label: integers above 10, one decimal below. */
function speedLabel(v: number): string {
  if (v >= 10) return v.toFixed(0);
  if (v >= 1) return v.toFixed(1);
  return v.toFixed(2);
}

/** Short date label: years with month when the span is short. */
function dateLabel(d: Date, spanMs: number): string {
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  if (spanMs > 1000 * 86_400 * 365 * 3) return String(year);
  if (spanMs > 1000 * 86_400 * 120) return `${year}-${String(month).padStart(2, '0')}`;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Format a date for the tooltip. */
function tooltipDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** Max raw markers drawn; above this the markers are evenly sampled. */
const MAX_MARKERS = 2500;

/**
 * Render a chart element for the observations. Returns the SVG element (the
 * caller owns placement) and a `destroy` that removes the hover listeners.
 * An empty series renders the axes frame with a "no observations" label, so
 * the modal never shows a blank box.
 */
export function createTimeseriesChart(
  observations: readonly SpeedObservation[],
  options: ChartOptions = {},
): { element: SVGSVGElement; destroy: () => void } {
  const width = options.width ?? DEFAULTS.width;
  const height = options.height ?? DEFAULTS.height;
  const margin = options.margin ?? DEFAULTS.margin;
  const rollingWindow = options.rollingWindow ?? DEFAULTS.rollingWindow;
  const showBand = options.showBand ?? DEFAULTS.showBand;

  // Satellite legend: unique names in first-appearance order. Laid out first,
  // because it pushes the plot area down.
  const satellites: string[] = [];
  for (const o of observations) {
    if (o.satellite && !satellites.includes(o.satellite)) satellites.push(o.satellite);
  }
  const legendItemWidth = (name: string) => 10 + 6 * name.length + 14;
  const legendRows: { name: string; color: string; x: number }[][] = [];
  if (satellites.length) {
    let row: { name: string; color: string; x: number }[] = [];
    let x = 0;
    const available = Math.max(1, width - margin.left - margin.right);
    for (const name of satellites) {
      const w = legendItemWidth(name);
      if (row.length && x + w > available) {
        legendRows.push(row);
        row = [];
        x = 0;
      }
      row.push({ name, color: satelliteColor(name), x });
      x += w;
    }
    if (row.length) legendRows.push(row);
  }
  const legendH = legendRows.length * 14;
  const top = margin.top + (legendH ? legendH + 4 : 0);
  const plotW = Math.max(1, width - margin.left - margin.right);
  const plotH = Math.max(1, height - top - margin.bottom);

  const element = svg('svg', {
    class: 'timeseries-chart',
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    role: 'img',
    'aria-label': 'Velocity time series',
  });

  const times = observations.map((o) => o.date.getTime());
  const tMin = times.length ? Math.min(...times) : 0;
  const tMax = times.length ? Math.max(...times) : 1;
  const spanMs = Math.max(1, tMax - tMin);
  const speeds = observations.map((o) => o.speed);
  const scale = chooseSpeedScale(speeds, options.logSpanDecades);
  const positive = speeds.filter((s) => s > 0);
  const sMin = positive.length ? Math.min(...positive) : 0;
  const sMax = positive.length ? Math.max(...positive) : 1;

  // Data -> pixel transforms.
  const sx = (t: number) => margin.left + ((t - tMin) / spanMs) * plotW;
  const sy = (s: number) => {
    if (scale === 'log') {
      // Clamp non-positive speeds to the bottom of the axis (log undefined).
      if (!(s > 0)) return top + plotH;
      const lo = Math.log10(sMin);
      const hi = Math.log10(sMax);
      if (hi <= lo) return top + plotH / 2;
      return top + plotH - ((Math.log10(s) - lo) / (hi - lo)) * plotH;
    }
    const span = sMax > sMin ? sMax - sMin : 1;
    return top + plotH - ((s - sMin) / span) * plotH;
  };
  /** 0..1 position of a speed on the axis (marker size/opacity). */
  const speedT = (s: number) => {
    if (!(s > 0)) return 0;
    if (scale === 'log') {
      const lo = Math.log10(sMin);
      const hi = Math.log10(sMax);
      return hi > lo ? clamp01((Math.log10(s) - lo) / (hi - lo)) : 0.5;
    }
    return sMax > sMin ? clamp01((s - sMin) / (sMax - sMin)) : 0.5;
  };

  // Axes frame.
  element.append(
    svg('rect', {
      x: margin.left,
      y: top,
      width: plotW,
      height: plotH,
      class: 'chart-frame',
    }),
  );

  // Y ticks + grid.
  const yTicks: ChartTick[] =
    scale === 'log'
      ? logTicksWithMinor(sMin, sMax)
      : linearTicks(sMin, sMax).map((value) => ({ value, labeled: true }));
  for (const tick of yTicks) {
    const y = sy(tick.value);
    element.append(
      svg('line', {
        x1: margin.left,
        x2: margin.left + plotW,
        y1: y,
        y2: y,
        class: tick.labeled ? 'chart-grid' : 'chart-grid chart-grid-minor',
      }),
    );
    if (tick.labeled) {
      element.append(
        svg(
          'text',
          { x: margin.left - 6, y: y + 3, class: 'chart-tick', 'text-anchor': 'end' },
          speedLabel(tick.value),
        ),
      );
    }
  }
  element.append(
    svg(
      'text',
      {
        x: 12,
        y: top + plotH / 2,
        class: 'chart-axis-label',
        transform: `rotate(-90 12 ${top + plotH / 2})`,
        'text-anchor': 'middle',
      },
      'Speed (m/yr)',
    ),
  );

  if (observations.length === 0) {
    // X ticks (empty labels) keep the frame readable as an axis.
    const xCount = Math.min(6, Math.max(2, Math.floor(plotW / 110)));
    for (let i = 0; i < xCount; i++) {
      const x = margin.left + (plotW * i) / (xCount - 1);
      element.append(
        svg('line', {
          x1: x,
          x2: x,
          y1: top + plotH,
          y2: top + plotH + 4,
          class: 'chart-tick-mark',
        }),
      );
    }
    element.append(
      svg(
        'text',
        { x: margin.left + plotW / 2, y: top + plotH / 2, class: 'chart-empty', 'text-anchor': 'middle' },
        'No observations at this cell',
      ),
    );
    return { element, destroy: () => {} };
  }

  // --- monthly aggregation ---------------------------------------------------
  const monthly = monthlyMedian(observations);
  const band = showBand ? monthlyBand(observations) : [];

  // Band: p75 forward, p25 backward, closed.
  if (band.length >= 2) {
    const forward = band.map((b, i) => `${i === 0 ? 'M' : 'L'}${sx(b.date.getTime())},${sy(b.p75)}`);
    const backward = [...band]
      .reverse()
      .map((b) => `L${sx(b.date.getTime())},${sy(b.p25)}`);
    element.append(svg('path', { d: [...forward, ...backward, 'Z'].join(' '), class: 'chart-band' }));
  }

  // --- raw series ------------------------------------------------------------
  // Points only, no connecting line: this matches the mappin aesthetic, where
  // each observation is an independent dot. Markers are coloured by satellite
  // and sized/opacified by speed, sampled above MAX_MARKERS so an 11k series
  // stays a light DOM.
  const step = Math.max(1, Math.ceil(observations.length / MAX_MARKERS));
  const markers = svg('g', { class: 'chart-points' });
  for (let i = 0; i < observations.length; i += step) {
    const o = observations[i]!;
    const t = speedT(o.speed);
    markers.append(
      svg('circle', {
        cx: sx(o.date.getTime()),
        cy: sy(o.speed),
        r: (1.3 + 2.2 * t).toFixed(2),
        'fill-opacity': (0.35 + 0.45 * t).toFixed(2),
        fill: satelliteColor(o.satellite),
        class: 'chart-point',
        'data-satellite': o.satellite,
      }),
    );
  }
  element.append(markers);

  // --- rolling median --------------------------------------------------------
  // Drawn as points as well (never a line) so the chart keeps the mappin look.
  if (rollingWindow > 1) {
    const rolling = rollingMedian(speeds, rollingWindow);
    const rollingPoints = svg('g', { class: 'chart-rolling-points' });
    for (let i = 0; i < observations.length; i += Math.max(1, Math.ceil(observations.length / 240))) {
      rollingPoints.append(
        svg('circle', {
          cx: sx(observations[i]!.date.getTime()),
          cy: sy(rolling[i]!),
          r: 2.6,
          class: 'chart-rolling-point',
        }),
      );
    }
    element.append(rollingPoints);
  }

  // --- monthly median --------------------------------------------------------
  const monthlyPoints = svg('g', { class: 'chart-monthly-points' });
  for (const p of monthly) {
    monthlyPoints.append(
      svg('circle', {
        cx: sx(p.date.getTime()),
        cy: sy(p.value),
        r: 2.2,
        class: 'chart-line chart-monthly-point',
      }),
    );
  }
  element.append(monthlyPoints);

  // --- x ticks ---------------------------------------------------------------
  const xCount = Math.min(6, Math.max(2, Math.floor(plotW / 110)));
  for (let i = 0; i < xCount; i++) {
    const t = tMin + (spanMs * i) / (xCount - 1);
    const x = sx(t);
    element.append(
      svg('line', { x1: x, x2: x, y1: top + plotH, y2: top + plotH + 4, class: 'chart-tick-mark' }),
    );
    element.append(
      svg(
        'text',
        { x, y: top + plotH + 18, class: 'chart-tick', 'text-anchor': 'middle' },
        dateLabel(new Date(t), spanMs),
      ),
    );
  }

  // --- satellite legend ------------------------------------------------------
  if (legendRows.length) {
    const legend = svg('g', { class: 'satellite-legend' });
    legendRows.forEach((row, rowIndex) => {
      for (const item of row) {
        const g = svg('g', {
          class: 'chart-legend-item',
          'data-satellite': item.name,
          transform: `translate(${margin.left + item.x}, ${margin.top + rowIndex * 14})`,
        });
        g.append(
          svg('rect', { x: 0, y: 1, width: 8, height: 8, rx: 2, fill: item.color, class: 'chart-legend-swatch' }),
          svg('text', { x: 12, y: 9, class: 'chart-legend-label' }, item.name),
        );
        legend.append(g);
      }
    });
    element.append(legend);
  }

  // --- hover -----------------------------------------------------------------
  const tooltip = svg('g', { class: 'chart-tooltip', visibility: 'hidden' });
  const tooltipBg = svg('rect', { rx: 4, class: 'chart-tooltip-bg' });
  const tooltipText = svg('text', { class: 'chart-tooltip-text' });
  tooltip.append(tooltipBg, tooltipText);
  const cursor = svg('circle', { r: 4, class: 'chart-cursor', visibility: 'hidden' });
  element.append(cursor, tooltip);

  const onMove = (event: MouseEvent) => {
    const rect = element.getBoundingClientRect();
    // Map client px -> viewBox units (the SVG scales with CSS). jsdom has no
    // layout (rect is 0), so there 1 client px is treated as 1 viewBox unit.
    const vx = rect.width > 0 ? ((event.clientX - rect.left) / rect.width) * width : event.clientX;
    const t = tMin + ((vx - margin.left) / plotW) * spanMs;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < observations.length; i++) {
      const d = Math.abs(observations[i]!.date.getTime() - t);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    const o = observations[best]!;
    const px = sx(o.date.getTime());
    const py = sy(o.speed);
    const label = `${tooltipDate(o.date)}  ${o.speed.toFixed(1)} m/yr${o.satellite ? `  ${o.satellite}` : ''}`;
    const textW = label.length * 6.2 + 12;
    const tx = Math.min(Math.max(px - textW / 2, margin.left), margin.left + plotW - textW);
    const ty = Math.max(top, py - 34);
    tooltipText.textContent = label;
    tooltipText.setAttribute('x', String(tx + 6));
    tooltipText.setAttribute('y', String(ty + 14));
    tooltipBg.setAttribute('x', String(tx));
    tooltipBg.setAttribute('y', String(ty));
    tooltipBg.setAttribute('width', String(textW));
    tooltipBg.setAttribute('height', '20');
    tooltip.setAttribute('visibility', 'visible');
    cursor.setAttribute('cx', String(px));
    cursor.setAttribute('cy', String(py));
    cursor.setAttribute('fill', satelliteColor(o.satellite));
    cursor.setAttribute('visibility', 'visible');
  };
  const onLeave = () => {
    tooltip.setAttribute('visibility', 'hidden');
    cursor.setAttribute('visibility', 'hidden');
  };
  element.addEventListener('mousemove', onMove);
  element.addEventListener('mouseleave', onLeave);

  return {
    element,
    destroy: () => {
      element.removeEventListener('mousemove', onMove);
      element.removeEventListener('mouseleave', onLeave);
    },
  };
}
