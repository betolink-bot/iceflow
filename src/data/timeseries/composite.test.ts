import { describe, expect, it } from 'vitest';
import {
  buildAnnualSeries,
  dateToDecimalYear,
  fittedSeries,
  generateDenseDates,
  getCompositeUrl,
  midYearDates,
  regionFromLonLat,
  sineval,
} from './composite';
import type { CompositeData } from './composite';

const GREENLAND_CUBE =
  'https://its-live-data.s3.amazonaws.com/datacubes/timeseries/v2.2-s1-excluded/ITS_LIVE_vel_EPSG3413_G0120_X-153650_Y-2242600.zarr/';

function composite(overrides: Partial<CompositeData> = {}): CompositeData {
  return {
    url: 'https://example.com/composite.zarr',
    v: [100, 200],
    time: [new Date(Date.UTC(2020, 5, 15)), new Date(Date.UTC(2021, 5, 15))],
    vAmp: 10,
    vPhase: 100,
    cell: { xIndex: 0, yIndex: 0, x: 0, y: 0 },
    ...overrides,
  };
}

describe('getCompositeUrl', () => {
  it('resolves a time-series cube to the legacy 100 km tile covering the marker', () => {
    expect(getCompositeUrl(GREENLAND_CUBE, { lon: -49.5, lat: 69.2 })).toBe(
      'https://its-live-data.s3.amazonaws.com/composites/annual/v2-updated-september2025/N60W040/ITS_LIVE_velocity_EPSG3413_120m_X-150000_Y-2250000.zarr',
    );
  });

  it('needs a marker and a known EPSG for a time-series cube', () => {
    expect(getCompositeUrl(GREENLAND_CUBE)).toBe('');
    expect(
      getCompositeUrl('https://example.com/datacubes/timeseries/no-epsg.zarr', { lon: 0, lat: 0 }),
    ).toBe('');
  });

  it('maps regular datacube paths directly onto composites/annual', () => {
    expect(
      getCompositeUrl(
        'https://its-live-data.s3.amazonaws.com/datacubes/v2-updated-october2024/N60W040/ITS_LIVE_vel_EPSG3413_G0120_X-1_Y-2.zarr',
      ),
    ).toBe(
      'https://its-live-data.s3.amazonaws.com/composites/annual/v2-updated-september2025/N60W040/ITS_LIVE_velocity_EPSG3413_120m_X-1_Y-2.zarr',
    );
  });

  it('formats 10-degree tile regions from the centre lon/lat', () => {
    expect(regionFromLonLat(-48.8, 69.4)).toBe('N60W040');
    expect(regionFromLonLat(16.1, 78.2)).toBe('N70E010');
    expect(regionFromLonLat(-72, -8)).toBe('S00W070');
  });
});

describe('sineval / dateToDecimalYear', () => {
  it('computes decimal years in UTC', () => {
    expect(dateToDecimalYear(new Date(Date.UTC(2020, 0, 1)))).toBe(2020);
    expect(dateToDecimalYear(new Date(Date.UTC(2021, 0, 1)))).toBe(2021);
  });

  it('evaluates the ITS_LIVE seasonal sinusoid formula', () => {
    const jan1 = new Date(Date.UTC(2020, 0, 1));
    expect(sineval(100, 0, jan1)).toBeCloseTo(100, 10);
    expect(sineval(0, 123, jan1)).toBeCloseTo(0, 10);

    const date = new Date(Date.UTC(2020, 4, 17));
    const expected = 12.5 * Math.sin((dateToDecimalYear(date) + 0.25 - 145 / 365.25) * 2 * Math.PI);
    expect(sineval(12.5, 145, date)).toBeCloseTo(expected, 10);
  });
});

describe('fittedSeries', () => {
  const annualDates = [new Date(Date.UTC(2020, 6, 1)), new Date(Date.UTC(2021, 6, 1))];

  it('interpolates annual velocities and adds the seasonal term', () => {
    const dates = [
      new Date(Date.UTC(2020, 6, 1)),
      new Date(Date.UTC(2021, 0, 1)),
      new Date(Date.UTC(2021, 6, 1)),
    ];
    const out = fittedSeries([100, 200], annualDates, 10, 100, dates);
    const x0 = dateToDecimalYear(annualDates[0]!);
    const x1 = dateToDecimalYear(annualDates[1]!);
    const annualAt = dates.map((d) => {
      const t = (dateToDecimalYear(d) - x0) / (x1 - x0);
      return 100 + t * (200 - 100);
    });
    const expected = annualAt.map((annual, i) => annual + sineval(10, 100, dates[i]!));
    out.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 9));
  });

  it('drops the seasonal term for fill (NaN) amplitude or phase', () => {
    expect(fittedSeries([100, 200], annualDates, NaN, 0, annualDates)).toEqual([100, 200]);
    expect(fittedSeries([100, 200], annualDates, 10, NaN, annualDates)).toEqual([100, 200]);
  });

  it('is empty for an empty annual series', () => {
    expect(fittedSeries([], [], 10, 0, annualDates)).toEqual([]);
    expect(fittedSeries([], annualDates, 10, 0, annualDates)).toEqual([]);
  });
});

describe('buildAnnualSeries', () => {
  it('puts annual velocities at mid-year UTC dates and samples the fit densely', () => {
    const series = buildAnnualSeries(composite());
    expect(series.annualDates.map((d) => d.toISOString().slice(0, 10))).toEqual([
      '2020-07-01',
      '2021-07-01',
    ]);
    expect(series.annualV).toEqual([100, 200]);
    expect(series.fittedDates).toHaveLength(500);
    expect(series.fittedV).toHaveLength(500);
    expect(series.fittedDates[0]!.toISOString()).toBe('2020-01-01T00:00:00.000Z');
    expect(series.fittedDates[499]!.toISOString()).toBe('2021-07-01T00:00:00.000Z');
    expect(series.fittedV.every(Number.isFinite)).toBe(true);
  });

  it('keeps annual points but omits the fit when amp/phase are fill or points are few', () => {
    const noAmp = buildAnnualSeries(composite({ vAmp: NaN }));
    expect(noAmp.annualV).toEqual([100, 200]);
    expect(noAmp.fittedDates).toEqual([]);
    expect(noAmp.fittedV).toEqual([]);

    const oneYear = buildAnnualSeries(composite({ v: [100], time: [new Date(Date.UTC(2020, 5, 15))] }));
    expect(oneYear.annualV).toEqual([100]);
    expect(oneYear.fittedDates).toEqual([]);
  });
});

describe('date helpers', () => {
  it('maps mid-year dates and dense date ranges', () => {
    expect(midYearDates([new Date(Date.UTC(2020, 0, 1))])[0]!.toISOString()).toBe(
      '2020-07-01T00:00:00.000Z',
    );
    const dense = generateDenseDates(new Date(Date.UTC(2020, 0, 1)), new Date(Date.UTC(2020, 0, 5)), 5);
    expect(dense).toHaveLength(5);
    expect(dense[2]!.toISOString()).toBe('2020-01-03T00:00:00.000Z');
  });
});
