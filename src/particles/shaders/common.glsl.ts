/**
 * Shared GLSL snippets for the particle simulation and trail rendering.
 *
 * Coordinate spaces used by the shaders:
 *  - RP space: the region's projected CRS metres (particles live here).
 *  - field UV:  [0,1]^2 across the vector-field texture (u east, v south:
 *    v = 0 at the south edge, matching the south-origin texture upload).
 *  - mercator:  web-mercator [0,1]^2 (y south, MapLibre's convention).
 *  - clip space: WebGL NDC.
 *
 * Two map paths are compiled into the draw shader:
 *  - GLOBE: `rpToClip` samples a per-field mercator LUT (the CPU projects
 *    every field texel through the region's exact CRS inverse), then applies
 *    MapLibre's own globe projection matrix and horizon clipping. No CRS math
 *    runs on the GPU, so any region CRS works with the same shader.
 *  - affine fallback (no GLOBE define): `clip.xy = u_mapA * rp + u_mapB`,
 *    a local affine fit used when the map transform isn't available.
 */

export const GLSL_COMMON = /* glsl */ `
precision highp float;
precision highp sampler2D;

// Field texture: r: vx m/yr, g: vy m/yr, b: mask (1 = valid), a: magnitude
uniform sampler2D u_vxvy;
// Field geometry: bbox in RP metres of the vector-field texture.
uniform vec4 u_fieldBBox;    // minX, minY, maxX, maxY
// Map affine (fallback path): clip.xy = u_mapA * rp + u_mapB  (rp in metres, y north-up)
uniform mat2 u_mapA;
uniform vec2 u_mapB;
// Texture size of the field (texels).
uniform vec2 u_fieldSize;
// Speed scale: floor (m/yr) and cap (m/yr) of the log color ramp.
uniform float u_speedFloor;
uniform float u_speedCap;

// Convert an RP point to clip space.
// Forward declaration: the globe implementation lives in GLSL_GLOBE, which is
// included after this common block (GLSL requires a declaration before use).
#ifdef GLOBE
vec2 rpToClipGlobe(vec2 rp);
#endif

vec2 rpToClip(vec2 rp) {
#ifdef GLOBE
  return rpToClipGlobe(rp);
#else
  return u_mapA * rp + u_mapB;
#endif
}

// Field UV in [0,1] for an RP point (u east, v south: v = 0 is the SOUTH edge,
// v = 1 north). The field texture is uploaded south-origin to match (see the
// orientation convention in src/data/vector-field.ts).
vec2 rpToFieldUV(vec2 rp) {
  vec2 mn = u_fieldBBox.xy;
  vec2 mx = u_fieldBBox.zw;
  vec2 n = (rp - mn) / max(mx - mn, vec2(1e-6));
  return vec2(n.x, n.y);
}

// Bilinear sample with mask: returns (vx, vy, mask) where mask is the
// weight of valid texels. NoData texels have mask 0 and velocity 0.
vec3 sampleField(vec2 uv) {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec3(0.0);
  vec2 st = uv * u_fieldSize - 0.5;
  vec2 i0 = floor(st);
  vec2 f = st - i0;
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int dy = 0; dy < 2; dy++) {
    for (int dx = 0; dx < 2; dx++) {
      vec2 off = vec2(float(dx), float(dy));
      vec2 tc = (i0 + off + 0.5) / u_fieldSize;
      float w = mix(1.0 - f.x, f.x, off.x) * mix(1.0 - f.y, f.y, off.y);
      if (w == 0.0) continue;
      vec4 s = texture(u_vxvy, tc);   // r: vx, g: vy, b: mask, a: magnitude
      acc += vec3(s.r, s.g, 1.0) * (s.b * w);
      wsum += s.b * w;
    }
  }
  if (wsum < 0.25) return vec3(0.0);
  // normalize velocities by valid weight; mask = 1 when enough valid weight
  return vec3(acc.rg / wsum, 1.0);
}

// Fraction of valid mask texels in the 5x5 texel neighbourhood around uv.
// This is the local DATA support of the field: 1 inside valid data, tapering
// to 0 at NoData and land-mask boundaries (and outside the field). The draw
// pass fades trails by this instead of by distance to the square bbox edge,
// so the field ends where its data ends and a polar view has no artificial
// square-window rim.
float localValidSupport(vec2 uv) {
  vec2 st = uv * u_fieldSize;
  ivec2 base = ivec2(floor(st));
  ivec2 size = ivec2(u_fieldSize);
  float sum = 0.0;
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      ivec2 t = base + ivec2(dx, dy);
      if (t.x < 0 || t.y < 0 || t.x >= size.x || t.y >= size.y) continue;
      sum += step(0.5, texelFetch(u_vxvy, t, 0).b);
    }
  }
  return sum / 25.0;
}

// Log-scaled speed -> t in [0,1] over [floor, cap], matching src/color-ramp.ts.
float speedToT(float speed) {
  float lo = log(max(u_speedFloor, 1.0));
  float hi = log(max(u_speedCap, u_speedFloor * 1.0001));
  return clamp((log(max(speed, u_speedFloor)) - lo) / (hi - lo), 0.0, 1.0);
}

// Color ramp; stops must match RAMP_STOPS in src/color-ramp.ts.
vec3 rampColor(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(0.505882, 0.631373, 0.756863);
  vec3 c1 = vec3(0.533333, 0.752941, 0.815686);
  vec3 c2 = vec3(0.560784, 0.737255, 0.733333);
  vec3 c3 = vec3(0.639216, 0.745098, 0.54902);
  vec3 c4 = vec3(0.639216, 0.745098, 0.54902);
  vec3 c5 = vec3(0.921569, 0.796078, 0.545098);
  vec3 c6 = vec3(0.815686, 0.529412, 0.439216);
  vec3 c7 = vec3(0.74902, 0.380392, 0.415686);
  if (t < 0.1) return mix(c0, c1, t / 0.1);
  if (t < 0.18) return mix(c1, c2, (t - 0.1) / 0.08);
  if (t < 0.2) return mix(c2, c3, (t - 0.18) / 0.02);
  if (t < 0.6) return mix(c3, c4, (t - 0.2) / 0.4);
  if (t < 0.82) return mix(c4, c5, (t - 0.6) / 0.22);
  if (t < 0.93) return mix(c5, c6, (t - 0.82) / 0.11);
  return mix(c6, c7, (t - 0.93) / 0.07);
}
`;

/**
 * Globe projection prelude. This replicates MapLibre's documented custom-layer
 * recipe (maplibre-gl 5.24 `shaderData.vertexShaderPrelude` + uniforms from
 * `transform.getProjectionDataForCustomLayer(true)`): `projectTile` takes web
 * mercator [0,1] and returns clip space, with globe horizon clipping.
 *
 * RP -> mercator is a texture lookup: `u_mercator` is a per-field RG32F LUT
 * filled on the CPU from the region's exact CRS inverse (src/data/crs.ts),
 * so the shader is CRS-agnostic.
 */
export const GLSL_GLOBE = /* glsl */ `
#define GLOBE
#define PI 3.141592653589793
uniform mat4 u_projection_matrix;          // mainMatrix (globe or mercator)
uniform vec4 u_projection_tile_mercator_coords;
uniform vec4 u_projection_clipping_plane;
uniform float u_projection_transition;
uniform mat4 u_projection_fallback_matrix;
// Per-field mercator LUT: r = mercator x, g = mercator y (both ~[0,1]).
uniform sampler2D u_mercator;

// RP metres -> web mercator [0,1] (MapLibre convention: y south), by LUT.
// The LUT is built on the field grid from the region's exact CRS inverse
// (src/data/crs.ts), so no projection math runs on the GPU. Outside the field
// the lookup is clamped to the edge texel.
vec2 rpToMercator(vec2 rp) {
  return texture(u_mercator, clamp(rpToFieldUV(rp), 0.0, 1.0)).rg;
}

// MapLibre globe prelude (verbatim logic, reduced to what particles use).
vec3 projectToSphere(vec2 translatedPos) {
  vec2 mercator_pos = u_projection_tile_mercator_coords.xy + u_projection_tile_mercator_coords.zw * translatedPos;
  vec2 spherical;
  spherical.x = mercator_pos.x * PI * 2.0 + PI;
  spherical.y = 2.0 * atan(exp(PI - (mercator_pos.y * PI * 2.0))) - PI * 0.5;
  float len = cos(spherical.y);
  return vec3(sin(spherical.x) * len, sin(spherical.y), cos(spherical.x) * len);
}

float globeComputeClippingZ(vec3 spherePos) {
  return (1.0 - (dot(spherePos, u_projection_clipping_plane.xyz) + u_projection_clipping_plane.w));
}

// Is the point on the far side of the globe (behind the horizon)?
bool rpBehindGlobe(vec2 rp) {
  vec3 spherePos = projectToSphere(rpToMercator(rp));
  return dot(spherePos, u_projection_clipping_plane.xyz) < 0.0;
}

// RP -> clip, following MapLibre's projectTile (globe with mercator fallback).
vec2 rpToClipGlobe(vec2 rp) {
  vec2 merc = rpToMercator(rp);
  vec3 spherePos = projectToSphere(merc);
  vec4 globePosition = u_projection_matrix * vec4(spherePos, 1.0);
  globePosition.z = globeComputeClippingZ(spherePos) * globePosition.w;
  vec4 flatPosition = u_projection_fallback_matrix * vec4(merc, 0.0, 1.0);
  if (u_projection_transition > 0.999) {
    return globePosition.xy / globePosition.w;
  }
  const float z_globeness_threshold = 0.2;
  vec4 result = globePosition;
  result.z = mix(0.0, globePosition.z, clamp((u_projection_transition - z_globeness_threshold) / (1.0 - z_globeness_threshold), 0.0, 1.0));
  result.xyw = mix(flatPosition.xyw, globePosition.xyw, u_projection_transition);
  return result.xy / result.w;
}
`;
