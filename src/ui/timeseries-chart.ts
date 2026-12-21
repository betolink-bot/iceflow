/**
 * Hand-rolled SVG line chart for a velocity time series: no chart library.
 *
 * Draws the axes (time ticks on x, speed ticks on y), the line and points, and
 * a hover tooltip. The speed axis is logarithmic when the valid speeds span at
 * least `LOG_SPAN_DECADES` decades (typical: 10 to 1000 m/yr), linear
 * otherwise, so slow-ice points are not flattened onto the zero line.
 *
 * Pure DOM/SVG: works in jsdom for tests, no canvas, no WebGL.
 */

import type { SpeedObservation } from '../data/timeseries/reader';

export interface ChartOptions {
  width?: number;
  height?: number;
  /** Margin around the plot area. */
  margin?: { top: number; right: number; bottom: number; left: number };
  /** Span in decades above which the speed axis is logarithmic. */
  logSpanDecades?: number;
}

const DEFAULTS = {
  width: 560,
  height: 260,
  margin: { top: 12, right: 16, bottom: 34, left: 56 },
  logSpanDecades: 1.5,
};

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

/** Compact speed label: 1 decimal below 100, integers above. */
function speedLabel(v: number): string {
  if (v >= 100) return v.toFixed(0);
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
  const plotW = Math.max(1, width - margin.left - margin.right);
  const plotH = Math.max(1, height - margin.top - margin.bottom);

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
      if (!(s > 0)) return margin.top + plotH;
      const lo = Math.log10(sMin);
      const hi = Math.log10(sMax);
      const span = hi > lo ? hi - lo : 1;
      return margin.top + plotH - ((Math.log10(s) - lo) / span) * plotH;
    }
    const span = sMax > sMin ? sMax - sMin : 1;
    return margin.top + plotH - ((s - sMin) / span) * plotH;
  };

  // Axes frame.
  const frame = svg('rect', {
    x: margin.left,
    y: margin.top,
    width: plotW,
    height: plotH,
    class: 'chart-frame',
  });
  element.append(frame);

  // Y ticks + grid.
  const yTicks =
    scale === 'log'
      ? logTicks(sMin, sMax)
      : linearTicks(sMin, sMax);
  for (const v of yTicks) {
    const y = sy(v);
    element.append(svg('line', { x1: margin.left, x2: margin.left + plotW, y1: y, y2: y, class: 'chart-grid' }));
    element.append(
      svg('text', { x: margin.left - 6, y: y + 3, class: 'chart-tick', 'text-anchor': 'end' }, speedLabel(v)),
    );
  }
  element.append(
    svg(
      'text',
      { x: 12, y: margin.top + plotH / 2, class: 'chart-axis-label', transform: `rotate(-90 12 ${margin.top + plotH / 2})`, 'text-anchor': 'middle' },
      'Speed (m/yr)',
    ),
  );

  // X ticks (up to 5 evenly spaced dates).
  const xCount = Math.min(5, Math.max(2, Math.floor(plotW / 110)));
  for (let i = 0; i < xCount; i++) {
    const t = tMin + (spanMs * i) / (xCount - 1);
    const x = sx(t);
    element.append(svg('line', { x1: x, x2: x, y1: margin.top + plotH, y2: margin.top + plotH + 4, class: 'chart-tick-mark' }));
    element.append(
      svg(
        'text',
        { x, y: margin.top + plotH + 18, class: 'chart-tick', 'text-anchor': 'middle' },
        observations.length ? dateLabel(new Date(t), spanMs) : '',
      ),
    );
  }

  if (observations.length === 0) {
    element.append(
      svg(
        'text',
        { x: margin.left + plotW / 2, y: margin.top + plotH / 2, class: 'chart-empty', 'text-anchor': 'middle' },
        'No observations at this cell',
      ),
    );
    return { element, destroy: () => {} };
  }

  // Line + points.
  const path = observations.map((o, i) => `${i === 0 ? 'M' : 'L'}${sx(o.date.getTime())},${sy(o.speed)}`).join(' ');
  element.append(svg('path', { d: path, class: 'chart-line' }));

  // Hover: nearest point by time, tooltip with date + speed.
  const tooltip = svg('g', { class: 'chart-tooltip', visibility: 'hidden' });
  const tooltipBg = svg('rect', { rx: 4, class: 'chart-tooltip-bg' });
  const tooltipText = svg('text', { class: 'chart-tooltip-text' });
  tooltip.append(tooltipBg, tooltipText);
  const cursor = svg('circle', { r: 4, class: 'chart-cursor', visibility: 'hidden' });
  element.append(cursor, tooltip);

  const onMove = (event: MouseEvent) => {
    const rect = element.getBoundingClientRect();
    // Map client px -> viewBox units (the SVG scales with CSS).
    const vx = ((event.clientX - rect.left) / rect.width) * width;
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
    const label = `${tooltipDate(o.date)}  ${o.speed.toFixed(1)} m/yr`;
    const textW = label.length * 6.2 + 12;
    const tx = Math.min(Math.max(px - textW / 2, margin.left), margin.left + plotW - textW);
    const ty = Math.max(margin.top, py - 34);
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
