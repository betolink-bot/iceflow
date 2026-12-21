/**
 * IceFlow app: wires map, field loading, particle simulation and UI.
 *
 * Layers (bottom to top):
 *   1. MapLibre map (or a plain background when unavailable).
 *   2. WebGL2 canvas with the particle trails, composited over the map.
 *   3. DOM UI panel.
 *
 * Data flow each time the view settles:
 *   viewport (lon/lat) -> selectRegions() -> up to 2 RGI regions
 *   -> per region: COG window read (worker) in *that region's* CRS
 *   -> VectorField (speed floor applied) -> GPU texture + mercator LUT
 *   -> particles integrate in the region's RP metres and are drawn through
 *      MapLibre's real globe projection (or a local affine fallback).
 */

import { ITSLIVE_GREENLAND, REGIONS, datasetFor } from './data/itslive/catalog';
import type { DatasetDescriptor, RegionDescriptor } from './data/itslive/catalog';
import { gridLonLatBBox, selectRegions, viewportCovered } from './data/itslive/regions';
import { GIBS_LAYER_ID } from './map/gibs';
import type { LonLatBBox, RegionExtent } from './data/itslive/regions';
import { FieldCache } from './data/field-cache';
import { fieldFromComponents, fieldToTextureData } from './data/field-builder';
import type { VectorField } from './data/vector-field';
import type { BBox, GridGeometry } from './data/projection';
import { createCrs } from './data/crs';
import type { Crs } from './data/crs';
import { buildLandMask, landMaskFootprint, loadLandMask } from './map/land-mask';
import type { LandMask } from './map/land-mask';
import {
  buildJacobian,
  clipAffine,
  createMap,
  mapJacobian,
  mat2ToGL,
  mercatorScreenCallbacks,
  updateGlacierLayers,
  viewportLonLatBounds,
  viewportRPBounds,
} from './map/map';
import type { Affine2 } from './map/map';
import { applyLayerVisibility, readStoredLayers } from './map/layers';
import type { LayerMapLike, LayerVisibility } from './map/layers';
import { readGlobeProjectionData } from './map/globe';
import { ParticleSimulation } from './particles/simulation';
import { TrailRenderer, createFieldTexture, createMercatorLutTexture } from './particles/renderer';
import { GlError, checkCapabilities, createGLContext, requireFloatRendering } from './particles/gl';
import { createControls, DEFAULT_SETTINGS } from './ui/controls';
import type { Settings } from './ui/controls';
import { createTimeseriesModal } from './ui/timeseries-modal';
import type { RasterRequest, RasterResponse } from './workers/raster-worker';

/** Debounce for field rebuilds on map move / zoom. */
const FIELD_DEBOUNCE_MS = 400;
/** Zoom change beyond this triggers a field rebuild. */
const ZOOM_THRESHOLD = 0.35;
/** Seconds a particle lives before respawn. */
const MAX_AGE_S = 30;
/** Max regions loaded at once (bandwidth bound). */
const MAX_REGIONS = 2;

interface ViewState {
  center: { lon: number; lat: number };
  zoom: number;
  width: number;
  height: number;
}

/** One loaded region: its field, GPU textures and the CRS read from its COGs. */
interface LoadedRegion {
  region: RegionDescriptor;
  dataset: DatasetDescriptor;
  field: VectorField;
  fieldTexture: WebGLTexture;
  mercatorTexture: WebGLTexture;
  coarseTexture: WebGLTexture;
  /** CRS of the region COGs, from their headers. */
  crs: Crs;
  /** Full-resolution mosaic grid in CRS metres. */
  grid: GridGeometry;
  /** lon/lat extent of the mosaic (for region selection / coverage). */
  extent: LonLatBBox;
  /** Field resolution the LUTs were built at. */
  width: number;
  height: number;
  level?: number;
}

interface RasterOutcome {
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
  epsg: number | null;
  grid: GridGeometry;
}

export async function startApp(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) throw new Error('missing #app');

  let dataset: DatasetDescriptor = ITSLIVE_GREENLAND;
  const settings: Settings = { ...DEFAULT_SETTINGS };

  // --- DOM layout -------------------------------------------------------
  const mapContainer = document.createElement('div');
  mapContainer.className = 'map';
  const glCanvas = document.createElement('canvas');
  glCanvas.className = 'particles';
  // One object shared with addGlobeContext: toggles clicked while the bundled
  // layers are still loading are applied when they arrive.
  const layerVisibility: LayerVisibility = readStoredLayers();
  const controls = createControls(dataset.id, settings, {
    onSettingsChange: (next) => {
      const countChanged = next.particleCount !== settings.particleCount;
      const resChanged = next.fieldResolution !== settings.fieldResolution;
      const floorChanged = next.speedFloor !== settings.speedFloor;
      Object.assign(settings, next);
      if (countChanged) recreateParticles();
      if (resChanged || countChanged || floorChanged) scheduleRebuild(true);
    },
    onLayerToggle: (id, visible) => {
      if (map) applyLayerVisibility(map as unknown as LayerMapLike, id, visible);
      // Glaciers load on demand: toggling the group on may need to fetch the
      // outline files of the currently selected regions.
      if (id === 'glaciers' && map) {
        void updateGlacierLayers(map, loaded.map((r) => r.region.id));
      }
    },
  }, layerVisibility);
  root.append(mapContainer, glCanvas, controls.element);

  // --- map (optional) ---------------------------------------------------
  const mapResult = await createMap(mapContainer, dataset.region.center, dataset.region.zoom, layerVisibility);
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

  // --- time-series modal ------------------------------------------------
  // Clicking the map shows that point's ITS_LIVE velocity time series. The
  // modal is independent of the particle renderer; the marker hook below is
  // the only map coupling (the modal itself never imports MapLibre).
  let clickMarker: import('maplibre-gl').Marker | null = null;
  const timeseriesModal = createTimeseriesModal({
    root,
    onMarker: (point) => {
      if (!map || !maplibre) return;
      if (!point) {
        clickMarker?.remove();
        clickMarker = null;
        return;
      }
      if (!clickMarker) {
        const markerEl = document.createElement('div');
        markerEl.className = 'timeseries-marker';
        clickMarker = new maplibre.Marker({ element: markerEl });
      }
      clickMarker.setLngLat([point.lon, point.lat]).addTo(map);
    },
  });
  if (map) {
    // A click while the modal is open updates it in place (see the modal doc).
    map.on('click', (event) => {
      timeseriesModal.open({ lon: event.lngLat.lng, lat: event.lngLat.lat });
    });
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
  if (!caps.floatLinear) {
    // Degraded but supported mode: without OES_texture_float_linear the field
    // and mercator LUT fall back to NEAREST (sampleField does its own bilinear
    // from texel fetches, so field sampling stays smooth). Say so instead of
    // silently rendering a slightly blockier field.
    controls.setStatus({
      note: 'Float-linear filtering unavailable (OES_texture_float_linear): using NEAREST sampling.',
    });
  }
  let simulation: ParticleSimulation;
  let renderer: TrailRenderer;

  /**
   * GLOBE draw path when the map transform exposes projection data (MapLibre
   * globe), affine fallback otherwise (documented behaviour: no globe, no
   * misaligned particles).
   */
  const globeAvailable = (): boolean =>
    Boolean(map && readGlobeProjectionData(map.transform) !== null);

  const createParticleSystems = () => {
    simulation = new ParticleSimulation(gl, {
      particleCount: settings.particleCount,
      maxAge: MAX_AGE_S,
      globe: globeAvailable(),
    });
    renderer = new TrailRenderer(gl, {
      width: glCanvas.width,
      height: glCanvas.height,
      particleCount: settings.particleCount,
      globe: globeAvailable(),
    });
  };
  createParticleSystems();

  // --- field loading ----------------------------------------------------
  const fieldCache = new FieldCache();
  /** Loaded regions, best first (at most MAX_REGIONS). */
  let loaded: LoadedRegion[] = [];
  let primary: LoadedRegion | null = null;
  /** Lon/lat extents of what is loaded, for coverage tests. */
  let loadedExtents: LonLatBBox[] = [];
  /** All catalog region extents (filled as regions are opened). */
  const regionExtents = new Map<string, LonLatBBox>();
  /**
   * True while the map is moving: the globe matrix changes every frame, so
   * trails (screen space) are not accumulated and the field keeps animating
   * through the live projection instead.
   */
  let moving = false;
  let rebuildTimer: number | undefined;
  let requestId = 0;
  let inFlight = false;
  /** A rebuild was requested while one was in flight; run it again after. */
  let pendingRebuild: { forceRespawn: boolean } | null = null;
  let noDataInView = false;
  const worker = createWorker();

  const screenUnproject = (): ((p: { x: number; y: number }) => { lon: number; lat: number }) => {
    if (map && maplibre) {
      // Public unproject: it handles globe projection correctly, whereas the
      // internal transform's screenPointToLocation is Mercator-only.
      const m = map;
      return (p) => {
        const ll = m.unproject(new maplibre.Point(p.x, p.y));
        return { lon: ll.lng, lat: ll.lat };
      };
    }
    const cb = mercatorScreenCallbacks(view.center, view.zoom, view.width, view.height);
    return cb.unproject;
  };

  const currentViewportLonLat = (): LonLatBBox | null =>
    viewportLonLatBounds(screenUnproject(), view.width, view.height);

  const currentViewportRP = (crs: Crs): BBox | null =>
    viewportRPBounds(screenUnproject(), view.width, view.height, 0.1, crs);

  const currentJacobian = (crs: Crs): Affine2 | null => {
    if (map && maplibre) return mapJacobian(map, maplibre.Point, maplibre.LngLat, crs);
    const cb = mercatorScreenCallbacks(view.center, view.zoom, view.width, view.height);
    return buildJacobian(cb.unproject, cb.project, view.width, view.height, 5, crs);
  };

  const regionExtent = async (region: RegionDescriptor): Promise<LonLatBBox | null> => {
    const known = regionExtents.get(region.id);
    if (known) return known;
    try {
      // Open just the vx COG header (no pixel data) to learn CRS + grid.
      const { RemoteCog } = await import('./data/itslive/cog-reader');
      const cog = await RemoteCog.open(region.components.vx);
      const { info } = cog;
      if (info.epsg === null) return null;
      const crs = createCrs(info.epsg);
      const extent = gridLonLatBBox(crs, gridOf(info));
      regionExtents.set(region.id, extent);
      return extent;
    } catch {
      return null;
    }
  };

  const requestField = (d: DatasetDescriptor, bbox: BBox, size: number, id: number): Promise<RasterOutcome | null> =>
    new Promise((resolve, reject) => {
      if (worker) {
        const msg: RasterRequest = {
          type: 'read-field',
          requestId: id,
          dataset: d,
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
              epsg: e.data.epsg,
              grid: e.data.grid,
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
          .then(async ([mods, adapterMods]) => {
            const { RemoteCog } = mods as typeof import('./data/itslive/cog-reader');
            const { readComponents } = adapterMods as typeof import('./data/itslive/adapter');
            const vx = await RemoteCog.open(d.components.vx);
            const vy = await RemoteCog.open(d.components.vy);
            const c = await readComponents(d, { vx, vy }, bbox, {
              width: size,
              height: size,
            });
            const { info } = vx;
            resolve({
              raw: c,
              width: c.width,
              height: c.height,
              level: c.levels.vx,
              epsg: info.epsg,
              grid: gridOf(info),
            });
          })
          .catch(reject);
      }
    });

  /**
   * Mercator LUT: field texel centre -> web mercator [0,1]^2 (y south).
   *
   * Row order must match the field texture that `fieldToTextureData` uploads
   * (row 0 = south, see the orientation convention in vector-field.ts): the
   * shader samples both textures at the same UV, and `rpToFieldUV` is
   * v = (rpY - minY) / spanY with v = 0 at the south edge. j = 0 is therefore
   * the SOUTH edge, and texImage2D's bottom-up row order puts it at v = 0.
   */
  const mercatorLutData = (crs: Crs, bbox: BBox, width: number, height: number): Float32Array => {
    const out = new Float32Array(width * height * 2);
    const { minX, minY, maxX, maxY } = bbox;
    for (let j = 0; j < height; j++) {
      const y = minY + (maxY - minY) * ((j + 0.5) / height);
      for (let i = 0; i < width; i++) {
        const x = minX + (maxX - minX) * ((i + 0.5) / width);
        const { lon, lat } = crs.inverse(x, y);
        // No latitude clamp: MapLibre's globe inverse (projectToSphere in the
        // shader) is exact at the poles, while clamping to +-85.05 would fold
        // every polar point onto one ring latitude and turn real radial flow
        // into fake circulation around the pole.
        const latC = Math.max(-89.999, Math.min(89.999, lat));
        const mx = (lon + 180) / 360;
        const my = 0.5 - Math.log(Math.tan(Math.PI / 4 + (latC * Math.PI) / 360)) / (2 * Math.PI);
        const o = (j * width + i) * 2;
        out[o] = mx;
        out[o + 1] = my;
      }
    }
    return out;
  };

  /** Coarse (1 texel) copy of the field bbox, for RP -> field UV in the shader. */
  const coarseFieldData = (bbox: BBox): Float32Array => {
    const cx = (bbox.minX + bbox.maxX) / 2;
    const cy = (bbox.minY + bbox.maxY) / 2;
    return new Float32Array([cx, cy, bbox.maxX - bbox.minX, bbox.maxY - bbox.minY]);
  };

  const disposeRegion = (r: LoadedRegion) => {
    gl.deleteTexture(r.fieldTexture);
    gl.deleteTexture(r.mercatorTexture);
    gl.deleteTexture(r.coarseTexture);
  };

  /**
   * Land mask for the Antarctic mosaic (EPSG:3031), built from the committed
   * `land-mask.geojson`.
   *
   * The velocity mosaics carry valid data over open ocean (sea ice and
   * iceberg drift); around Antarctica that drift circles the pole and reads as
   * concentric arcs. Clipping the field to land plus ice shelves removes the
   * artifact while keeping the ice velocity. Other regions (e.g. Greenland
   * EPSG:3413) are already glacier-covered and stay untouched. Cached per CRS;
   * a failed load leaves the field unclipped rather than breaking the app.
   */
  const landMaskCache = new Map<number, LandMask | null>();
  const landMaskFor = async (epsg: number): Promise<LandMask | null> => {
    if (epsg !== 3031) return null;
    const cached = landMaskCache.get(epsg);
    if (cached !== undefined) return cached;
    try {
      const collection = await loadLandMask(import.meta.env.BASE_URL);
      const mask = buildLandMask(collection, createCrs(epsg));
      landMaskCache.set(epsg, mask);
      return mask;
    } catch {
      landMaskCache.set(epsg, null);
      return null;
    }
  };

  /** Build a LoadedRegion from a raster outcome; null when the window is empty. */
  const makeRegion = async (
    region: RegionDescriptor,
    d: DatasetDescriptor,
    res: RasterOutcome,
  ): Promise<LoadedRegion | null> => {
    if (res.width === 0 || res.height === 0) return null;
    if (res.epsg === null) {
      controls.setStatus({ error: `Region ${region.id} declares no CRS in its COG headers` });
      return null;
    }
    // Fields are expensive to resample; reuse one when the same region window
    // (and speed floor) was built before, e.g. on a pan back to a prior view.
    const cacheReq = {
      datasetId: d.id,
      regionId: region.id,
      bbox: res.raw.bbox,
      width: res.width,
      height: res.height,
      speedFloor: settings.speedFloor,
    };
    let built = fieldCache.get(cacheReq);
    if (!built) {
      const landMask = await landMaskFor(res.epsg);
      built = fieldFromComponents(res.raw, res.width, res.height, {
        speedFloor: settings.speedFloor,
        footprint: landMask ? landMaskFootprint(landMask) : undefined,
      });
      fieldCache.set(cacheReq, built);
    }
    const crs = createCrs(res.epsg);
    const fieldTexture = createFieldTexture(gl, built.width, built.height, fieldToTextureData(built), caps.floatLinear);
    const lut = mercatorLutData(crs, built.bbox, built.width, built.height);
    // Without OES_texture_float_linear a LINEAR float texture is an
    // INVALID_OPERATION that leaves the LUT empty (every particle is then
    // culled as "behind the globe"). NEAREST is fine: the LUT is one entry per
    // field texel, so the error is at most half a texel.
    const mercatorTexture = createMercatorLutTexture(gl, built.width, built.height, lut, caps.floatLinear);
    const coarseTexture = createFloatTexture1(gl, coarseFieldData(built.bbox));
    return {
      region,
      dataset: d,
      field: built,
      fieldTexture,
      mercatorTexture,
      coarseTexture,
      crs,
      grid: res.grid,
      extent: gridLonLatBBox(crs, res.grid),
      width: built.width,
      height: built.height,
      level: res.level,
    };
  };

  const applyLoaded = (next: LoadedRegion[]) => {
    // Only dispose regions that are not part of the new set: the staged
    // publish re-applies a list that already contains earlier regions, and
    // disposing those would delete textures still in use.
    const keep = new Set(next);
    for (const r of loaded) if (!keep.has(r)) disposeRegion(r);
    loaded = next;
    primary = loaded[0] ?? null;
    loadedExtents = loaded.map((r) => r.extent);
    noDataInView = loaded.length === 0;
    // Glacier outlines follow the field selection: only the selected regions
    // are downloaded (and only while the glaciers layer is on).
    if (map) void updateGlacierLayers(map, loaded.map((r) => r.region.id));
    if (primary) {
      dataset = primary.dataset;
      controls.setStatus({
        fieldResolution: { width: primary.width, height: primary.height, level: primary.level },
        message:
          `EPSG:${primary.crs.epsg} | ${loaded.map((r) => r.region.id).join(', ')} | ` +
          `${primary.field.validCount.toLocaleString()} valid cells`,
      });
    } else {
      controls.setStatus({ message: 'No velocity data covers this view.' });
    }
  };

  const buildRegions = async (respawnRequested = false): Promise<void> => {
    const vp = currentViewportLonLat();
    if (!vp) {
      controls.setStatus({ error: 'Could not determine the viewport bounds' });
      return;
    }
    // Discover extents lazily: opening a region header is cheap, and the
    // selection policy needs every candidate's extent to rank them.
    const extents: RegionExtent[] = [];
    await Promise.all(
      REGIONS.map(async (r) => {
        const bbox = await regionExtent(r);
        if (bbox) extents.push({ id: r.id, bbox });
      }),
    );
    const selection = selectRegions(vp, extents, {
      maxRegions: MAX_REGIONS,
      fallback: 'none',
      // On a hemisphere-wide view a region that only grazes the edge would
      // starve the one under the centre.
      minOverlapFraction: 0.05,
      // The camera's actual target, not the bbox midpoint (which drifts far
      // south on a wide globe view).
      viewCenter: map ? { lon: map.getCenter().lng, lat: map.getCenter().lat } : undefined,
    });
    if (selection.regions.length === 0) {
      // Nothing intersects: keep the nearest region as the camera hint but
      // show no data (never silently show a far-away mosaic as if it were here).
      const nearest = selectRegions(vp, extents, { maxRegions: 1, fallback: 'nearest' });
      if (nearest.regions.length > 0 && !loaded.length) {
        const hint = REGIONS.find((r) => r.id === nearest.regions[0]!.id);
        if (hint) controls.setStatus({ message: `No velocity data in view (nearest: ${hint.name})` });
      }
      applyLoaded([]);
      return;
    }
    if (inFlight) {
      pendingRebuild = { forceRespawn: (pendingRebuild?.forceRespawn ?? false) || respawnRequested };
      return;
    }
    inFlight = true;
    controls.setStatus({ loading: true });
    const id = ++requestId;
    const picked = selection.regions
      .map((e) => REGIONS.find((r) => r.id === e.id))
      .filter((r): r is RegionDescriptor => r !== undefined);
    const next: LoadedRegion[] = [];
    try {
      for (const region of picked) {
        if (id !== requestId) return; // superseded
        const d = datasetFor(region);
        const crs = await crsForRegion(region);
        if (!crs) continue;
        const bbox = currentViewportRP(crs);
        if (!bbox) continue;
        const res = await requestField(d, bbox, settings.fieldResolution, id);
        if (id !== requestId || !res) continue;
        const r = await makeRegion(region, d, res);
        if (!r) continue;
        next.push(r);
        // Publish as soon as the first region is ready: waiting for every
        // region leaves the UI on "Loading..." for a long time.
        applyLoaded([...next]);
        respawn();
      }
      if (id !== requestId) {
        for (const r of next) disposeRegion(r);
        return;
      }
      // Every picked region finished (or was skipped): replace the previous
      // set with this complete one.
      applyLoaded(next);
    } catch (err) {
      controls.setStatus({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      inFlight = false;
      const pending = pendingRebuild;
      pendingRebuild = null;
      if (pending) void buildRegions(pending.forceRespawn);
      else if (respawnRequested) respawn();
    }
  };

  /** CRS of a region, from its COG headers (cached by the extent probe). */
  const crsByRegion = new Map<string, Crs>();
  const crsForRegion = async (region: RegionDescriptor): Promise<Crs | null> => {
    const known = crsByRegion.get(region.id);
    if (known) return known;
    try {
      const { RemoteCog } = await import('./data/itslive/cog-reader');
      const cog = await RemoteCog.open(region.components.vx);
      if (cog.info.epsg === null) return null;
      const crs = createCrs(cog.info.epsg);
      crsByRegion.set(region.id, crs);
      return crs;
    } catch {
      return null;
    }
  };

  const fieldUniforms = () => {
    if (!primary) return null;
    const f = primary.field;
    return {
      texture: primary.fieldTexture,
      bbox: [f.bbox.minX, f.bbox.minY, f.bbox.maxX, f.bbox.maxY] as [
        number,
        number,
        number,
        number,
      ],
      width: f.width,
      height: f.height,
    };
  };

  const speedScale = () => ({ floor: settings.speedFloor, cap: settings.speedCap });

  const respawn = () => {
    const uniforms = fieldUniforms();
    if (!uniforms || !primary) return;
    const j = currentJacobian(primary.crs);
    if (!j) return;
    // The spawn shader skips far-side positions, so it needs the live globe
    // projection (same uniforms as the draw pass).
    const proj = map ? readGlobeProjectionData(map.transform) : null;
    simulation.spawn(
      uniforms,
      mat2ToGL(j.a),
      j.b,
      MAX_AGE_S,
      speedScale(),
      proj
        ? {
            mainMatrix: Float32Array.from(proj.mainMatrix),
            fallbackMatrix: Float32Array.from(proj.fallbackMatrix),
            clippingPlane: proj.clippingPlane,
            projectionTransition: proj.projectionTransition,
            tileMercatorCoords: proj.tileMercatorCoords,
            mercatorTexture: primary.mercatorTexture,
          }
        : null,
    );
    renderer.clear();
  };

  const scheduleRebuild = (forceRespawn = false) => {
    window.clearTimeout(rebuildTimer);
    rebuildTimer = window.setTimeout(() => {
      void buildRegions(forceRespawn);
    }, FIELD_DEBOUNCE_MS);
  };

  function recreateParticles(): void {
    simulation.dispose();
    renderer.dispose();
    createParticleSystems();
    respawn();
  }

  // Initial field load, then spawn.
  await buildRegions();
  if (primary) respawn();

  // Rebuild when the view changes substantially (zoom past the threshold, a
  // pan larger than a quarter of the viewport, or leaving the loaded extents).
  if (map) {
    let lastZoom = view.zoom;
    let lastBBox = currentViewportLonLat();
    // Trail buffers live in screen space: accumulating them while the globe
    // moves would smear stale streaks across the new view. Instead the field
    // keeps animating during movement with trail accumulation off (fade 0,
    // see the render loop), and accumulation resumes on moveend.
    map.on('movestart', () => {
      moving = true;
    });
    // `idle` is a safety net: MapLibre can fire `move` without a matching
    // `moveend`, and a stuck flag would keep trails off forever.
    map.on('idle', () => {
      moving = false;
    });
    map.on('moveend', () => {
      moving = false;
      // Resume trails from a clean buffer: the frames drawn while moving are
      // single-frame snapshots, so continuing from them would connect
      // unrelated positions.
      renderer.clear();
      const bbox = currentViewportLonLat();
      const zoomChanged = Math.abs(map.getZoom() - lastZoom) > ZOOM_THRESHOLD;
      let moved = zoomChanged;
      if (!moved && bbox && lastBBox) {
        const dx = Math.abs(bbox.minLon - lastBBox.minLon);
        const dy = Math.abs(bbox.minLat - lastBBox.minLat);
        const spanX = Math.abs(lastBBox.maxLon - lastBBox.minLon);
        const spanY = lastBBox.maxLat - lastBBox.minLat;
        moved = dx > spanX * 0.25 || dy > spanY * 0.25;
      }
      // Leaving the loaded regions always rebuilds, even for a small pan.
      const uncovered = bbox ? !viewportCovered(bbox, loadedExtents) : false;
      if (moved || uncovered || noDataInView) {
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
    if (settings.paused || !uniforms || !primary) return;
    // While the globe moves the simulation and the draw pass keep running
    // through the live matrix, but trails are not accumulated: fade 0 clears
    // the buffer each frame so it shows only the current particle positions
    // (the draw pass below then adds this frame's segments). On moveend the
    // user's trail length is restored (no respawn needed: the particles are
    // where the simulation left them).
    // Over the bright GIBS Blue Marble base the additive trails are hard to
    // see: brighten each particle and shorten the trail half-life so the
    // field reads as a denser, higher-contrast streak instead of a faint haze.
    const brightBase = layerVisibility[GIBS_LAYER_ID] === true;
    const trailBase = brightBase ? Math.min(settings.trailLength, 0.9) : settings.trailLength;
    const trailFade = moving ? 0 : Math.pow(trailBase, dt);
    const j = currentJacobian(primary.crs);
    if (!j) return;
    gl.getError(); // drain
    simulation.step({
      field: uniforms,
      mapA: mat2ToGL(j.a),
      mapB: j.b,
      speed: speedScale(),
      dt,
      yearsPerSecond: settings.yearsPerSecond,
      maxAge: MAX_AGE_S,
    });
    const eStep = gl.getError();
    const clip = clipAffine(j, glCanvas.width, glCanvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // Read the live transform every frame: the globe matrix changes while
    // the camera moves (trails are screen space and are cleared on move).
    const proj = map ? readGlobeProjectionData(map.transform) : null;
    renderer.render({
      stateTexture: simulation.currentStateTexture,
      previousStateTexture: simulation.previousStateTexture,
      stateSize: simulation.size,
      field: uniforms,
      mapA: mat2ToGL(clip.a),
      mapB: clip.b,
      speed: speedScale(),
      // Retention per second: frame-rate independent trail decay. 0 while the
      // map moves, so each moving frame shows only the current positions.
      fade: trailFade,
      brightness: brightBase ? 5 : 1,
      // GLOBE path when available; the affine uniforms above stay as the
      // documented fallback for transforms without projection data.
      globe: proj
        ? {
            mainMatrix: Float32Array.from(proj.mainMatrix),
            fallbackMatrix: Float32Array.from(proj.fallbackMatrix),
            clippingPlane: proj.clippingPlane,
            projectionTransition: proj.projectionTransition,
            tileMercatorCoords: proj.tileMercatorCoords,
            mercatorTexture: primary.mercatorTexture,
          }
        : null,
    });
    const eDraw = gl.getError();
    if (eStep !== 0 || eDraw !== 0) {
      controls.setStatus({ error: `GL error step=${eStep} draw=${eDraw}` });
    }
  };
  requestAnimationFrame(frame);

  // Debug handle: lets a browser console (or the deployment smoke test)
  // inspect the live simulation and trail buffers. Harmless in production.
  (window as unknown as Record<string, unknown>).iceflowDebug = {
    gl,
    map: () => map,
    simulation: () => simulation,
    renderer: () => renderer,
    primary: () => primary,
    fieldMoving: () => moving,
    // Time-series modal: the smoke test clicks the map and waits on this,
    // reading the rendered state instead of scraping the DOM timings.
    timeseries: () => ({
      open: timeseriesModal.isOpen(),
      state: (): 'idle' | 'loading' | 'error' | 'chart' => {
        const el = timeseriesModal.element;
        if (el.querySelector('.timeseries-status.loading')) return 'loading';
        if (el.querySelector('.timeseries-status.error')) return 'error';
        if (el.querySelector('.timeseries-chart')) return 'chart';
        return 'idle';
      },
    }),
  };

  // Resize handling
  window.addEventListener('resize', () => {
    glCanvas.width = Math.floor(window.innerWidth);
    glCanvas.height = Math.floor(window.innerHeight);
    view.width = window.innerWidth;
    view.height = window.innerHeight;
    renderer.resize(glCanvas.width, glCanvas.height);
  });
}

/** Grid geometry from COG info. */
function gridOf(info: {
  originX: number;
  originY: number;
  resX: number;
  resY: number;
  width: number;
  height: number;
}): GridGeometry {
  return {
    originX: info.originX,
    originY: info.originY,
    resX: info.resX,
    resY: info.resY,
    width: info.width,
    height: info.height,
  };
}

/** 1x1 RGBA32F texture carrying the field bbox (centre + size). */
function createFloatTexture1(gl: WebGL2RenderingContext, data: Float32Array): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new GlError('Could not create coarse field texture');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, data);
  return tex;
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
