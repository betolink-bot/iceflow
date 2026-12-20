/**
 * Graticule geometry: meridians only.
 *
 * Parallels drawn on a globe read as rings around the pole, which is exactly
 * the artifact the field-edge fade is also meant to remove, so the graticule
 * is radial lines (constant longitude) and nothing else. A pure function so
 * the "no parallels" rule is a unit test, not a code-review promise.
 */

/** One meridian every `stepDeg` degrees, from -180 to 180 (exclusive). */
export function meridianFeatures(stepDeg = 30, latStepDeg = 5): GeoJSON.Feature<GeoJSON.LineString>[] {
  const features: GeoJSON.Feature<GeoJSON.LineString>[] = [];
  for (let lon = -180; lon < 180; lon += stepDeg) {
    const coordinates: [number, number][] = [];
    for (let lat = -85; lat <= 85; lat += latStepDeg) coordinates.push([lon, lat]);
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } });
  }
  return features;
}
