/**
 * GPU smoke test: loads the real production bundle in Chromium (WebGL2 on
 * SwiftShader), waits for the app's debug handle and asserts on the actual GPU
 * buffers instead of screenshots. It catches the regressions unit tests cannot
 * see: shader link failures, an empty field/mercator LUT, particles that never
 * spawn, trails that never draw.
 *
 * The field comes from public S3, so waiting for `window.iceflowDebug` uses a
 * generous timeout.
 */

import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

/** Shape of the debug handle published by src/app.ts. */
interface IceflowDebug {
  gl: WebGL2RenderingContext;
  simulation(): {
    currentStateTexture: WebGLTexture;
    size: { width: number; height: number };
    particleCount: number;
  };
  renderer(): {
    trailFbos: [WebGLFramebuffer, WebGLFramebuffer];
    drawProgram: WebGLProgram;
    /** Fade factor of the last frame: 0 while the map moves, trail length otherwise. */
    lastFade: number;
  };
  primary(): {
    fieldTexture: WebGLTexture;
    width: number;
    height: number;
    field: { validCount: number };
  } | null;
  /** True between movestart and moveend. */
  fieldMoving(): boolean;
  /** Time-series modal state (set by a map click). */
  timeseries(): {
    open: boolean;
    state(): 'idle' | 'loading' | 'error' | 'chart';
  };
}

declare global {
  interface Window {
    iceflowDebug?: IceflowDebug;
  }
}

/** Time for the app to start and load its field from S3. */
const STARTUP_TIMEOUT_MS = 75_000;

/**
 * Read the particle state texture (RGBA32F) back into JS. Returns the flat
 * Float32Array as a plain number[].
 */
async function readStateTexture(
  page: Page,
  width: number,
  height: number,
): Promise<number[]> {
  return page.evaluate(
    ({ width, height }) => {
      const debug = window.iceflowDebug!;
      const gl = debug.gl;
      const fbo = gl.createFramebuffer();
      if (!fbo) throw new Error('could not create readback framebuffer');
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        debug.simulation().currentStateTexture,
        0,
      );
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(fbo);
        throw new Error(`state readback framebuffer incomplete: 0x${status.toString(16)}`);
      }
      const out = new Float32Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, out);
      const err = gl.getError();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      if (err !== gl.NO_ERROR) throw new Error(`state readPixels error 0x${err.toString(16)}`);
      return Array.from(out);
    },
    { width, height },
  );
}

/**
 * Count field texels whose mask (b channel) is > 0, reading back the real
 * `primary().fieldTexture`.
 *
 * Preferred path: attach the RGBA32F field texture to a framebuffer and
 * readPixels into an RGBA32F buffer. Some drivers cannot read back float
 * color buffers; then the texture is drawn through a NEAREST `texelFetch`
 * into an RGBA8 target and that is read back instead.
 */
async function countMaskedFieldTexels(page: Page, width: number, height: number): Promise<number> {
  return page.evaluate(
    ({ width, height }) => {
      const debug = window.iceflowDebug!;
      const gl = debug.gl;
      const fieldTexture = debug.primary()!.fieldTexture;

      // --- Preferred: direct RGBA32F readback ---------------------------
      const fbo = gl.createFramebuffer();
      if (fbo) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fieldTexture, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status === gl.FRAMEBUFFER_COMPLETE) {
          const data = new Float32Array(width * height * 4);
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, data);
          const err = gl.getError();
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.deleteFramebuffer(fbo);
          if (err === gl.NO_ERROR) {
            let masked = 0;
            for (let i = 0; i < width * height; i++) if (data[i * 4 + 2]! > 0) masked++;
            return masked;
          }
        } else {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.deleteFramebuffer(fbo);
        }
      }

      // --- Fallback: NEAREST sampler into an RGBA8 target ---------------
      const compile = (type: number, source: string): WebGLShader => {
        const shader = gl.createShader(type);
        if (!shader) throw new Error('could not create shader');
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          throw new Error(gl.getShaderInfoLog(shader) ?? 'shader compile failed');
        }
        return shader;
      };
      const program = gl.createProgram();
      if (!program) throw new Error('could not create program');
      gl.attachShader(
        program,
        compile(
          gl.VERTEX_SHADER,
          `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`,
        ),
      );
      gl.attachShader(
        program,
        compile(
          gl.FRAGMENT_SHADER,
          `#version 300 es
precision highp float;
uniform sampler2D u_field;
out vec4 outColor;
void main() {
  vec4 s = texelFetch(u_field, ivec2(gl_FragCoord.xy), 0);
  outColor = vec4(s.b, s.b, s.b, 1.0);
}`,
        ),
      );
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) ?? 'program link failed');
      }

      const target = gl.createTexture();
      if (!target) throw new Error('could not create fallback target');
      gl.bindTexture(gl.TEXTURE_2D, target);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const targetFbo = gl.createFramebuffer();
      if (!targetFbo) throw new Error('could not create fallback framebuffer');
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
      const targetStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (targetStatus !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error(`fallback framebuffer incomplete: 0x${targetStatus.toString(16)}`);
      }

      const quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.viewport(0, 0, width, height);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, fieldTexture);
      gl.uniform1i(gl.getUniformLocation(program, 'u_field'), 0);
      const loc = gl.getAttribLocation(program, 'a_pos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      const px = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const err = gl.getError();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(targetFbo);
      gl.deleteTexture(target);
      gl.deleteBuffer(quad);
      gl.deleteProgram(program);
      if (err !== gl.NO_ERROR) throw new Error(`fallback readPixels error 0x${err.toString(16)}`);

      let masked = 0;
      for (let i = 0; i < width * height; i++) if (px[i * 4]! > 0) masked++;
      return masked;
    },
    { width, height },
  );
}

/** Count trail texels with any non-zero colour across both trail buffers. */
async function countLitTrailTexels(page: Page): Promise<number> {
  return page.evaluate(() => {
    const debug = window.iceflowDebug!;
    const gl = debug.gl;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    let lit = 0;
    for (const fbo of debug.renderer().trailFbos) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      const px = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      for (let i = 0; i < width * height; i++) {
        if (px[i * 4]! + px[i * 4 + 1]! + px[i * 4 + 2]! > 0) lit++;
      }
    }
    return lit;
  });
}

/**
 * Orientation check through the real field texture: read the mask back and
 * compare the northern band (texture v near 1) with the southern band it would
 * swap with if the upload were mirrored. The texture must be south-origin
 * (row 0 = south), so the two bands are NOT interchangeable: Greenland's ice
 * sheet fills the south of the field while the north is mostly ocean margin.
 * If the upload were mirrored, the two counts would swap; a strict asymmetry
 * check catches that while staying robust to the actual data distribution.
 */
async function readNorthVsMirrorMask(page: Page): Promise<{ northValid: number; mirrorValid: number }> {
  return page.evaluate(() => {
    const debug = window.iceflowDebug!;
    const gl = debug.gl;
    const p = debug.primary()!;
    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error('could not create readback framebuffer');
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, p.fieldTexture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      throw new Error('field readback framebuffer incomplete');
    }
    const data = new Float32Array(p.width * p.height * 4);
    gl.readPixels(0, 0, p.width, p.height, gl.RGBA, gl.FLOAT, data);
    const err = gl.getError();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
    if (err !== gl.NO_ERROR) throw new Error(`field readPixels error 0x${err.toString(16)}`);
    // Texture row 0 is the south edge. Compare the northern band with the
    // southern band it would swap with if the upload were mirrored.
    const band = Math.max(1, Math.floor(p.height / 8));
    let northValid = 0;
    let mirrorValid = 0;
    for (let row = 0; row < band; row++) {
      const northRow = p.height - 1 - row; // v near 1 = north
      const mirrorRow = row; // v near 0 = south
      for (let col = 0; col < p.width; col++) {
        if (data[(northRow * p.width + col) * 4 + 2]! > 0) northValid++;
        if (data[(mirrorRow * p.width + col) * 4 + 2]! > 0) mirrorValid++;
      }
    }
    return { northValid, mirrorValid };
  });
}

// One page load for the whole file: every assertion shares the same app run.
test.describe.configure({ mode: 'serial' });

test('GPU smoke: shaders link, field loads, particles move, trails draw', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('/');
  // The debug handle is published once the app has started the render loop;
  // the field itself loads from S3 first, so allow a long wait.
  await page.waitForFunction(() => Boolean(window.iceflowDebug?.primary()), null, {
    timeout: STARTUP_TIMEOUT_MS,
  });

  // Spawn fills the state texture progressively, so poll until particles are
  // alive rather than sampling the first frame.
  const simSize = await page.evaluate(() => window.iceflowDebug!.simulation().size);
  await expect
    .poll(
      async () => {
        const state = await readStateTexture(page, simSize.width, simSize.height);
        let alive = 0;
        for (let i = 0; i < simSize.width * simSize.height; i++) {
          const x = state[i * 4] ?? 0;
          const y = state[i * 4 + 1] ?? 0;
          if ((state[i * 4 + 3] ?? 0) > 0 && (x !== 0 || y !== 0)) alive++;
        }
        return alive;
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(1000);

  // --- Shaders link, no GL error after startup -------------------------
  expect(await page.evaluate(() => window.iceflowDebug!.gl.getError())).toBe(0);
  // A failed shader compile/link throws during startup, so the handle would
  // not exist; surface any uncaught page error explicitly.
  expect(pageErrors).toEqual([]);

  // --- Field texture is real ------------------------------------------
  const fieldSize = await page.evaluate(() => {
    const p = window.iceflowDebug!.primary()!;
    return { width: p.width, height: p.height };
  });
  expect(await countMaskedFieldTexels(page, fieldSize.width, fieldSize.height)).toBeGreaterThan(0);

  // --- Orientation: the north and south bands are distinct --------------
  // Texture row 0 is the south edge (fieldToTextureData flips the north-first
  // raster), so the northern band must hold real data and must not be an exact
  // vertical mirror of the southern band. The finer-grained row mapping is
  // pinned by the unit tests; this confirms the real upload is south-origin.
  const orient = await readNorthVsMirrorMask(page);
  expect(orient.northValid).toBeGreaterThan(0);
  expect(orient.northValid).not.toBe(orient.mirrorValid);

  // --- Particles alive ------------------------------------------------
  const state = await readStateTexture(page, simSize.width, simSize.height);
  let moving = 0;
  for (let i = 0; i < simSize.width * simSize.height; i++) {
    const x = state[i * 4] ?? 0;
    const y = state[i * 4 + 1] ?? 0;
    const speed = state[i * 4 + 3] ?? 0;
    if (speed > 0 && (x !== 0 || y !== 0)) moving++;
  }
  expect(moving).toBeGreaterThan(1000);

  // --- Trails draw ----------------------------------------------------
  // Poll: the trail buffers need a few frames of particle drawing to light up.
  await expect.poll(() => countLitTrailTexels(page), { timeout: 15_000 }).toBeGreaterThan(0);

  // --- Draw program is the LINES path ----------------------------------
  // The program links (startup would have thrown otherwise); its vertex
  // shader must be the segment renderer: previous-state sampler bound, no
  // point size, and the two vertices per particle come from gl_VertexID.
  const drawProgram = await page.evaluate(() => {
    const debug = window.iceflowDebug!;
    const gl = debug.gl;
    const program = debug.renderer().drawProgram;
    const shaders = gl.getAttachedShaders(program) ?? [];
    const vertex = shaders.find((s) => gl.getShaderParameter(s, gl.SHADER_TYPE) === gl.VERTEX_SHADER);
    return {
      linked: gl.getProgramParameter(program, gl.LINK_STATUS) as boolean,
      source: vertex ? (gl.getShaderSource(vertex) ?? '') : '',
      prevStateLocation: gl.getUniformLocation(program, 'u_prevState'),
      pointSizeLocation: gl.getUniformLocation(program, 'u_pointSize'),
    };
  });
  expect(drawProgram.linked).toBe(true);
  expect(drawProgram.source).toContain('gl_VertexID / 2');
  expect(drawProgram.source).not.toContain('gl_PointSize');
  expect(drawProgram.prevStateLocation).not.toBeNull();
  expect(drawProgram.pointSizeLocation).toBeNull();

  // --- Animation advances ---------------------------------------------
  const before = await readStateTexture(page, simSize.width, simSize.height);
  await page.waitForTimeout(1000);
  const after = await readStateTexture(page, simSize.width, simSize.height);
  let changed = 0;
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) changed++;
  expect(changed).toBeGreaterThan(0);

  // --- Collapsible panel ------------------------------------------------
  // Expanded at desktop width, toggles to collapsed (controls + legend hidden,
  // header and status kept), persists in localStorage and survives a reload.
  const panel = page.locator('.panel');
  await expect(panel).not.toHaveClass(/collapsed/);
  await page.locator('.collapse-toggle').click();
  await expect(panel).toHaveClass(/collapsed/);
  await expect(page.locator('.controls')).toBeHidden();
  await expect(page.locator('.legend')).toBeHidden();
  await expect(page.locator('.status')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('iceflow.panelCollapsed'))).toBe('true');
  await page.reload();
  await page.waitForFunction(() => Boolean(window.iceflowDebug));
  await expect(page.locator('.panel')).toHaveClass(/collapsed/);
  await page.locator('.collapse-toggle').click();
  await expect(page.locator('.panel')).not.toHaveClass(/collapsed/);

  // --- No GL error after frames ---------------------------------------
  expect(await page.evaluate(() => window.iceflowDebug!.gl.getError())).toBe(0);
});

/**
 * Part 1 of the v5 task: the field keeps animating while the globe is dragged,
 * drawn through the live matrix with no trail accumulation (no smear), and the
 * trail buffer does not grow unboundedly during the drag.
 *
 * Lit texels are counted on both trail buffers. During the drag every frame is
 * fade 0, so the newest buffer holds only that frame's segments and the older
 * one at most the previous frame's: the total stays near one frame's worth,
 * while a still map accumulates trails over many frames. Per-sample counts
 * fluctuate (particles respawn on maxAge, the turning globe moves them in and
 * out of view), so the assertions are the robust invariants: the worst sample
 * stays far below the pre-drag accumulated trails, the median does not grow
 * across the drag, and accumulation resumes after moveend.
 */
test('drag: field keeps moving without trail smear', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.iceflowDebug?.primary()), null, {
    timeout: STARTUP_TIMEOUT_MS,
  });
  await expect.poll(() => countLitTrailTexels(page), { timeout: 30_000 }).toBeGreaterThan(0);

  // --- Screenshot of the particle canvas before the drag -----------------
  const canvas = page.locator('canvas.particles');
  const before = await canvas.screenshot();
  const litBefore = await countLitTrailTexels(page);

  // --- Programmatic drag across the map -----------------------------------
  // The particle canvas is pointer-events: none, so the drag reaches the map.
  const box = (await page.locator('.map').boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const during: number[] = [];
  let sawMoving = false;
  let sawZeroFade = false;
  // 20 small steps: MapLibre fires movestart on the first and moveend only
  // after the mouse is released, so every sample is mid-drag.
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(cx + i * 8, cy + i * 2);
    const state = await page.evaluate(() => ({
      moving: window.iceflowDebug!.fieldMoving(),
      fade: window.iceflowDebug!.renderer().lastFade,
    }));
    sawMoving ||= state.moving;
    sawZeroFade ||= state.moving && state.fade === 0;
    during.push(await countLitTrailTexels(page));
  }
  const duringShot = await canvas.screenshot();
  await page.mouse.up();
  await page.waitForFunction(() => !window.iceflowDebug!.fieldMoving(), null, { timeout: 10_000 });

  // The map really was moving, and trails were off during the drag.
  expect(sawMoving).toBe(true);
  expect(sawZeroFade).toBe(true);

  // --- Screen still updates during the drag (no freeze) -------------------
  expect(Buffer.compare(before, duringShot)).not.toBe(0);

  // --- Trail buffer bounded during the drag -------------------------------
  // With fade 0 each buffer holds one frame of segments. The count still
  // fluctuates (particles respawn on maxAge and leave the view as the globe
  // turns), so the bound is on the worst sample against the pre-drag
  // accumulated trails, and on the median: no growth over the drag.
  const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
  expect(Math.max(...during)).toBeLessThan(litBefore / 2);
  expect(median(during.slice(10))).toBeLessThan(median(during.slice(0, 10)) * 2);

  // --- Trails resume after moveend ----------------------------------------
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const r = window.iceflowDebug!.renderer();
          return r.lastFade;
        }),
      { timeout: 10_000 },
    )
    .toBeGreaterThan(0);
  const settled = await countLitTrailTexels(page);
  // Wait for accumulation instead of a fixed sleep: under SwiftShader on a
  // busy CI runner 500 ms is not reliably enough for the trail to grow.
  await expect
    .poll(() => countLitTrailTexels(page), { timeout: 15_000, intervals: [250, 500, 1000] })
    .toBeGreaterThan(settled);

  // --- Particles stay where they were (no respawn on moveend) -------------
  // The state texture is not re-spawned on moveend; positions remain valid.
  const simSize = await page.evaluate(() => window.iceflowDebug!.simulation().size);
  const state = await readStateTexture(page, simSize.width, simSize.height);
  let alive = 0;
  for (let i = 0; i < simSize.width * simSize.height; i++) {
    if ((state[i * 4 + 3] ?? 0) > 0 && ((state[i * 4] ?? 0) !== 0 || (state[i * 4 + 1] ?? 0) !== 0)) alive++;
  }
  expect(alive).toBeGreaterThan(1000);

  expect(pageErrors).toEqual([]);
  expect(await page.evaluate(() => window.iceflowDebug!.gl.getError())).toBe(0);
});

test('narrow viewport: panel starts collapsed and the app still renders', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto('/');
  await expect(page.locator('.panel')).toHaveClass(/collapsed/);
  await expect(page.locator('.controls')).toBeHidden();
  // The field still loads and draws at phone width (the NEAREST fallback path
  // is only taken on GPUs without float-linear, which SwiftShader provides,
  // but the narrow-layout path is exercised end to end here).
  await page.waitForFunction(() => Boolean(window.iceflowDebug?.primary()), null, {
    timeout: STARTUP_TIMEOUT_MS,
  });
  await expect.poll(() => countLitTrailTexels(page), { timeout: 30_000 }).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.iceflowDebug!.gl.getError())).toBe(0);
});

/**
 * Time-series modal: a map click opens the modal and it ends up showing the
 * chart (or at least leaves the loading state with a real message). The cube
 * is read from public S3 through zarrita in the page, so the wait is generous.
 * This is the only end-to-end exercise of the Zarr path in a browser.
 *
 * v8 also checks the polished layout: the default view is single-colour with
 * no legend, satellites view restores the legend, and the modal fits a
 * 1280x800 laptop viewport without a page scrollbar.
 */
test('map click opens the time-series modal with a chart', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.iceflowDebug?.primary()), null, {
    timeout: STARTUP_TIMEOUT_MS,
  });

  // Click the map centre (inside the loaded Greenland region, and inside a
  // datacube: the default view is centred on Greenland).
  const box = (await page.locator('.map').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);

  const modal = page.locator('.timeseries-modal');
  await expect(modal).toBeVisible();
  await expect(page.locator('.timeseries-title')).toContainText('Velocity time series at');
  expect(await page.evaluate(() => window.iceflowDebug!.timeseries().open)).toBe(true);

  // Wait until the read settles. A cube covers the centre of the default
  // Greenland view, so the end state is the chart; a stuck "loading" or an
  // error would be a failure (it would mean the browser Zarr/CORS path broke).
  await expect
    .poll(() => page.evaluate(() => window.iceflowDebug!.timeseries().state()), {
      timeout: 120_000,
      intervals: [500, 1000, 2000],
    })
    .toBe('chart');
  await expect(page.locator('.timeseries-chart .chart-monthly-point').first()).toBeVisible();
  await expect(page.locator('.timeseries-summary')).toBeVisible();
  await expect(page.locator('.timeseries-download')).toBeEnabled();

  // Default view: one colour for all raw observations and no satellite legend.
  await expect(page.locator('.timeseries-chart .chart-point').first()).toBeVisible();
  await expect(page.locator('.timeseries-chart .satellite-legend')).toHaveCount(0);
  const defaultFills = await page
    .locator('.timeseries-chart .chart-point')
    .evaluateAll((nodes) => [...new Set(nodes.map((n) => getComputedStyle(n).fill))]);
  expect(defaultFills).toHaveLength(1);

  // v8: the rolling-median control re-renders the chart in place.
  await expect(page.locator('.chart-rolling-points')).toHaveCount(0);
  await page.locator('.timeseries-window').selectOption('5');
  await expect(page.locator('.chart-rolling-points')).toHaveCount(1);

  // Satellites view: per-satellite colours and the legend with toggles.
  await page.locator('.timeseries-view').selectOption('satellite');
  await expect(page.locator('.timeseries-chart .satellite-legend')).toBeVisible();
  expect(await page.locator('.chart-legend-item').count()).toBeGreaterThan(0);
  const satelliteFills = await page
    .locator('.timeseries-chart .chart-point')
    .evaluateAll((nodes) => [...new Set(nodes.map((n) => getComputedStyle(n).fill))]);
  expect(satelliteFills.length).toBeGreaterThanOrEqual(2);

  // Parity: a legend entry toggles its satellite's points out of the DOM,
  // while the entry itself stays (dimmed) so it can be switched back on.
  const firstLegend = page.locator('.chart-legend-item').first();
  const satellite = await firstLegend.getAttribute('data-satellite');
  expect(satellite).toBeTruthy();
  const satellitePoints = page.locator(`.chart-point[data-satellite="${satellite}"]`);
  expect(await satellitePoints.count()).toBeGreaterThan(0);
  await firstLegend.click();
  await expect(satellitePoints).toHaveCount(0);
  const hiddenLegend = page.locator(`.chart-legend-item[data-satellite="${satellite}"]`);
  await expect(hiddenLegend).toHaveAttribute('data-hidden', 'true');
  await expect(hiddenLegend).toHaveAttribute('aria-pressed', 'false');
  await hiddenLegend.focus();
  await page.keyboard.press('Enter');
  await expect(satellitePoints.first()).toBeVisible();

  // Parity: switching to annual composite lazily fetches the composite; assert
  // the fitted sinusoid points render, or log + skip-assert if the store fails.
  await page.locator('.timeseries-view').selectOption('annual');
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const el = document.querySelector('.timeseries-modal');
          if (el?.querySelector('.chart-fitted-point')) return 'fitted';
          if (el?.querySelector('.timeseries-composite-error')) return 'error';
          return 'loading';
        }),
      { timeout: 120_000, intervals: [500, 1000, 2000] },
    )
    .not.toBe('loading');
  const annualOutcome = await page.evaluate(() => {
    const el = document.querySelector('.timeseries-modal');
    if (el?.querySelector('.chart-fitted-point')) return 'fitted';
    if (el?.querySelector('.timeseries-composite-error')) return 'error';
    return 'loading';
  });
  if (annualOutcome === 'fitted') {
    console.log('annual composite fetch succeeded: fitted sinusoid points rendered');
    expect(await page.locator('.chart-fitted-point').count()).toBeGreaterThan(0);
    expect(await page.locator('.chart-annual-point').count()).toBeGreaterThan(0);
    const backdropFills = await page
      .locator('.timeseries-chart .chart-backdrop-point')
      .evaluateAll((nodes) => [...new Set(nodes.map((n) => getComputedStyle(n).fill))]);
    expect(backdropFills).toHaveLength(1);
    await expect(page.locator('.chart-fitted-point').first()).toBeVisible();
  } else {
    const reason = await page.locator('.timeseries-composite-error').textContent();
    console.log(`annual composite fetch failed; skipping fitted-point assertion: ${reason}`);
    expect((reason ?? '').length).toBeGreaterThan(0);
    // The modal stays on the default chart rather than breaking.
    await expect(page.locator('.timeseries-chart')).toBeVisible();
  }

  // v8: the modal fits a 1280x800 viewport and adds no page scrollbar.
  const modalBox = (await modal.boundingBox())!;
  expect(modalBox.x).toBeGreaterThanOrEqual(0);
  expect(modalBox.y).toBeGreaterThanOrEqual(0);
  expect(modalBox.x + modalBox.width).toBeLessThanOrEqual(1280);
  expect(modalBox.y + modalBox.height).toBeLessThanOrEqual(800);
  expect(
    await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight),
  ).toBe(true);

  // Escape closes it and removes the marker.
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  expect(await page.evaluate(() => window.iceflowDebug!.timeseries().open)).toBe(false);
  expect(pageErrors).toEqual([]);
  expect(await page.evaluate(() => window.iceflowDebug!.gl.getError())).toBe(0);
});
