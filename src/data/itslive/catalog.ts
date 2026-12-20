/**
 * ITS_LIVE region catalog.
 *
 * Source: public S3 bucket, no auth. Each region is a pair of Cloud-Optimized
 * GeoTIFFs (vx, vy; `v` for validation only), 120 m grid, NoData -32767,
 * metres/year.
 *
 * IMPORTANT: the regions do NOT share a CRS. Every COG declares its own CRS in
 * its GeoKey directory (EPSG:3413 for most Arctic regions, Antarctic
 * stereographic for the southern ones, various UTM zones elsewhere). Nothing in
 * this module assumes a CRS: it is read from the file headers at open time
 * (see cog-reader.ts `CogInfo.epsg` and data/crs.ts).
 *
 * The per-region `center`/`zoom` are only a starting camera position; the data
 * grid, CRS and extent always come from the COGs themselves.
 */

import { DEFAULT_SPEED_CAP, DEFAULT_SPEED_FLOOR } from '../../color-ramp';

export interface DatasetDescriptor {
  /** Stable dataset id shown in the UI. */
  id: string;
  title: string;
  /** Region hint (for the default view). */
  region: RegionDescriptor;
  /** Velocity units, metres per year. */
  units: string;
  /** NoData value used by the rasters (verified from the headers). */
  noData: number;
  /** URL of each component COG. `v` exists for validation only. */
  components: Record<'vx' | 'vy' | 'v', string>;
  /**
   * Speed range used by the color ramp (m/yr): values below `min` (the speed
   * floor) are not drawn, `max` is the top of the log scale.
   */
  magnitudeRange: { min: number; max: number };
  /** Time span of the composite climatology. */
  timeSpan: { start: string; end: string };
}

export interface RegionDescriptor {
  /** RGI region id, e.g. RGI05A. */
  id: string;
  /** Human name, e.g. "Greenland". */
  name: string;
  /** Default map center (lon, lat). */
  center: { lon: number; lat: number };
  /** Default zoom. */
  zoom: number;
  /** COG URLs for this region. `v` is optional and only used for validation. */
  components: Record<'vx' | 'vy' | 'v', string>;
}

export const ITSLIVE_BUCKET =
  'https://its-live-data.s3.amazonaws.com/velocity_mosaic/v2.1/static/cog/';

/** RGI region ids with a v2.1 120 m mosaic in the bucket. */
export const RGI_REGION_IDS = [
  'RGI01A',
  'RGI02A',
  'RGI03A',
  'RGI04A',
  'RGI05A',
  'RGI06A',
  'RGI07A',
  'RGI08A',
  'RGI09A',
  'RGI10A',
  'RGI11A',
  'RGI12A',
  'RGI14A',
  'RGI17A',
  'RGI18A',
  'RGI19A',
] as const;

export type RgiRegionId = (typeof RGI_REGION_IDS)[number];

function cogUrl(region: string, component: 'vx' | 'vy' | 'v'): string {
  return `${ITSLIVE_BUCKET}ITS_LIVE_velocity_120m_${region}_0000_V02.1_${component}.tif`;
}

function region(
  id: RgiRegionId,
  name: string,
  center: { lon: number; lat: number },
  zoom: number,
): RegionDescriptor {
  return {
    id,
    name,
    center,
    zoom,
    components: { vx: cogUrl(id, 'vx'), vy: cogUrl(id, 'vy'), v: cogUrl(id, 'v') },
  };
}

/**
 * All 16 regions. Names follow the RGI region grouping; centres are inside
 * each mosaic's extent and zooms are chosen so the region spans a few overview
 * levels (never full resolution).
 */
export const REGIONS: RegionDescriptor[] = [
  region('RGI01A', 'Alaska', { lon: -150, lat: 61 }, 1.4),
  region('RGI02A', 'Western Canada & US', { lon: -121.5, lat: 49 }, 2.2),
  region('RGI03A', 'Arctic Canada North', { lon: -90, lat: 75 }, 1.6),
  region('RGI04A', 'Arctic Canada South', { lon: -95, lat: 70 }, 1.8),
  region('RGI05A', 'Greenland', { lon: -42, lat: 72 }, 1.6),
  region('RGI06A', 'Iceland', { lon: -19, lat: 64.8 }, 4.4),
  region('RGI07A', 'Svalbard & Jan Mayen', { lon: 16, lat: 78.2 }, 3.0),
  region('RGI08A', 'Scandinavia', { lon: 8, lat: 61.5 }, 3.8),
  region('RGI09A', 'Russian Arctic', { lon: 100, lat: 76 }, 1.8),
  region('RGI10A', 'North Asia', { lon: 100, lat: 49 }, 2.6),
  region('RGI11A', 'Central Europe', { lon: 10.5, lat: 46.2 }, 6.0),
  region('RGI12A', 'Caucasus & Middle East', { lon: 42.8, lat: 43.2 }, 5.2),
  region('RGI14A', 'Central Asia', { lon: 75, lat: 38.5 }, 4.4),
  region('RGI17A', 'South Asia West', { lon: 74, lat: 35.5 }, 5.0),
  region('RGI18A', 'South Asia East', { lon: 86, lat: 28.5 }, 4.8),
  region('RGI19A', 'Low Latitudes', { lon: -72, lat: -8 }, 4.0),
];

const BY_ID = new Map(REGIONS.map((r) => [r.id, r]));

/** Look up a region by RGI id. */
export function getRegion(id: string): RegionDescriptor | undefined {
  return BY_ID.get(id);
}

/** Dataset metadata shared by all regions (the CRS lives in the COGs). */
const DATASET_DEFAULTS = {
  units: 'm/yr',
  noData: -32767,
  // Defaults from src/color-ramp.ts; the UI can change them at runtime.
  magnitudeRange: { min: DEFAULT_SPEED_FLOOR, max: DEFAULT_SPEED_CAP },
  timeSpan: { start: '2014-01-01', end: '2024-12-31' },
} as const;

/** Wrap a region into the dataset descriptor the app/worker consume. */
export function datasetFor(region: RegionDescriptor): DatasetDescriptor {
  return {
    id: `itslive-v2.1-${region.id}-120m`,
    title: `ITS_LIVE ${region.name} velocity mosaic v2.1 (120 m)`,
    region,
    ...DATASET_DEFAULTS,
    components: { ...region.components },
  };
}

/** Greenland (RGI05A): kept as a named export for the default view. */
export const GREENLAND_RGI05A: RegionDescriptor = getRegion('RGI05A')!;
export const ITSLIVE_GREENLAND: DatasetDescriptor = datasetFor(GREENLAND_RGI05A);
