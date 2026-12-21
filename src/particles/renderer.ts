/**
 * Trail renderer.
 *
 * Two ping-pong RGBA8 framebuffers at canvas resolution:
 *   1. fade:   draw a fullscreen quad sampling the previous trail with a
 *              per-frame decay factor (trail length control) into the write
 *              buffer.
 *   2. draw:   draw every particle as a short GL line segment (vertex shader
 *              reads the current and previous state textures), additive
 *              blending, log-scaled color ramp.
 *   3. output: composite the trail onto the default framebuffer.
 *
 * Particles that land on invalid data are respawned by the simulation, and a
 * respawned particle is drawn at its new location without a connecting
 * segment, so trails never smear across NoData regions.
 */

import { GlError, createFramebuffer, createFloatTexture, linkProgram, uniformLocations } from './gl';
import { DRAW_FRAG, DRAW_VERT, FADE_FRAG, QUAD_VERT } from './shaders/simulation.glsl';
import type { GlobeUniforms } from './simulation';

export interface RendererOptions {
  width: number;
  height: number;
  particleCount: number;
  /**
   * Draw in the GLOBE path (MapLibre's real projection). When false the draw
   * shader uses the affine fallback; the flag is fixed for the program's life
   * because it selects a compile-time define.
   */
  globe?: boolean;
}

/** Uniform data for the GLOBE draw path, read from MapLibre every frame. */
export interface GlobeDrawUniforms extends GlobeUniforms {
  /** Per-field RG32F LUT: r = mercator x, g = mercator y in [0,1]. */
  mercatorTexture: WebGLTexture;
}

export class TrailRenderer {
  readonly gl: WebGL2RenderingContext;
  private width: number;
  private height: number;
  private readonly particleCount: number;
  private readonly fadeProgram: WebGLProgram;
  private readonly drawProgram: WebGLProgram;
  private readonly fadeUniforms: Record<string, WebGLUniformLocation | null>;
  private readonly drawUniforms: Record<string, WebGLUniformLocation | null>;
  private readonly quadBuffer: WebGLBuffer;
  private readonly emptyVao: WebGLVertexArrayObject;
  private readonly trails: [WebGLTexture, WebGLTexture];
  private readonly trailFbos: [WebGLFramebuffer, WebGLFramebuffer];
  private current = 0;
  /** Fade factor of the last render() call (0 while the map moves). */
  lastFade = 1;

  constructor(gl: WebGL2RenderingContext, opts: RendererOptions) {
    this.gl = gl;
    this.width = opts.width;
    this.height = opts.height;
    this.particleCount = opts.particleCount;

    this.fadeProgram = linkProgram(gl, QUAD_VERT, FADE_FRAG, 'fade');
    // `#version` must be the first directive in a shader, so the GLOBE define
    // is inserted right after it, never prepended.
    const drawVertex = opts.globe
      ? DRAW_VERT.replace('#version 300 es', '#version 300 es\n#define GLOBE')
      : DRAW_VERT;
    this.drawProgram = linkProgram(gl, drawVertex, DRAW_FRAG, 'draw');
    this.fadeUniforms = uniformLocations(gl, this.fadeProgram, ['u_prev', 'u_fade']);
    const drawNames = [
      'u_state', 'u_prevState', 'u_stateSize',
      'u_vxvy', 'u_fieldBBox', 'u_mapA', 'u_mapB', 'u_fieldSize',
      'u_speedFloor', 'u_speedCap', 'u_brightness',
    ];
    if (opts.globe) {
      drawNames.push(
        'u_mercator',
        'u_projection_matrix',
        'u_projection_tile_mercator_coords',
        'u_projection_clipping_plane',
        'u_projection_transition',
        'u_projection_fallback_matrix',
      );
    }
    this.drawUniforms = uniformLocations(gl, this.drawProgram, drawNames);

    const buf = gl.createBuffer();
    if (!buf) throw new GlError('Could not create quad buffer');
    this.quadBuffer = buf;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const vao = gl.createVertexArray();
    if (!vao) throw new GlError('Could not create VAO');
    this.emptyVao = vao;
    // Mercator LUT sampler (GLOBE path): the unit is fixed, the texture is
    // bound per field in render() (unit 3, after state, prevState and field).
    gl.useProgram(this.drawProgram);
    gl.uniform1i(this.drawUniforms.u_mercator!, 3);

    this.trails = [
      createTrailTexture(gl, this.width, this.height),
      createTrailTexture(gl, this.width, this.height),
    ];
    this.trailFbos = [
      createFramebuffer(gl, this.trails[0], 'trail0'),
      createFramebuffer(gl, this.trails[1], 'trail1'),
    ];
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    const gl = this.gl;
    for (const tex of this.trails) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
  }

  /** Clear both trail buffers. */
  clear(): void {
    const gl = this.gl;
    for (const fbo of this.trailFbos) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /**
   * Render one frame.
   *
   * @param fade per-frame trail persistence in [0,1): 1 keeps trails forever,
   *   0 clears them. Trails are shortest at 0 and longest at 1.
   */
  render(args: {
    stateTexture: WebGLTexture;
    /** Previous-frame state (the other ping-pong texture): segment start points. */
    previousStateTexture: WebGLTexture;
    stateSize: { width: number; height: number };
    field: { texture: WebGLTexture; bbox: [number, number, number, number]; width: number; height: number };
    mapA: Float32Array;
    mapB: [number, number];
    speed: { floor: number; cap: number };
    fade: number;
    /**
     * Multiplier on the per-particle brightness (default 1). Raise it over a
     * bright base imagery so the additive trails stay visible.
     */
    brightness?: number;
    /**
     * GLOBE path uniforms (matrix, horizon plane, mercator LUT). Required when
     * the renderer was created with `globe: true`; ignored otherwise.
     */
    globe?: GlobeDrawUniforms | null;
  }): void {
    const gl = this.gl;
    this.lastFade = args.fade;
    const write = 1 - this.current;
    const read = this.current;

    // 1. fade previous trail into the write buffer
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.trailFbos[write]!);
    gl.viewport(0, 0, this.width, this.height);
    gl.disable(gl.BLEND);
    gl.useProgram(this.fadeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.trails[read]!);
    gl.uniform1i(this.fadeUniforms.u_prev!, 0);
    gl.uniform1f(this.fadeUniforms.u_fade!, args.fade);
    this.drawFullscreenQuad(this.fadeProgram);

    // 2. draw particles into the same write buffer.
    // Separate blending: RGB uses "over" (premultiplied), so a texel's color
    // converges to the hue of the particles crossing it and can never exceed
    // it (additive eventually saturates to white); alpha stays additive so
    // coverage accumulates and the trail reads as a continuous streak.
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE);
    gl.useProgram(this.drawProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, args.stateTexture);
    gl.uniform1i(this.drawUniforms.u_state!, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, args.previousStateTexture);
    gl.uniform1i(this.drawUniforms.u_prevState!, 1);
    gl.uniform2f(this.drawUniforms.u_stateSize!, args.stateSize.width, args.stateSize.height);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, args.field.texture);
    gl.uniform1i(this.drawUniforms.u_vxvy!, 2);
    gl.uniform4f(this.drawUniforms.u_fieldBBox!, ...args.field.bbox);
    gl.uniform2f(this.drawUniforms.u_fieldSize!, args.field.width, args.field.height);
    gl.uniform1f(this.drawUniforms.u_speedFloor!, args.speed.floor);
    gl.uniform1f(this.drawUniforms.u_speedCap!, args.speed.cap);
    gl.uniform1f(this.drawUniforms.u_brightness!, args.brightness ?? 1);
    if (args.globe) {
      const g = args.globe;
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, g.mercatorTexture);
      gl.uniformMatrix4fv(this.drawUniforms.u_projection_matrix!, false, g.mainMatrix);
      gl.uniform4f(
        this.drawUniforms.u_projection_tile_mercator_coords!,
        g.tileMercatorCoords[0],
        g.tileMercatorCoords[1],
        g.tileMercatorCoords[2],
        g.tileMercatorCoords[3],
      );
      gl.uniform4f(
        this.drawUniforms.u_projection_clipping_plane!,
        g.clippingPlane[0],
        g.clippingPlane[1],
        g.clippingPlane[2],
        g.clippingPlane[3],
      );
      gl.uniform1f(this.drawUniforms.u_projection_transition!, g.projectionTransition);
      gl.uniformMatrix4fv(this.drawUniforms.u_projection_fallback_matrix!, false, g.fallbackMatrix);
    }
    gl.uniformMatrix2fv(this.drawUniforms.u_mapA!, false, args.mapA);
    gl.uniform2f(this.drawUniforms.u_mapB!, args.mapB[0], args.mapB[1]);
    gl.bindVertexArray(this.emptyVao);
    const eBefore = gl.getError();
    // Two vertices per particle: 2i = previous position, 2i+1 = current.
    gl.drawArrays(gl.LINES, 0, this.particleCount * 2);
    const eAfter = gl.getError();
    if (eBefore || eAfter) console.warn('IceFlow draw pass errors', { before: eBefore, after: eAfter, globe: Boolean(args.globe) });
    gl.bindVertexArray(null);

    // 3. composite the trail onto the default framebuffer
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    // Composite is a plain copy of the trail (premultiplied, matching the
    // premultipliedAlpha context), so restore the default blend equation
    // first: the particle pass above set it to MAX.
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.fadeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.trails[write]!);
    gl.uniform1i(this.fadeUniforms.u_prev!, 0);
    gl.uniform1f(this.fadeUniforms.u_fade!, 1);
    this.drawFullscreenQuad(this.fadeProgram);
    gl.disable(gl.BLEND);

    this.current = write;
  }

  private drawFullscreenQuad(program: WebGLProgram): void {
    const gl = this.gl;
    const loc = gl.getAttribLocation(program, 'a_pos');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Release all GPU resources (when the particle count changes). */
  dispose(): void {
    const gl = this.gl;
    gl.deleteProgram(this.fadeProgram);
    gl.deleteProgram(this.drawProgram);
    gl.deleteBuffer(this.quadBuffer);
    gl.deleteVertexArray(this.emptyVao);
    for (const tex of this.trails) gl.deleteTexture(tex);
    for (const fbo of this.trailFbos) gl.deleteFramebuffer(fbo);
  }
}

/** Create a texture used as the vector field (RGBA32F, linear if supported). */
export function createFieldTexture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  data: Float32Array,
  linear = true,
): WebGLTexture {
  return createFloatTexture(gl, width, height, { linear, data });
}

/**
 * Per-field mercator LUT (RG32F): texel (i, j) holds the web-mercator
 * coordinates [0,1] of the centre of field texel (i, j), computed on the CPU
 * from the region CRS inverse. The draw shader samples it at the field UV of a
 * particle position, so RP -> mercator is exact for the region's CRS without
 * any projection math in GLSL.
 */
export function createMercatorLutTexture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  data: Float32Array,
  linear = true,
): WebGLTexture {
  // Two floats per texel (mercator x, y): upload as RG32F, not RGBA32F, or
  // the upload is short by half and raises INVALID_OPERATION, leaving the
  // LUT empty (which culls every particle as "behind the globe").
  return createFloatTexture(gl, width, height, { linear, data, channels: 2 });
}

/**
 * Trail buffer texture: RGBA8 so additive blending works on every WebGL2
 * implementation (blending on float targets needs EXT_float_blend).
 */
function createTrailTexture(gl: WebGL2RenderingContext, width: number, height: number): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new GlError('Could not create trail texture');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  return tex;
}
