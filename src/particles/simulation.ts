/**
 * GPU particle simulation.
 *
 * Particles live in EPSG:3413 (RP) space and are stored in two RGBA32F
 * ping-pong textures sized (width x height) with width*height >= count.
 * Every frame a fullscreen quad integrates all particles on the GPU:
 *
 *   dRP/dt = V(rp) * yearsPerSecond        (m/yr * yr/s = m/s)
 *
 * and the renderer converts RP metres to clip space with the map affine
 * J = d(screen)/d(RP) (see particles/shaders/common.glsl.ts). The CPU never
 * touches individual particles after spawn.
 */

import { GlError, createFloatTexture, createFramebuffer, linkProgram, uniformLocations } from './gl';
import { QUAD_VERT, SIM_FRAG, SPAWN_FRAG } from './shaders/simulation.glsl';

export interface SimulationOptions {
  particleCount: number;
  /** Seconds a particle lives before respawn. */
  maxAge: number;
  /**
   * Compile the spawn pass for the GLOBE path (far-side rejection). Must match
   * whether the draw pass runs with globe projection.
   */
  globe?: boolean;
}

/** State texture size for N particles: near-square. */
export function stateTextureSize(count: number): { width: number; height: number } {
  const width = Math.ceil(Math.sqrt(count));
  const height = Math.ceil(count / width);
  return { width, height };
}

export interface FieldUniforms {
  /** vx/vy/mask texture (RGBA32F, linear filtering). */
  texture: WebGLTexture;
  /** Field bbox in RP metres: minX, minY, maxX, maxY. */
  bbox: [number, number, number, number];
  width: number;
  height: number;
}

/** Speed scale (m/yr) shared by the shader ramp and the runtime mask. */
export interface SpeedScale {
  floor: number;
  cap: number;
}

/**
 * Uniform data for the GLOBE draw path: MapLibre's projection matrices and
 * horizon plane, as returned by `transform.getProjectionDataForCustomLayer`.
 * Column-major 4x4 matrices.
 */
export interface GlobeUniforms {
  mainMatrix: Float32Array;
  fallbackMatrix: Float32Array;
  clippingPlane: [number, number, number, number];
  /** 0 = mercator, 1 = globe. */
  projectionTransition: number;
  /** Tile mercator mapping [x, y, scaleX, scaleY]; [0,0,1,1] for the world. */
  tileMercatorCoords: [number, number, number, number];
  /** Per-field mercator LUT (RP -> web mercator [0,1]). */
  mercatorTexture: WebGLTexture;
}

export class ParticleSimulation {
  readonly gl: WebGL2RenderingContext;
  readonly size: { width: number; height: number };
  readonly particleCount: number;
  private readonly simProgram: WebGLProgram;
  private readonly spawnProgram: WebGLProgram;
  private readonly simUniforms: Record<string, WebGLUniformLocation | null>;
  private readonly spawnUniforms: Record<string, WebGLUniformLocation | null>;
  private readonly quadBuffer: WebGLBuffer;
  private readonly state: [WebGLTexture, WebGLTexture];
  private readonly stateFbo: [WebGLFramebuffer, WebGLFramebuffer];
  private readonly spawnTexture: WebGLTexture;
  private readonly spawnFbo: WebGLFramebuffer;
  private current = 0;
  private readonly seed = Math.random() * 1000;
  private frame = 0;

  constructor(gl: WebGL2RenderingContext, opts: SimulationOptions) {
    this.gl = gl;
    this.particleCount = opts.particleCount;
    this.size = stateTextureSize(opts.particleCount);

    this.simProgram = linkProgram(gl, QUAD_VERT, SIM_FRAG, 'sim');
    // `#version` must stay first, so the GLOBE define is inserted after it.
    const spawnSource = opts.globe
      ? SPAWN_FRAG.replace('#version 300 es', '#version 300 es\n#define GLOBE')
      : SPAWN_FRAG;
    this.spawnProgram = linkProgram(gl, QUAD_VERT, spawnSource, 'spawn');
    this.simUniforms = uniformLocations(gl, this.simProgram, [
      'u_state', 'u_dt', 'u_yearsPerSecond', 'u_seed', 'u_mode', 'u_maxAge',
      'u_vxvy', 'u_fieldBBox', 'u_mapA', 'u_mapB', 'u_fieldSize',
      'u_speedFloor', 'u_speedCap',
    ]);
    this.spawnUniforms = uniformLocations(gl, this.spawnProgram, [
      'u_seed', 'u_maxAge', 'u_vxvy', 'u_fieldBBox', 'u_mapA', 'u_mapB', 'u_fieldSize',
      'u_speedFloor', 'u_speedCap',
      // Globe-only (present when the spawn shader is compiled with GLOBE).
      'u_mercator', 'u_projection_matrix', 'u_projection_tile_mercator_coords',
      'u_projection_clipping_plane', 'u_projection_transition', 'u_projection_fallback_matrix',
    ]);

    const buf = gl.createBuffer();
    if (!buf) throw new GlError('Could not create quad buffer');
    this.quadBuffer = buf;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const { width, height } = this.size;
    this.state = [
      createFloatTexture(gl, width, height),
      createFloatTexture(gl, width, height),
    ];
    this.stateFbo = [
      createFramebuffer(gl, this.state[0], 'state0'),
      createFramebuffer(gl, this.state[1], 'state1'),
    ];
    this.spawnTexture = createFloatTexture(gl, width, height);
    this.spawnFbo = createFramebuffer(gl, this.spawnTexture, 'spawn');
  }

  get currentStateTexture(): WebGLTexture {
    return this.state[this.current]!;
  }

  /**
   * The other half of the ping-pong pair: after a step it holds every
   * particle's position from before that integration, which is exactly the
   * start point of the trail segment the draw pass renders.
   */
  get previousStateTexture(): WebGLTexture {
    return this.state[1 - this.current]!;
  }

  /**
   * Fill the spawn texture by rejection sampling inside the valid mask and
   * copy it into both state textures. Called on first load and whenever the
   * particle count changes; a field swap alone keeps the existing state.
   */
  spawn(
    field: FieldUniforms,
    mapA: Float32Array,
    mapB: [number, number],
    maxAge: number,
    speed: SpeedScale,
    globe: GlobeUniforms | null = null,
  ): void {
    const gl = this.gl;
    gl.useProgram(this.spawnProgram);
    this.bindField(this.spawnUniforms, field, mapA, mapB, 0, speed);
    this.bindGlobe(this.spawnUniforms, globe);
    gl.uniform1f(this.spawnUniforms.u_seed!, this.seed);
    gl.uniform1f(this.spawnUniforms.u_maxAge!, maxAge);
    gl.viewport(0, 0, this.size.width, this.size.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.spawnFbo);
    this.drawQuad(this.spawnProgram);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.resetFromSpawn();
  }

  /** Globe-only uniforms (projection matrix, horizon plane, mercator LUT). */
  private bindGlobe(
    uniforms: Record<string, WebGLUniformLocation | null>,
    globe: GlobeUniforms | null,
  ): void {
    if (!globe) return;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, globe.mercatorTexture);
    gl.uniform1i(uniforms.u_mercator!, 2);
    gl.uniformMatrix4fv(uniforms.u_projection_matrix!, false, globe.mainMatrix);
    gl.uniform4f(
      uniforms.u_projection_tile_mercator_coords!,
      globe.tileMercatorCoords[0],
      globe.tileMercatorCoords[1],
      globe.tileMercatorCoords[2],
      globe.tileMercatorCoords[3],
    );
    gl.uniform4f(
      uniforms.u_projection_clipping_plane!,
      globe.clippingPlane[0],
      globe.clippingPlane[1],
      globe.clippingPlane[2],
      globe.clippingPlane[3],
    );
    gl.uniform1f(uniforms.u_projection_transition!, globe.projectionTransition);
    gl.uniformMatrix4fv(uniforms.u_projection_fallback_matrix!, false, globe.fallbackMatrix);
  }

  /** Copy the spawn texture into both state textures (clears the history). */
  private resetFromSpawn(): void {
    const gl = this.gl;
    gl.useProgram(this.simProgram);
    gl.uniform1i(this.simUniforms.u_mode!, 1);
    gl.viewport(0, 0, this.size.width, this.size.height);
    for (let i = 0; i < 2; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.stateFbo[i]!);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.spawnTexture);
      gl.uniform1i(this.simUniforms.u_state!, 0);
      this.drawQuad(this.simProgram);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.current = 0;
  }

  /** Integrate one frame; reads current state, writes the other texture. */
  step(args: {
    field: FieldUniforms;
    mapA: Float32Array;
    mapB: [number, number];
    speed: SpeedScale;
    dt: number;
    yearsPerSecond: number;
    maxAge: number;
  }): void {
    const gl = this.gl;
    const write = 1 - this.current;
    gl.getError(); // drain stale errors so the checkpoints below are attributable
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.stateFbo[write]!);
    gl.useProgram(this.simProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.state[this.current]!);
    gl.uniform1i(this.simUniforms.u_state!, 0);
    const e1 = gl.getError();
    this.bindField(this.simUniforms, args.field, args.mapA, args.mapB, 1, args.speed);
    const e2 = gl.getError();
    gl.uniform1f(this.simUniforms.u_dt!, args.dt);
    gl.uniform1f(this.simUniforms.u_yearsPerSecond!, args.yearsPerSecond);
    gl.uniform1f(this.simUniforms.u_seed!, this.seed + this.frame * 0.618);
    gl.uniform1i(this.simUniforms.u_mode!, 0);
    gl.uniform1f(this.simUniforms.u_maxAge!, args.maxAge);
    const e3 = gl.getError();
    gl.viewport(0, 0, this.size.width, this.size.height);
    this.drawQuad(this.simProgram);
    const e4 = gl.getError();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.current = write;
    this.frame++;
    if (e1 || e2 || e3 || e4) {
      console.warn('IceFlow sim step errors', { bind: e1, field: e2, uniforms: e3, draw: e4 });
    }
  }

  private bindField(
    uniforms: Record<string, WebGLUniformLocation | null>,
    field: FieldUniforms,
    mapA: Float32Array,
    mapB: [number, number],
    unit = 0,
    speed: SpeedScale = { floor: 0, cap: 3000 },
  ): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, field.texture);
    gl.uniform1i(uniforms.u_vxvy!, unit);
    gl.uniform4f(uniforms.u_fieldBBox!, field.bbox[0], field.bbox[1], field.bbox[2], field.bbox[3]);
    gl.uniform2f(uniforms.u_fieldSize!, field.width, field.height);
    gl.uniformMatrix2fv(uniforms.u_mapA!, false, mapA);
    gl.uniform2f(uniforms.u_mapB!, mapB[0], mapB[1]);
    gl.uniform1f(uniforms.u_speedFloor!, speed.floor);
    gl.uniform1f(uniforms.u_speedCap!, speed.cap);
  }

  private drawQuad(program: WebGLProgram): void {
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
    gl.deleteProgram(this.simProgram);
    gl.deleteProgram(this.spawnProgram);
    gl.deleteBuffer(this.quadBuffer);
    for (const tex of this.state) gl.deleteTexture(tex);
    for (const fbo of this.stateFbo) gl.deleteFramebuffer(fbo);
    gl.deleteTexture(this.spawnTexture);
    gl.deleteFramebuffer(this.spawnFbo);
  }
}
