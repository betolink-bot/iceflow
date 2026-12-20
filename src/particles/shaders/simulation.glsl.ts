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
  for (int attempt = 0; attempt < 32; attempt++) {
    vec2 rnd = hash22(seedBase + float(attempt) * 17.17);
    vec2 rp = mix(u_fieldBBox.xy, u_fieldBBox.zw, rnd);
    vec3 s = sampleField(rpToFieldUV(rp));
    if (s.z > 0.0) {
      return vec4(rp, hash12(seedBase + 3.3) * u_maxAge, length(s.xy));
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
  for (int attempt = 0; attempt < 32; attempt++) {
    vec2 rnd = hash22(seedBase + float(attempt) * 17.17);
    vec2 rp = mix(u_fieldBBox.xy, u_fieldBBox.zw, rnd);
    vec3 s = sampleField(rpToFieldUV(rp));
    // Skip positions on the far side of the globe: they exist but the planet
    // hides them, so they would waste the particle budget.
#ifdef GLOBE
    if (rpBehindGlobe(rp)) continue;
#endif
    if (s.z > 0.0) {
      outState = vec4(rp, hash12(seedBase + 3.3) * u_maxAge, length(s.xy));
      return;
    }
  }
  outState = vec4(0.0, 0.0, u_maxAge, 0.0);
}
`;

/**
 * Vertex pass for drawing particles as points: reads state, converts RP to
 * clip space (globe matrix or affine fallback), colors by log speed.
 * Used to draw into the trail FBO.
 *
 * Particles below the floor are parked outside the clip volume even if a
 * stale state texel still carries them (belt and braces: the simulation
 * already respawns them), so nothing below the floor is ever drawn.
 */
export const DRAW_VERT = /* glsl */ `#version 300 es
${GLSL_COMMON}
#ifdef GLOBE
${GLSL_GLOBE}
#endif
uniform sampler2D u_state;
uniform vec2 u_stateSize;   // particle state texture size (w, h)
uniform float u_pointSize;
out vec3 v_color;
void main() {
  ivec2 texel = ivec2(gl_VertexID % int(u_stateSize.x), gl_VertexID / int(u_stateSize.x));
  vec4 state = texelFetch(u_state, texel, 0);
  // Dead particles (respawn failed) sit at (0,0) with zero speed; park them
  // outside the clip volume instead of drawing a dot at the pole.
  bool dead = state.a <= 0.0 && state.rg == vec2(0.0);
  bool belowFloor = state.a < u_speedFloor;
#ifdef GLOBE
  bool hidden = rpBehindGlobe(state.rg);
#else
  bool hidden = false;
#endif
  if (dead || belowFloor || hidden) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
  } else {
    gl_Position = vec4(rpToClip(state.rg), 0.0, 1.0);
  }
  gl_PointSize = u_pointSize;
  v_color = rampColor(speedToT(state.a));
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
void main() { outColor = vec4(v_color * PARTICLE_BRIGHTNESS, PARTICLE_BRIGHTNESS); }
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
