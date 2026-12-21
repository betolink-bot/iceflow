/**
 * CSV export of one point's time series.
 *
 * Format: `#` comment lines with the provenance (clicked point, cube, cell),
 * then a header row and one row per valid observation, oldest first. Plain
 * RFC 4180 fields (no field contains a comma today, but every text field goes
 * through the escaper so a future cube URL with one stays valid).
 */

import type { Timeseries } from './reader';

/** Escape one CSV field (quote when it contains a comma, quote or newline). */
export function csvField(value: string | number): string {
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** ISO date at day precision plus the time of day: 2024-05-01T12:34:56Z. */
export function isoDate(date: Date): string {
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().replace('.000', '');
}

/**
 * Render a time series as CSV text.
 *
 * @param ts the reader result
 * @param point optional clicked point metadata (lon/lat) for the header
 */
export function timeseriesToCsv(
  ts: Timeseries,
  point?: { lon: number; lat: number },
): string {
  const lines: string[] = [];
  lines.push('# IceFlow ITS_LIVE time series');
  if (point) lines.push(`# point_lonlat,${csvField(point.lon)},${csvField(point.lat)}`);
  lines.push(`# cube,${csvField(ts.url)}`);
  lines.push(`# epsg,${ts.epsg}`);
  lines.push(`# cell_x,${ts.cell.x},cell_y,${ts.cell.y}`);
  lines.push(`# x_index,${ts.cell.xIndex},y_index,${ts.cell.yIndex}`);
  lines.push(`# speed_units,${csvField(ts.units)}`);
  lines.push('date_utc,speed_m_per_yr,date_dt_days,time_index,satellite');
  for (const o of ts.observations) {
    lines.push(
      [isoDate(o.date), o.speed, o.days, o.timeIndex, o.satellite].map((v) => csvField(v)).join(','),
    );
  }
  // Trailing newline: POSIX text files end with one.
  return `${lines.join('\n')}\n`;
}
