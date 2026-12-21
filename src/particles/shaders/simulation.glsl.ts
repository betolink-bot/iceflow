/**
 * Particle state-update shaders (GPU ping-pong).
 *
 * State texture: RGBA32F, one texel per particle:
 *   r, g = position in the region CRS metres (RP)
 *   b    = age in seconds (for respawn staggering)
 *   a    = last sampled speed (m/yr), used for trail color
 *
 * Each frame the simulation draws a full-screen quad into the "next" state
 * texture; a fragment shader reads the particle's own texel from the
 * "current" texture, integrates its position and writes the result. No
 * per-particle CPU work happens after spawn.
 *
 * All shaders are GLSL ES 3.00 (`#version 300 es`), where `texture2D` was
 * removed in favour of the overloaded `texture()`.
 */

import { GLSL_COMMON, GLSL_GLOBE } from './common.glsl';

export const SIM_VERT = /* glsl */ `#version 300 es
in vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

/** Common uniforms for the update passes. */
export const SIM_UNIFORMS = /* glsl */ `
uniform sampler2D u_state;      // current particle state
uniform float u_dt;             // seconds since last frame (clamped)
uniform float u_yearsPerSecond; // user speed factor
uniform float u_seed;           // per-frame random seed
uniform int u_mode;            // 0 = normal integration, 1 = copy state
`;

/** Deterministic hash-based RNG (no texture noise needed). */
export const GLSL_RNG = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
`;

/**
 * Integration pass.
 *
 * FORMULA (m/yr -> m/s):
 *   dRP/dt = V(rp) * yearsPerSecond          [m/yr * yr/s = m/s]
 *
 * Particles are integrated in RP space (metres of the region CRS); the map
 * projection is applied only at draw time, so screen motion follows the map
 * exactly and the physics never depends on the camera.
 *
 * The speed floor is baked into the field mask (mask = valid AND |V| >=
 * floor), so the kill/respawn condition below covers both NoData and
 * sub-floor speeds with the same path.
 */
export const SIM_FRAG = /* glsl */ `#version 300 es
${GLSL_COMMON}
${SIM_UNIFORMS}
${GLSL_RNG}

uniform float u_maxAge;  // seconds before forced respawn

out vec4 outState;

// Rejection-sample a fresh position where the mask is 1. Used at spawn and
// on respawn, so respawns always land in the *current* field (a field swap
// may have invalidated the old spawn texture).
vec4 respawn(ivec2 texel) {
  vec2 seedBase = vec2(texel) + u_seed;
  for (int attempt = 0; attempt < 64; attempt++) {
    vec2 rnd = hash22(seedBase + float(attempt) * 17.17);
    vec2 rp = mix(u_fieldBBox.xy, u_fieldBBox.zw, rnd);
    vec2 uv = rpToFieldUV(rp);
    vec3 s = sampleField(uv);
    if (s.z > 0.0) {
      // Density-weight the spawn by the local mask support: candidates near
      // a mask boundary (coast, interior NoData) are accepted with probability
      // equal to the smoothed valid fraction, so density eases out instead of
      // ending at a dense rim.
      float density = localValidDensity(uv);
      float pick = hash12(seedBase + float(attempt) * 5.31 + 1.7);
      if (pick <= density) {
        return vec4(rp, hash12(seedBase + 3.3) * u_maxAge, length(s.xy));
      }
    }
  }
  return vec4(0.0, 0.0, u_maxAge, 0.0);
}

void main() {
  ivec2 texel = ivec2(gl_FragCoord.xy);
  vec4 state = texelFetch(u_state, texel, 0);

  if (u_mode == 1) {
    outState = state;
    return;
  }

  vec2 rp = state.rg;
  float age = state.b + u_dt;

  // Sample the field at the particle position.
  vec3 s = sampleField(rpToFieldUV(rp));

  // Kill + respawn when outside valid data (NoData or below the speed
  // floor) or too old. The new position is sampled from the current mask,
  // so particles never restart below the floor and trails cannot connect
  // across invalid regions.
  if (s.z <= 0.0 || age > u_maxAge) {
    outState = respawn(texel);
    return;
  }

  // Integrate: dRP = V * yearsPerSecond * dt (metres).
  vec2 next = rp + s.xy * u_yearsPerSecond * u_dt;

  // Do not cross into invalid data: if the next position is masked, stay
  // put this frame (it will respawn once its age expires).
  if (sampleField(rpToFieldUV(next)).z <= 0.0) {
    next = rp;
  }

  outState = vec4(next, age, length(s.xy));
}
`;

/**
 * Spawn pass: generates initial particle positions by rejection sampling.
 * A candidate is accepted only where the field mask is 1 (valid pixel and
 * speed at or above the floor). Runs once per (re)spawn configuration, not
 * per frame.
 */
export const SPAWN_FRAG = /* glsl */ `#version 300 es
${GLSL_COMMON}
#ifdef GLOBE
${GLSL_GLOBE}
#endif
${GLSL_RNG}

uniform float u_seed;
uniform float u_maxAge;

out vec4 outState;

void main() {
  ivec2 texel = ivec2(gl_FragCoord.xy);
  vec2 seedBase = vec2(texel) + u_seed;

  // Up to N rejection attempts; masked-out result if all fail.
  for (int attempt = 0; attempt < 128; attempt++) {
    vec2 rnd = hash22(seedBase + float(attempt) * 17.17);
    vec2 rp = mix(u_fieldBBox.xy, u_fieldBBox.zw, rnd);
    vec2 uv = rpToFieldUV(rp);
    vec3 s = sampleField(uv);
    // Skip positions on the far side of the globe: they exist but the planet
    // hides them, so they would waste the particle budget.
#ifdef GLOBE
    if (rpBehindGlobe(rp)) continue;
#endif
    if (s.z > 0.0) {
      float density = localValidDensity(uv);
      float pick = hash12(seedBase + float(attempt) * 5.31 + 1.7);
      if (pick > density) continue;
      outState = vec4(rp, hash12(seedBase + 3.3) * u_maxAge, length(s.xy));
      return;
    }
  }
  outState = vec4(0.0, 0.0, u_maxAge, 0.0);
}
`;

/**
 * Vertex pass for drawing trails as line segments (Nullschool style).
 *
 * Drawn with gl.LINES and 2 * particleCount vertices: for particle i, vertex
 * 2i is its PREVIOUS position (the other half of the state ping-pong) and
 * vertex 2i+1 its CURRENT one, so each trail is one short connected segment
 * instead of a fading sequence of dots. Both endpoints are projected with the
 * same function (globe or affine) and colored with the current speed, so a
 * segment is a single hue.
 *
 * Segments that would be fake are parked outside the clip volume
 * (vec4(2, 2, 0, 1)): dead particles, particles below the floor, points behind
 * the globe, and teleports (a respawn jumps the position far away, which would
 * otherwise draw one long line across the map) -- detected by comparing the
 * two endpoints' NDC distance against SEGMENT_MAX_NDC.
 */
export const DRAW_VERT = /* glsl */ `#version 300 es
${GLSL_COMMON}
#ifdef GLOBE
${GLSL_GLOBE}
#endif
uniform sampler2D u_state;
uniform sampler2D u_prevState;
uniform vec2 u_stateSize;   // particle state texture size (w, h)
// Max NDC distance between a segment's endpoints; longer means a teleport
// (respawn) and the segment is dropped. 0.08 NDC is ~a few pixels to a few
// tens of pixels depending on the viewport.
const float SEGMENT_MAX_NDC = 0.08;
/**
 * Edge feather: particles fade out over this fraction of the field on each
 * side, so the field's rectangular bbox does not show as a hard rim.
 *
 * The fade lives in field UV space, and on a polar view the field window is a
 * square around the pole, so a narrow fade leaves a bright round rim just
 * inside the bbox: the "concentric arcs" seen around Antarctica. Measured on
 * the 512x512 Antarctic window: at 0.03 the lit-trail histogram peaks at the
 * rim, at 0.25 the ring is gone and density follows the coast instead.
 */
const float EDGE_FADE_WIDTH = 0.25;
/**
 * Distance-to-edge factor in field UV space.
 *
 * A quadratic ramp, not a smoothstep: particles are dealt uniformly over the
 * bbox, so the density per ring already grows linearly toward the middle and
 * a smoothstep (flat near both ends) leaves a bright bump where it turns.
 * Measured on the polar view, the lit-trail radial profile peaked 1.9x over
 * its mean at the rim with a smoothstep; the power curve is monotone.
 */
float edgeFade(vec2 uv) {
  float d = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  float t = clamp(d / EDGE_FADE_WIDTH, 0.0, 1.0);
  return t * t;
}
out vec3 v_color;
void main() {
  int particle = gl_VertexID / 2;
  // Even vertex: previous position; odd vertex: current position.
  bool isCurrent = (gl_VertexID % 2) == 1;
  ivec2 texel = ivec2(particle % int(u_stateSize.x), particle / int(u_stateSize.x));
  vec4 curr = texelFetch(u_state, texel, 0);
  vec4 prev = texelFetch(u_prevState, texel, 0);
  // Dead particles (respawn failed) sit at (0,0) with zero speed; park them
  // outside the clip volume instead of drawing at the pole.
  bool dead = (curr.a <= 0.0 && curr.rg == vec2(0.0)) || (prev.a <= 0.0 && prev.rg == vec2(0.0));
  bool belowFloor = curr.a < u_speedFloor;
#ifdef GLOBE
  bool hidden = rpBehindGlobe(curr.rg) || rpBehindGlobe(prev.rg);
#else
  bool hidden = false;
#endif
  // Both endpoints go through the same projection (globe or affine); a
  // segment whose NDC length is implausibly large is a respawn teleport.
  vec2 clipCurr = rpToClip(curr.rg);
  vec2 clipPrev = rpToClip(prev.rg);
  bool teleported = distance(clipCurr, clipPrev) > SEGMENT_MAX_NDC;
  if (dead || belowFloor || hidden || teleported) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  } else {
    gl_Position = vec4(isCurrent ? clipCurr : clipPrev, 0.0, 1.0);
  }
  // One hue per segment: both endpoints use the CURRENT speed.
  v_color = rampColor(speedToT(curr.a));
  // Soft field edge: fade the segment out near the field bbox boundary (in
  // field UV space) instead of ending the field at a hard rectangular rim.
  v_color *= edgeFade(rpToFieldUV(isCurrent ? curr.rg : prev.rg));
}
`;

export const DRAW_FRAG = /* glsl */ `#version 300 es
precision highp float;
in vec3 v_color;
out vec4 outColor;
// Very low per-particle brightness: additive accumulation over a trail builds
// up to the ramp color instead of clipping to white within a few frames.
// Measured: at 0.25 a 2 px dot saturates a texel after ~4 overlapping particles
// (a fraction of a second at 25k particles), so the field reads white.
const float PARTICLE_BRIGHTNESS = 0.06;
// Raised over bright base imagery (GIBS Blue Marble: white ice, pale ocean),
// where a 0.06 additive trail is nearly invisible.
uniform float u_brightness;
void main() {
  float b = PARTICLE_BRIGHTNESS * u_brightness;
  outColor = vec4(v_color * b, b);
}
`;

/** Pass-through vertex shader for fullscreen quad passes. */
export const QUAD_VERT = /* glsl */ `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

/**
 * Fade pass for the trail ping-pong buffer: multiplies the previous trail by
 * `u_fade` (trail length), or copies it unchanged when `u_fade == 1` (used to
 * composite onto the screen).
 */
export const FADE_FRAG = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D u_prev;
uniform float u_fade;
in vec2 v_uv;
out vec4 outColor;
void main() {
  vec4 prev = texture(u_prev, v_uv);
  outColor = vec4(prev.rgb * u_fade, prev.a * u_fade);
}
`;
