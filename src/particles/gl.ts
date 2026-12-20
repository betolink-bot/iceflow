/**
 * Minimal WebGL2 helpers: context creation with capability checks, shader
 * compilation with readable errors, and float-texture / FBO utilities.
 *
 * Everything here is pure of DOM layout so it can be unit-tested with a mock
 * context where a real GL context is unavailable.
 */

export class GlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GlError';
  }
}

export interface GlCapabilities {
  colorBufferFloat: boolean;
  floatLinear: boolean;
  maxTextureSize: number;
  maxVertexAttribs: number;
}

/** Inspect a WebGL2 context for the extensions this app needs. */
export function checkCapabilities(gl: WebGL2RenderingContext): GlCapabilities {
  const colorBufferFloat =
    gl.getExtension('EXT_color_buffer_float') !== null ||
    gl.getExtension('EXT_color_buffer_half_float') !== null;
  const floatLinear = gl.getExtension('OES_texture_float_linear') !== null;
  return {
    colorBufferFloat,
    floatLinear,
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    maxVertexAttribs: gl.getParameter(gl.MAX_VERTEX_ATTRIBS) as number,
  };
}

/** Throw a clear, user-facing error when required float rendering is missing. */
export function requireFloatRendering(gl: WebGL2RenderingContext): void {
  const caps = checkCapabilities(gl);
  if (!caps.colorBufferFloat) {
    throw new GlError(
      'This GPU/browser does not support floating-point render targets ' +
        '(EXT_color_buffer_float). IceFlow needs WebGL2 with float color buffers ' +
        'for the particle simulation.',
    );
  }
}

/** Create a WebGL2 context on a canvas, or throw a clear error. */
export function createGLContext(canvas: HTMLCanvasElement): WebGL2RenderingContext {
  const gl = canvas.getContext('webgl2', {
    // alpha: the particle canvas is composited over the map canvas.
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    premultipliedAlpha: true,
  });
  if (!gl) {
    throw new GlError('WebGL2 is not available in this browser.');
  }
  return gl;
}

export function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
  label: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new GlError(`Could not create shader (${label})`);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown error';
    gl.deleteShader(shader);
    throw new GlError(`Shader compile failed (${label}): ${log}`);
  }
  return shader;
}

export function linkProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
  label: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource, `${label}:vertex`);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource, `${label}:fragment`);
  const program = gl.createProgram();
  if (!program) throw new GlError(`Could not create program (${label})`);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? 'unknown error';
    gl.deleteProgram(program);
    throw new GlError(`Program link failed (${label}): ${log}`);
  }
  return program;
}

/** Uniform locations, cached in a plain object. */
export function uniformLocations(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  names: readonly string[],
): Record<string, WebGLUniformLocation | null> {
  const out: Record<string, WebGLUniformLocation | null> = {};
  for (const name of names) out[name] = gl.getUniformLocation(program, name);
  return out;
}

/**
 * A float texture (linear filtering optional). `channels: 2` creates an RG32F
 * texture (data is 2 floats per texel) for the mercator LUT; the default is
 * RGBA32F (4 floats per texel).
 */
export function createFloatTexture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  opts: { linear?: boolean; data?: Float32Array | null; channels?: 2 | 4 } = {},
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new GlError('Could not create texture');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, opts.linear ? gl.LINEAR : gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, opts.linear ? gl.LINEAR : gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const rg = opts.channels === 2;
  const internalFormat = rg ? gl.RG32F : gl.RGBA32F;
  const format = rg ? gl.RG : gl.RGBA;
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, gl.FLOAT, opts.data ?? null);
  return tex;
}

/** A framebuffer bound to a texture, with a completeness check. */
export function createFramebuffer(
  gl: WebGL2RenderingContext,
  texture: WebGLTexture,
  label: string,
): WebGLFramebuffer {
  const fbo = gl.createFramebuffer();
  if (!fbo) throw new GlError(`Could not create framebuffer (${label})`);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    throw new GlError(`Framebuffer incomplete (${label}): status 0x${status.toString(16)}`);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return fbo;
}
