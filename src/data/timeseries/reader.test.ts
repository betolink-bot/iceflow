/**
 * Unit tests for the time-series reader's pure pieces: nearest-index search
 * over the cube axes, CF time-unit parsing/conversion (ns/us/ms/s, bigint),
 * missing-value handling and the v3 dtype shim.
 *
 * The network half of the reader (zarrita over S3) is covered by
 * scripts/probe-timeseries.ts and the browser smoke test, not here.
 */

import { describe, expect, it } from 'vitest';
import {
  TimeseriesError,
  dateFromUnits,
  isTimeseriesError,
  missingValue,
  nearestCell,
  nearestIndex,
  normalizeDataType,
  parseTimeUnits,
  satelliteName,
  stringAt,
  toNumbers,
} from './reader';

describe('nearestIndex', () => {
  const asc = [0, 10, 20, 30, 40];
  const desc = [40, 30, 20, 10, 0];

  it('finds the nearest element on an ascending axis', () => {
    expect(nearestIndex(asc, -5)).toBe(0);
    expect(nearestIndex(asc, 4)).toBe(0);
    expect(nearestIndex(asc, 6)).toBe(1);
    expect(nearestIndex(asc, 25)).toBe(2); // tie -> lower index
    expect(nearestIndex(asc, 26)).toBe(3);
    expect(nearestIndex(asc, 999)).toBe(4);
  });

  it('works on a descending axis (the cube y axis)', () => {
    expect(nearestIndex(desc, 999)).toBe(0);
    expect(nearestIndex(desc, 25)).toBe(1); // tie -> earlier element in axis order
    expect(nearestIndex(desc, 24)).toBe(2);
    expect(nearestIndex(desc, -1)).toBe(4);
  });

  it('handles single-element and empty axes', () => {
    expect(nearestIndex([7], 3)).toBe(0);
    expect(nearestIndex([], 3)).toBeNull();
  });
});

describe('nearestCell', () => {
  it('returns the index and the cell centre', () => {
    const cell = nearestCell([0, 120, 240], [360, 240, 120, 0], 130, 250);
    expect(cell).toEqual({ xIndex: 1, yIndex: 1, x: 120, y: 240 });
  });

  it('is null for an empty axis', () => {
    expect(nearestCell([], [0, 1], 0, 0)).toBeNull();
  });
});

describe('parseTimeUnits / dateFromUnits', () => {
  const cases: [string, number | bigint, string][] = [
    ['nanoseconds since 1970-01-01', 1_500_000_000_000_000_000n, '2017-07-14T02:40:00.000Z'],
    ['microseconds since 1970-01-01', 1_500_000_000_000_000, '2017-07-14T02:40:00.000Z'],
    ['milliseconds since 1970-01-01', 1_500_000_000_000, '2017-07-14T02:40:00.000Z'],
    ['seconds since 1970-01-01', 1_500_000_000, '2017-07-14T02:40:00.000Z'],
    ['days since 1970-01-01', 17_362, '2017-07-15T00:00:00.000Z'],
  ];

  for (const [units, value, iso] of cases) {
    it(`converts ${units}`, () => {
      expect(dateFromUnits(value, units).toISOString()).toBe(iso);
    });
  }

  it('accepts plural and singular unit names', () => {
    expect(parseTimeUnits('nanoseconds since 1970-01-01')).toBe('nanosecond');
    expect(parseTimeUnits('nanosecond since 1970-01-01')).toBe('nanosecond');
    expect(parseTimeUnits(' seconds since 1970-01-01')).toBe('second');
  });

  it('rejects unsupported units with a typed error', () => {
    for (const units of ['fortnights since 1970-01-01', 'months since 1970-01-01', undefined]) {
      try {
        dateFromUnits(1, units);
        expect.unreachable(`should throw for ${units}`);
      } catch (err) {
        expect(isTimeseriesError(err)).toBe(true);
        expect((err as TimeseriesError).code).toBe('invalid-units');
      }
    }
  });

  it('rejects a non-1970 epoch instead of shifting silently', () => {
    expect(() => dateFromUnits(1, 'seconds since 2000-01-01')).toThrow(/epoch/i);
  });
});

describe('missingValue', () => {
  it('reads missing_value / _FillValue and defaults to -32767', () => {
    expect(missingValue({ attrs: { missing_value: -32767 } })).toBe(-32767);
    expect(missingValue({ attrs: { _FillValue: -9999 } })).toBe(-9999);
    expect(missingValue({ attrs: {} })).toBe(-32767);
  });
});

describe('toNumbers', () => {
  it('converts bigint and number arrays to Float64Array', () => {
    const out = toNumbers([1n, 2n, 3n]);
    expect(out).toBeInstanceOf(Float64Array);
    expect(Array.from(out)).toEqual([1, 2, 3]);
  });
});

describe('satelliteName / stringAt', () => {
  it('maps the cube codes to short satellite names', () => {
    expect(satelliteName('8')).toBe('Landsat 8');
    expect(satelliteName('9')).toBe('Landsat 9');
    expect(satelliteName('5')).toBe('Landsat 5');
    expect(satelliteName('2A')).toBe('Sentinel 2');
    expect(satelliteName('1B')).toBe('Sentinel 1');
  });

  it('trims fixed-length padding and falls back to "code N"', () => {
    expect(satelliteName('8  ')).toBe('Landsat 8');
    expect(satelliteName('8\0\0')).toBe('Landsat 8');
    expect(satelliteName('3')).toBe('code 3');
    expect(satelliteName('2D')).toBe('code 2D');
  });

  it('is empty for an empty code (cube without satellite data)', () => {
    expect(satelliteName('')).toBe('');
    expect(satelliteName(' \0 ')).toBe('');
  });

  it('reads string chunks through .get or by index', () => {
    const v3Chunk = { length: 2, get: (i: number) => (i === 0 ? '2A' : '8') };
    expect(stringAt(v3Chunk, 0)).toBe('2A');
    expect(stringAt(v3Chunk, 1)).toBe('8');
    expect(stringAt(['9', '7'], 1)).toBe('7');
    expect(stringAt(['9'], 5)).toBe('');
  });
});

describe('normalizeDataType', () => {
  it('maps v3 string dtypes to v2 names and leaves numbers alone', () => {
    expect(normalizeDataType({ name: 'fixed_length_utf32', configuration: { length_bytes: 8 } })).toBe('v2:U2');
    expect(normalizeDataType({ name: 'fixed_length_utf8', configuration: { length_bytes: 5 } })).toBe('v2:S5');
    expect(normalizeDataType({ name: 'variable_length_utf8' })).toBe('string');
    expect(normalizeDataType('int16')).toBe('int16');
    expect(normalizeDataType({ name: 'float32' })).toEqual({ name: 'float32' });
  });
});
