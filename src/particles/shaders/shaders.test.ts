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
 *  - the GLSL color ramp table matches RAMP_STOPS in src/color-ramp.ts.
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
