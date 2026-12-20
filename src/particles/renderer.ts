/**
 * Trail renderer.
 *
 * Two ping-pong RGBA8 framebuffers at canvas resolution:
 *   1. fade:   draw a fullscreen quad sampling the previous trail with a
 *              per-frame decay factor (trail length control) into the write
 *              buffer.
 *   2. draw:   draw every particle as a GL point into the same write buffer
 *              (vertex shader reads the state texture), additive blending,
 *              log-scaled color ramp.
 *   3. output: composite the trail onto the default framebuffer.
 *
 * Particles that land on invalid data are respawned by the simulation, and a
 * respawned particle is drawn at its new location without a connecting
 * segment, so trails never smear across NoData regions.
 */

import { GlError, createFramebuffer, createFloatTexture, linkProgram, uniformLocations } from './gl';
import { DRAW_FRAG, DRAW_VERT, FADE_FRAG, QUAD_VERT } from './shaders/simulation.glsl';

export interface RendererOptions {
  width: number;
  height: number;
  particleCount: number;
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

  constructor(gl: WebGL2RenderingContext, opts: RendererOptions) {
    this.gl = gl;
    this.width = opts.width;
    this.height = opts.height;
    this.particleCount = opts.particleCount;

    this.fadeProgram = linkProgram(gl, QUAD_VERT, FADE_FRAG, 'fade');
    this.drawProgram = linkProgram(gl, DRAW_VERT, DRAW_FRAG, 'draw');
    this.fadeUniforms = uniformLocations(gl, this.fadeProgram, ['u_prev', 'u_fade']);
    this.drawUniforms = uniformLocations(gl, this.drawProgram, [
      'u_state', 'u_stateSize', 'u_pointSize',
      'u_vxvy', 'u_fieldBBox', 'u_mapA', 'u_mapB', 'u_fieldSize',
    ]);

    const buf = gl.createBuffer();
    if (!buf) throw new GlError('Could not create quad buffer');
    this.quadBuffer = buf;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const vao = gl.createVertexArray();
    if (!vao) throw new GlError('Could not create VAO');
    this.emptyVao = vao;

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
    stateSize: { width: number; height: number };
    field: { texture: WebGLTexture; bbox: [number, number, number, number]; width: number; height: number };
    mapA: Float32Array;
    mapB: [number, number];
    fade: number;
    pointSize: number;
  }): void {
    const gl = this.gl;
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

    // 2. additively draw particles into the same write buffer
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.useProgram(this.drawProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, args.stateTexture);
    gl.uniform1i(this.drawUniforms.u_state!, 0);
    gl.uniform2f(this.drawUniforms.u_stateSize!, args.stateSize.width, args.stateSize.height);
    gl.uniform1f(this.drawUniforms.u_pointSize!, args.pointSize);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, args.field.texture);
    gl.uniform1i(this.drawUniforms.u_vxvy!, 1);
    gl.uniform4f(this.drawUniforms.u_fieldBBox!, ...args.field.bbox);
    gl.uniform2f(this.drawUniforms.u_fieldSize!, args.field.width, args.field.height);
    gl.uniformMatrix2fv(this.drawUniforms.u_mapA!, false, args.mapA);
    gl.uniform2f(this.drawUniforms.u_mapB!, args.mapB[0], args.mapB[1]);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.POINTS, 0, this.particleCount);
    gl.bindVertexArray(null);

    // 3. composite the trail onto the default framebuffer
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    // The trail buffer is premultiplied (rgb already scaled by coverage),
    // matching the premultipliedAlpha context.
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
