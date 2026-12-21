/**
 * Graticule geometry: meridians only.
 *
 * Parallels drawn on a globe read as rings around the pole, which is exactly
 * the artifact the field-edge fade is also meant to remove, so the graticule
 * is radial lines (constant longitude) and nothing else. A pure function so
 * the "no parallels" rule is a unit test, not a code-review promise.
 */

/**
 * One meridian every `stepDeg` degrees, from -180 to 180 (exclusive).
 *
 * Each meridian runs from the south pole to the north pole (-90..90): stopping
 * short (e.g. at 85) leaves a gap at the projection centre in a polar view,
 * which reads as a band artifact. Consecutive meridians are distinct lines,
 * not parallels.
 */
export function meridianFeatures(stepDeg = 30, latStepDeg = 5): GeoJSON.Feature<GeoJSON.LineString>[] {
  const features: GeoJSON.Feature<GeoJSON.LineString>[] = [];
  for (let lon = -180; lon < 180; lon += stepDeg) {
    const coordinates: [number, number][] = [];
    for (let lat = -90; lat <= 90; lat += latStepDeg) coordinates.push([lon, lat]);
    // Guarantee the exact endpoints even if latStepDeg does not divide 180.
    if (coordinates[coordinates.length - 1]![1] !== 90) coordinates.push([lon, 90]);
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } });
  }
  return features;
}
