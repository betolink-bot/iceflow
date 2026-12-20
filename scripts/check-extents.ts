/**
 * Diagnostic: print each ITS_LIVE region's lon/lat extent as the app computes
 * it (COG header -> CRS -> gridLonLatBBox). Run with `npx tsx scripts/check-extents.ts`.
 */
import { REGIONS } from '../src/data/itslive/catalog';
import { RemoteCog } from '../src/data/itslive/cog-reader';
import { gridLonLatBBox } from '../src/data/itslive/regions';
import { createCrs } from '../src/data/crs';

for (const region of REGIONS) {
  try {
    const cog = await RemoteCog.open(region.components.vx);
    const { info } = cog;
    const crs = createCrs(info.epsg!);
    const bbox = gridLonLatBBox(crs, {
      originX: info.originX,
      originY: info.originY,
      resX: info.resX,
      resY: info.resY,
      width: info.width,
      height: info.height,
    });
    const bad = !(bbox.maxLon >= bbox.minLon) && Math.abs(bbox.minLon - bbox.maxLon) < 350;
    const inverted = bbox.maxLat < bbox.minLat;
    console.log(
      `${region.id} EPSG:${info.epsg} ${info.width}x${info.height} ->`,
      JSON.stringify(bbox),
      inverted ? 'INVERTED-LAT' : '',
      bad ? 'WRAPPED-LON' : '',
    );
  } catch (err) {
    console.log(`${region.id} FAILED: ${err instanceof Error ? err.message : String(err)}`);
  }
}
