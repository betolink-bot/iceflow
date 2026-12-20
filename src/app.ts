/**
 * IceFlow app: wires map, field loading, particle simulation and UI.
 *
 * Layers (bottom to top):
 *   1. MapLibre map (or a plain background when unavailable).
 *   2. WebGL2 canvas with the particle trails, composited over the map.
 *   3. DOM UI panel.
 */

import { ITSLIVE_GREENLAND } from './data/itslive/catalog';
import type { DatasetDescriptor } from './data/itslive/catalog';
import { FieldCache } from './data/field-cache';
import { fieldFromComponents, fieldToTextureData } from './data/field-builder';
import type { VectorField } from './data/vector-field';
import type { BBox } from './data/projection';
import {
  buildJacobian,
  clipAffine,
  createMap,
  mapJacobian,
  mat2ToGL,
  mercatorScreenCallbacks,
  viewportRPBounds,
} from './map/map';
import type { Affine2 } from './map/map';
import { ParticleSimulation } from './particles/simulation';
import { TrailRenderer, createFieldTexture } from './particles/renderer';
import { GlError, checkCapabilities, createGLContext, requireFloatRendering } from './particles/gl';
import { createControls, DEFAULT_SETTINGS } from './ui/controls';
import type { Settings } from './ui/controls';
import type { RasterRequest, RasterResponse } from './workers/raster-worker';

/** Debounce for field rebuilds on map move / zoom. */
const FIELD_DEBOUNCE_MS = 400;
/** Zoom change beyond this triggers a field rebuild. */
const ZOOM_THRESHOLD = 0.35;
/** Seconds a particle lives before respawn. */
const MAX_AGE_S = 30;

interface ViewState {
  center: { lon: number; lat: number };
  zoom: number;
  width: number;
  height: number;
}

interface FieldResult {
  raw: {
    vx: Float32Array;
    vy: Float32Array;
    width: number;
    height: number;
    bbox: BBox;
    noData: number;
  };
  width: number;
  height: number;
  level?: number;
}

export async function startApp(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) throw new Error('missing #app');

  const dataset: DatasetDescriptor = ITSLIVE_GREENLAND;
  const settings: Settings = { ...DEFAULT_SETTINGS };

  // --- DOM layout -------------------------------------------------------
  const mapContainer = document.createElement('div');
  mapContainer.className = 'map';
  const glCanvas = document.createElement('canvas');
  glCanvas.className = 'particles';
  const controls = createControls(dataset.id, settings, {
    onSettingsChange: (next) => {
      const countChanged = next.particleCount !== settings.particleCount;
      const resChanged = next.fieldResolution !== settings.fieldResolution;
      Object.assign(settings, next);
      if (countChanged) recreateParticles();
      if (resChanged || countChanged) scheduleRebuild(true);
    },
  });
  root.append(mapContainer, glCanvas, controls.element);

  // --- map (optional) ---------------------------------------------------
  const mapResult = await createMap(mapContainer, dataset.region.center, dataset.region.zoom);
  const map = mapResult?.map ?? null;
  const maplibre = mapResult?.mod ?? null;
  let view: ViewState = {
    center: dataset.region.center,
    zoom: dataset.region.zoom,
    width: window.innerWidth,
    height: window.innerHeight,
  };
  if (map) {
    const updateView = () => {
      const c = map.getCenter();
      view = {
        center: { lon: c.lng, lat: c.lat },
        zoom: map.getZoom(),
        width: window.innerWidth,
        height: window.innerHeight,
      };
    };
    map.on('move', updateView);
    map.on('zoom', updateView);
    updateView();
  }

  // --- WebGL ------------------------------------------------------------
  glCanvas.width = Math.floor(window.innerWidth);
  glCanvas.height = Math.floor(window.innerHeight);
  let gl: WebGL2RenderingContext;
  try {
    gl = createGLContext(glCanvas);
    requireFloatRendering(gl);
  } catch (err) {
    controls.setStatus({ error: err instanceof GlError ? err.message : String(err) });
    return;
  }
  const caps = checkCapabilities(gl);
  let simulation: ParticleSimulation;
  let renderer: TrailRenderer;

  const createParticleSystems = () => {
    simulation = new ParticleSimulation(gl, {
      particleCount: settings.particleCount,
      maxAge: MAX_AGE_S,
    });
    renderer = new TrailRenderer(gl, {
      width: glCanvas.width,
      height: glCanvas.height,
      particleCount: settings.particleCount,
    });
  };
  createParticleSystems();

  // --- field loading ----------------------------------------------------
  const fieldCache = new FieldCache();
  let field: VectorField | null = null;
  /**
   * Timestamp of the last map movement. The screen-space trails smear while
   * the globe moves, so animation is skipped for a short window after any
   * move event (a timestamp, not a flag: MapLibre can fire `move` without a
   * matching `moveend`, which would leave a flag stuck).
   */
  let lastMapMove = 0;
  let fieldTexture: WebGLTexture | null = null;
  let rebuildTimer: number | undefined;
  let requestId = 0;
  let inFlight = false;
  /** A rebuild was requested while one was in flight; run it again after. */
  let pendingRebuild: { forceRespawn: boolean } | null = null;
  const worker = createWorker();

  const currentViewport = (): BBox | null => {
    if (map && maplibre) {
      const t = map.transform;
      const width = map.getCanvas().clientWidth;
      const height = map.getCanvas().clientHeight;
      return viewportRPBounds(
        (p) => {
          const ll = t.screenPointToLocation(new maplibre.Point(p.x, p.y));
          return { lon: ll.lng, lat: ll.lat };
        },
        width,
        height,
      );
    }
    const cb = mercatorScreenCallbacks(view.center, view.zoom, view.width, view.height);
    return viewportRPBounds(cb.unproject, view.width, view.height);
  };

  const currentJacobian = (): Affine2 | null => {
    if (map && maplibre) return mapJacobian(map, maplibre.Point, maplibre.LngLat);
    const cb = mercatorScreenCallbacks(view.center, view.zoom, view.width, view.height);
    return buildJacobian(cb.unproject, cb.project, view.width, view.height);
  };

  const fieldUniforms = () => {
    if (!field || !fieldTexture) return null;
    return {
      texture: fieldTexture,
      bbox: [field.bbox.minX, field.bbox.minY, field.bbox.maxX, field.bbox.maxY] as [
        number,
        number,
        number,
        number,
      ],
      width: field.width,
      height: field.height,
    };
  };

  const applyField = (f: VectorField, level?: number) => {
    field = f;
    if (fieldTexture) gl.deleteTexture(fieldTexture);
    fieldTexture = createFieldTexture(gl, f.width, f.height, fieldToTextureData(f), caps.floatLinear);
    controls.setStatus({
      fieldResolution: { width: f.width, height: f.height, level },
      message: `${f.validCount.toLocaleString()} valid cells`,
    });
  };

  const requestField = (bbox: BBox, size: number, id: number): Promise<FieldResult | null> =>
    new Promise((resolve, reject) => {
      if (worker) {
        const msg: RasterRequest = {
          type: 'read-field',
          requestId: id,
          dataset,
          bbox,
          width: size,
          height: size,
        };
        const onMessage = (e: MessageEvent<RasterResponse>) => {
          if (e.data.requestId !== id) return;
          worker.removeEventListener('message', onMessage);
          if (e.data.type === 'field') {
            resolve({
              raw: {
                vx: e.data.vx,
                vy: e.data.vy,
                width: e.data.width,
                height: e.data.height,
                bbox: e.data.bbox,
                noData: e.data.noData,
              },
              width: e.data.width,
              height: e.data.height,
              level: e.data.levels.vx,
            });
          } else {
            reject(new Error(e.data.message));
          }
        };
        worker.addEventListener('message', onMessage);
        worker.postMessage(msg);
      } else {
        // Fallback: main-thread read (still only the requested window).
        Promise.all([
          import('./data/itslive/cog-reader'),
          import('./data/itslive/adapter'),
        ])
          .then(async ([{ RemoteCog }, { readComponents }]) => {
            const vx = await RemoteCog.open(dataset.components.vx);
            const vy = await RemoteCog.open(dataset.components.vy);
            const c = await readComponents(dataset, { vx, vy }, bbox, {
              width: size,
              height: size,
            });
            resolve({ raw: c, width: c.width, height: c.height, level: c.levels.vx });
          })
          .catch(reject);
      }
    });

  const buildField = async (respawnRequested = false): Promise<void> => {
    const bbox = currentViewport();
    if (!bbox) return;
    const size = settings.fieldResolution;
    const req = {
      datasetId: dataset.id,
      regionId: dataset.region.id,
      bbox,
      width: size,
      height: size,
    };
    const cached = fieldCache.get(req);
    if (cached) {
      applyField(cached);
      return;
    }
    if (inFlight) {
      // Coalesce: keep the strongest request (a respawn request wins) and
      // re-run once the in-flight read finishes.
      pendingRebuild = { forceRespawn: (pendingRebuild?.forceRespawn ?? false) || respawnRequested };
      return;
    }
    inFlight = true;
    controls.setStatus({ loading: true });
    const id = ++requestId;
    try {
      const result = await requestField(req.bbox, size, id);
      if (id !== requestId || !result) return; // superseded or empty
      if (result.width === 0 || result.height === 0) {
        controls.setStatus({ message: 'No velocity data covers this view.' });
        return;
      }
      const built = fieldFromComponents(result.raw, result.width, result.height);
      fieldCache.set(req, built);
      applyField(built, result.level);
    } catch (err) {
      controls.setStatus({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      inFlight = false;
      const pending = pendingRebuild;
      pendingRebuild = null;
      if (pending) void buildField(pending.forceRespawn);
    }
  };

  const respawn = () => {
    const uniforms = fieldUniforms();
    if (!uniforms) return;
    const j = currentJacobian();
    if (!j) return;
    simulation.spawn(uniforms, mat2ToGL(j.a), j.b, MAX_AGE_S);
    renderer.clear();
  };

  const scheduleRebuild = (forceRespawn = false) => {
    window.clearTimeout(rebuildTimer);
    rebuildTimer = window.setTimeout(() => {
      void buildField(forceRespawn).then(() => {
        // A new field invalidates spawn positions; re-seed when the
        // particle system was recreated or the user changed resolution.
        if (forceRespawn) respawn();
      });
    }, FIELD_DEBOUNCE_MS);
  };

  function recreateParticles(): void {
    simulation.dispose();
    renderer.dispose();
    createParticleSystems();
    respawn();
  }

  // Initial field load, then spawn.
  await buildField();
  if (field) respawn();

  // Rebuild when the view changes substantially (zoom past the threshold or
  // a pan larger than a quarter of the viewport).
  if (map) {
    let lastZoom = view.zoom;
    let lastBBox = currentViewport();
    // Trail buffers live in screen space: while the globe moves they would
    // smear stale streaks across the new view (the "smudging" artifact), so
    // the animation freezes during movement and clears once it settles.
    map.on('movestart', () => {
      lastMapMove = performance.now();
    });
    map.on('move', () => {
      lastMapMove = performance.now();
    });
    map.on('moveend', () => {
      lastMapMove = 0;
      // Drop the stale screen-space trails; particles respawn in the new view.
      renderer.clear();
      const bbox = currentViewport();
      const zoomChanged = Math.abs(map.getZoom() - lastZoom) > ZOOM_THRESHOLD;
      let moved = zoomChanged;
      if (!moved && bbox && lastBBox) {
        const dx = Math.abs(bbox.minX - lastBBox.minX);
        const dy = Math.abs(bbox.minY - lastBBox.minY);
        const spanX = lastBBox.maxX - lastBBox.minX;
        const spanY = lastBBox.maxY - lastBBox.minY;
        moved = dx > spanX * 0.25 || dy > spanY * 0.25;
      }
      if (moved) {
        lastZoom = map.getZoom();
        lastBBox = bbox;
        scheduleRebuild();
      } else {
        // Small pan: the field still covers the view; just re-seed.
        respawn();
      }
    });
  }

  // --- render loop ------------------------------------------------------
  let last = performance.now();
  const frame = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    requestAnimationFrame(frame);
    const uniforms = fieldUniforms();
    // 120 ms grace after the last move event so the final frame settles.
    const moving = lastMapMove !== 0 && now - lastMapMove < 120;
    if (settings.paused || moving || !uniforms || !fieldTexture) return;
    const j = currentJacobian();
    if (!j) return;
    simulation.step({
      field: uniforms,
      mapA: mat2ToGL(j.a),
      mapB: j.b,
      dt,
      yearsPerSecond: settings.yearsPerSecond,
      maxAge: MAX_AGE_S,
    });
    const clip = clipAffine(j, glCanvas.width, glCanvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    renderer.render({
      stateTexture: simulation.currentStateTexture,
      stateSize: simulation.size,
      field: uniforms,
      mapA: mat2ToGL(clip.a),
      mapB: clip.b,
      // Retention per second: frame-rate independent trail decay.
      fade: Math.pow(settings.trailLength, dt),
      pointSize: 1.75,
    });
  };
  requestAnimationFrame(frame);

  // Resize handling
  window.addEventListener('resize', () => {
    glCanvas.width = Math.floor(window.innerWidth);
    glCanvas.height = Math.floor(window.innerHeight);
    view.width = window.innerWidth;
    view.height = window.innerHeight;
    renderer.resize(glCanvas.width, glCanvas.height);
  });
}

function createWorker(): Worker | null {
  try {
    return new Worker(new URL('./workers/raster-worker-entry.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    return null;
  }
}
