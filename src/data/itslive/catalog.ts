/**
 * ITS_LIVE dataset + region descriptor for the Greenland velocity mosaic.
 *
 * Source: public S3 bucket, no auth. These are Cloud-Optimized GeoTIFFs
 * (BigTIFF, tiled 512x512, Deflate, Float32, NoData = -32767), in a
 * north polar stereographic CRS (EPSG:3413), 120 m grid.
 *
 * Verified by reading the remote headers (see README / probe script).
 */

export interface DatasetDescriptor {
  /** Stable dataset id shown in the UI. */
  id: string;
  title: string;
  /** Region hint (for the default view). */
  region: RegionDescriptor;
  crs: { epsg: number; name: string; units: string };
  /** Velocity units, metres per year. */
  units: string;
  /** NoData value used by the rasters. */
  noData: number;
  /** URL of each component COG. `v` exists for validation only. */
  components: Record<'vx' | 'vy' | 'v', string>;
  /** Approximate valid magnitude range used by the color ramp (m/yr). */
  magnitudeRange: { min: number; max: number };
  /** Time span of the composite climatology. */
  timeSpan: { start: string; end: string };
}

export interface RegionDescriptor {
  id: string;
  name: string;
  /** Default map center (lon, lat). */
  center: { lon: number; lat: number };
  /** Default zoom. */
  zoom: number;
}

export const ITSLIVE_BUCKET =
  'https://its-live-data.s3.amazonaws.com/velocity_mosaic/v2.1/static/cog/';

const FILE_PREFIX = 'ITS_LIVE_velocity_120m_RGI05A_0000_V02.1';

function cogUrl(component: 'vx' | 'vy' | 'v'): string {
  return `${ITSLIVE_BUCKET}${FILE_PREFIX}_${component}.tif`;
}

export const GREENLAND_RGI05A: RegionDescriptor = {
  id: 'RGI05A',
  name: 'Greenland (RGI05A)',
  center: { lon: -42, lat: 72 },
  // Close enough that the globe fills the viewport (Earth Nullschool style)
  // while the whole Greenland mosaic stays within a few overview levels.
  zoom: 1.6,
};

export const ITSLIVE_GREENLAND: DatasetDescriptor = {
  id: 'itslive-v2.1-greenland-120m',
  title: 'ITS_LIVE Greenland velocity mosaic v2.1 (120 m)',
  region: GREENLAND_RGI05A,
  crs: {
    epsg: 3413,
    name: 'WGS 84 / NSIDC Sea Ice Polar Stereographic North',
    units: 'm',
  },
  units: 'm/yr',
  noData: -32767,
  components: {
    vx: cogUrl('vx'),
    vy: cogUrl('vy'),
    v: cogUrl('v'),
  },
  magnitudeRange: { min: 1, max: 3000 },
  timeSpan: { start: '2014-01-01', end: '2024-12-31' },
};
