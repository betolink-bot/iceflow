/**
 * Structural GLSL checks.
 *
 * GPU shaders cannot be compiled in this environment (no WebGL2 context and
 * no GLSL compiler), so these tests verify the properties that commonly break
 * GLSL ES 3.00 sources by inspection:
 *  - `#version 300 es` is the first line of every shader;
 *  - the removed `texture2D`/`textureCube` builtins are not used;
 *  - a precision qualifier for float is declared before any float uniform in
 *    fragment shaders (fragment shaders have no default float precision);
 *  - uniforms/functions are declared before use;
 *  - the GLSL color ramp table matches RAMP_STOPS in src/color-ramp.ts;
 *  - the draw pass renders line segments (LINES vertex pairing, teleport
 *    rejection), not points.
 */

import { describe, expect, it } from 'vitest';
import { RAMP_STOPS } from '../../color-ramp';
import { GLSL_COMMON } from './common.glsl';
import {
  DRAW_FRAG,
  DRAW_VERT,
  FADE_FRAG,
  QUAD_VERT,
  SIM_FRAG,
  SIM_VERT,
  SPAWN_FRAG,
} from './simulation.glsl';

const VERTEX = { 'sim vert': SIM_VERT, 'quad vert': QUAD_VERT, 'draw vert': DRAW_VERT };
const FRAGMENT = { 'sim frag': SIM_FRAG, 'spawn frag': SPAWN_FRAG, draw: DRAW_FRAG, fade: FADE_FRAG };

/** Strip comments so declaration-order checks ignore commented-out code. */
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

describe('shader sources', () => {
  it('all start with #version 300 es', () => {
    for (const src of [...Object.values(VERTEX), ...Object.values(FRAGMENT)]) {
      expect(src.trimStart().split('\n')[0]!.trim()).toBe('#version 300 es');
    }
  });

  it('never use the removed GLSL ES 1.00 texture builtins', () => {
    for (const src of [...Object.values(VERTEX), ...Object.values(FRAGMENT), GLSL_COMMON]) {
      const c = code(src);
      expect(c).not.toMatch(/\btexture2D\s*\(/);
      expect(c).not.toMatch(/\btextureCube\s*\(/);
    }
  });

  it('declare float precision before float uniforms in fragment shaders', () => {
    for (const [name, src] of Object.entries(FRAGMENT)) {
      const c = code(src);
      const precisionAt = c.search(/precision\s+(highp|mediump|lowp)\s+float\s*;/);
      const firstFloat = c.search(/\buniform\s+(float|vec[234]|mat[234])\b|\b(in|out)\s+(float|vec[234])\b/);
      expect(precisionAt, `${name} declares float precision`).toBeGreaterThanOrEqual(0);
      if (firstFloat >= 0) {
        expect(precisionAt, `${name}: precision before first float declaration`).toBeLessThan(firstFloat);
      }
    }
  });

  it('declares u_vxvy before sampleField() uses it', () => {
    const c = code(GLSL_COMMON);
    const decl = c.indexOf('uniform sampler2D u_vxvy');
    const use = c.indexOf('texture(u_vxvy');
    expect(decl).toBeGreaterThanOrEqual(0);
    expect(use).toBeGreaterThan(decl);
  });

  it('matches the GLSL ramp table to RAMP_STOPS', () => {
    const c = code(GLSL_COMMON);
    const declared = [...c.matchAll(/vec3 c(\d+) = vec3\(([^)]+)\);/g)].map((m) => ({
      index: Number(m[1]),
      color: m[2]!.split(',').map((v) => Number(v.trim())),
    }));
    expect(declared.length).toBe(RAMP_STOPS.length);
    // The GLSL table is written in stop order.
    declared.forEach((d, i) => {
      const stop = RAMP_STOPS[i]!;
      expect(d.color).toHaveLength(3);
      for (let ch = 0; ch < 3; ch++) expect(d.color[ch]).toBeCloseTo(stop.color[ch]!, 5);
    });
    // And the thresholds in the ramp branches must match the stop positions.
    const thresholds = [...c.matchAll(/if \(t < ([\d.]+)\)/g)].map((m) => Number(m[1]));
    expect(thresholds).toEqual(RAMP_STOPS.slice(1, -1).map((s) => s.t));
  });

  it('spawn/respawn sample the valid-mask support without density weighting', () => {
    const common = code(GLSL_COMMON);
    expect(common).toMatch(/float localValidSupport\(vec2 uv\)/);
    expect(common).toMatch(/texelFetch\(u_vxvy, t, 0\)\.b/);
    expect(common).not.toMatch(/localValidDensity/);
    const spawn = code(SPAWN_FRAG);
    const sim = code(SIM_FRAG);
    // Spawn and respawn reject candidates until the field mask is valid, so
    // their distribution already follows the data support (uniform per valid
    // area); the 9673f33 density-weighting did not flatten the profile and
    // was reverted.
    expect(spawn).toMatch(/vec3 s = sampleField\(uv\);/);
    expect(spawn).toMatch(/if \(s\.z > 0\.0\)/);
    expect(sim).toMatch(/vec3 s = sampleField\(uv\);/);
    expect(sim).toMatch(/if \(s\.z > 0\.0\)/);
    expect(spawn).not.toMatch(/pick/);
    expect(sim).not.toMatch(/pick/);
  });

  it('uses the floor/cap uniforms so the shader matches speedToT in src/color-ramp.ts', () => {
    const c = code(GLSL_COMMON);
    // The range is no longer hardcoded: both ends come from uniforms.
    expect(c).toMatch(/uniform float u_speedFloor;/);
    expect(c).toMatch(/uniform float u_speedCap;/);
    expect(c).toMatch(/log\(max\(u_speedFloor, 1\.0\)\)/);
    expect(c).toMatch(/log\(max\(u_speedCap/);
    expect(c).not.toMatch(/log\(3000\.0\)/);
  });
});

describe('line-segment draw pass', () => {
  it('fades particle brightness by local DATA support, not the bbox edge', () => {
    const c = code(DRAW_VERT);
    // Same threshold as src/particles/edge-fade.ts (SUPPORT_FADE_FULL), and
    // the factor is applied to the segment color in field UV space using the
    // shared localValidSupport() helper (5x5 valid-mask texels), so the field
    // tapers where the data ends rather than at the square bbox rim.
    expect(c).toMatch(/const float SUPPORT_FADE_FULL = 0\.8;/);
    expect(c).toMatch(/float supportFade\(vec2 uv\)/);
    expect(c).toMatch(/smoothstep\(0\.0, SUPPORT_FADE_FULL, localValidSupport\(uv\)\)/);
    expect(c).toMatch(/v_color \*= supportFade\(rpToFieldUV\(/);
    expect(c).not.toMatch(/EDGE_FADE_WIDTH/);
    expect(c).not.toMatch(/edgeFade\(/);
  });

  it('pairs two vertices per particle: previous then current state', () => {
    const c = code(DRAW_VERT);
    // Particle index and endpoint selector come from the vertex id.
    expect(c).toMatch(/int particle = gl_VertexID \/ 2;/);
    expect(c).toMatch(/bool isCurrent = \(gl_VertexID % 2\) == 1;/);
    // Both state textures are sampled at the same texel, and each endpoint
    // takes its position from one of them.
    expect(c).toMatch(/texelFetch\(u_state, texel, 0\)/);
    expect(c).toMatch(/texelFetch\(u_prevState, texel, 0\)/);
    expect(c).toMatch(/isCurrent \? clipCurr : clipPrev/);
  });

  it('projects both endpoints with the same function', () => {
    const c = code(DRAW_VERT);
    expect(c).toMatch(/vec2 clipCurr = rpToClip\(curr\.rg\);/);
    expect(c).toMatch(/vec2 clipPrev = rpToClip\(prev\.rg\);/);
    // One hue per segment: the color comes from the current speed only.
    expect(c).toMatch(/v_color = rampColor\(speedToT\(curr\.a\)\);/);
  });

  it('drops teleports, dead, below-floor and hidden segments', () => {
    const c = code(DRAW_VERT);
    expect(c).toMatch(/const float SEGMENT_MAX_NDC = 0\.08;/);
    expect(c).toMatch(/bool teleported = distance\(clipCurr, clipPrev\) > SEGMENT_MAX_NDC;/);
    expect(c).toMatch(/bool dead =/);
    expect(c).toMatch(/bool belowFloor = curr\.a < u_speedFloor;/);
    expect(c).toMatch(/bool hidden =/);
    expect(c).toMatch(/if \(dead \|\| belowFloor \|\| hidden \|\| teleported\)/);
    expect(c).toMatch(/gl_Position = vec4\(2\.0, 2\.0, 0\.0, 1\.0\);/);
  });

  it('no longer uses point rendering', () => {
    const c = code(DRAW_VERT);
    expect(c).not.toMatch(/gl_PointSize/);
    expect(c).not.toMatch(/u_pointSize/);
  });
});
