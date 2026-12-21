/**
 * Unit tests for the CSV export: header/provenance comments, field escaping
 * and one row per observation.
 */

import { describe, expect, it } from 'vitest';
import { csvField, isoDate, timeseriesToCsv } from './csv';
import type { Timeseries } from './reader';

const TS: Timeseries = {
  url: 'https://example.com/a,b.zarr/',
  epsg: 3413,
  cell: { xIndex: 47, yIndex: 486, x: -178627.5, y: -2270212.5 },
  units: 'meter/year',
  totalTimeSteps: 3,
  observations: [
    { date: new Date('2020-01-02T03:04:05Z'), speed: 123.5, days: 12, timeIndex: 2, satellite: 'Landsat 8' },
    { date: new Date('2021-02-03T04:05:06Z'), speed: 456.25, days: 6, timeIndex: 0, satellite: 'Sentinel 2' },
  ],
};

describe('csvField', () => {
  it('leaves plain values alone', () => {
    expect(csvField('abc')).toBe('abc');
    expect(csvField(12.5)).toBe('12.5');
  });

  it('quotes commas, quotes and newlines', () => {
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('a\nb')).toBe('"a\nb"');
  });
});

describe('isoDate', () => {
  it('formats UTC and drops the .000 milliseconds', () => {
    expect(isoDate(new Date('2020-01-02T03:04:05Z'))).toBe('2020-01-02T03:04:05Z');
    expect(isoDate(new Date('2020-01-02T03:04:05.123Z'))).toBe('2020-01-02T03:04:05.123Z');
  });

  it('is empty for an invalid date', () => {
    expect(isoDate(new Date(Number.NaN))).toBe('');
  });
});

describe('timeseriesToCsv', () => {
  const csv = timeseriesToCsv(TS, { lon: -49.5, lat: 69.2 });
  const lines = csv.split('\n');

  it('starts with provenance comments', () => {
    expect(lines[0]).toBe('# IceFlow ITS_LIVE time series');
    expect(csv).toContain('# point_lonlat,-49.5,69.2');
    // The comma in the URL is escaped, so the line stays one CSV field.
    expect(csv).toContain('# cube,"https://example.com/a,b.zarr/"');
    expect(csv).toContain('# epsg,3413');
    expect(csv).toContain('# cell_x,-178627.5,cell_y,-2270212.5');
    expect(csv).toContain('# x_index,47,y_index,486');
    expect(csv).toContain('# speed_units,meter/year');
  });

  it('has a header and one row per observation, oldest first', () => {
    expect(lines).toContain('date_utc,speed_m_per_yr,date_dt_days,time_index,satellite');
    const rows = lines.filter((l) => l && !l.startsWith('#') && !l.startsWith('date_utc'));
    expect(rows).toEqual([
      '2020-01-02T03:04:05Z,123.5,12,2,Landsat 8',
      '2021-02-03T04:05:06Z,456.25,6,0,Sentinel 2',
    ]);
  });

  it('ends with a newline', () => {
    expect(csv.endsWith('\n')).toBe(true);
  });
});
