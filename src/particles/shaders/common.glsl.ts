/**
 * Shared GLSL snippets for the particle simulation and trail rendering.
 *
 * Coordinate spaces used by the shaders:
 *  - RP space: EPSG:3413 metres (particles live here).
 *  - field UV:  [0,1]^2 across the vector-field texture (u east, v south).
 *  - clip space: WebGL NDC after the map transform uniforms are applied.
 *
 * The map transform is a 2x3 affine matrix in RP metres:
 *   clip.xy = a * rp + b        (a: mat2, b: vec2)
 * which the map module computes per frame from MapLibre's transform, so no
 * per-particle CPU work is needed when the map moves.
 */

export const GLSL_COMMON = /* glsl */ `
precision highp float;
precision highp sampler2D;

// Field texture: r: vx m/yr, g: vy m/yr, b: mask (1 = valid)
uniform sampler2D u_vxvy;
// Field geometry: bbox in RP metres of the vector-field texture.
uniform vec4 u_fieldBBox;    // minX, minY, maxX, maxY
// Map affine: clip.xy = u_mapA * rp + u_mapB  (rp in metres, y north-up)
uniform mat2 u_mapA;
uniform vec2 u_mapB;
// Texture size of the field (texels).
uniform vec2 u_fieldSize;

// Convert an RP point to clip space via the map affine.
vec2 rpToClip(vec2 rp) {
  return u_mapA * rp + u_mapB;
}

// Field UV in [0,1] for an RP point (u east, v south i.e. row 0 = north).
vec2 rpToFieldUV(vec2 rp) {
  vec2 mn = u_fieldBBox.xy;
  vec2 mx = u_fieldBBox.zw;
  vec2 n = (rp - mn) / max(mx - mn, vec2(1e-6));
  return vec2(n.x, 1.0 - n.y);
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
      vec4 s = texture(u_vxvy, tc);   // r: vx, g: vy, b: mask
      acc += vec3(s.r, s.g, 1.0) * (s.b * w);
      wsum += s.b * w;
    }
  }
  if (wsum < 0.25) return vec3(0.0);
  // normalize velocities by valid weight; mask = 1 when enough valid weight
  return vec3(acc.rg / wsum, 1.0);
}

// Log-scaled speed -> t in [0,1], matching src/color-ramp.ts.
float speedToT(float speed) {
  float lo = log(1.0);
  float hi = log(3000.0);
  return clamp((log(max(speed, 1.0)) - lo) / (hi - lo), 0.0, 1.0);
}

// Color ramp; stops must match RAMP_STOPS in src/color-ramp.ts.
vec3 rampColor(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(0.05, 0.08, 0.35);
  vec3 c1 = vec3(0.0, 0.45, 0.85);
  vec3 c2 = vec3(0.0, 0.8, 0.75);
  vec3 c3 = vec3(0.35, 0.9, 0.25);
  vec3 c4 = vec3(1.0, 0.85, 0.1);
  vec3 c5 = vec3(1.0, 0.45, 0.05);
  vec3 c6 = vec3(0.95, 0.15, 0.5);
  if (t < 0.2) return mix(c0, c1, t / 0.2);
  if (t < 0.4) return mix(c1, c2, (t - 0.2) / 0.2);
  if (t < 0.6) return mix(c2, c3, (t - 0.4) / 0.2);
  if (t < 0.8) return mix(c3, c4, (t - 0.6) / 0.2);
  if (t < 0.92) return mix(c4, c5, (t - 0.8) / 0.12);
  return mix(c5, c6, (t - 0.92) / 0.08);
}
`;

