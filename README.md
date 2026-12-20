# IceFlow

Browser-native particle visualization of the **ITS_LIVE** glacier
surface-velocity mosaics. Velocity vectors are read on demand from the public
Cloud-Optimized GeoTIFFs with HTTP range requests, resampled into a vector field
in each region's own projected CRS, and animated as GPU particles on a WebGL2
canvas over a MapLibre globe. There is no backend and no full-mosaic download.

The 16 RGI regions of the ITS_LIVE 120 m velocity mosaic are catalogued. Each
COG is in a different CRS (Arctic stereographic, Antarctic stereographic, several
UTM zones); nothing assumes EPSG:3413. The CRS, grid, origin and NoData value are
read from each file's headers at open time.

## Architecture

```
src/
  app.ts                  wiring: map, region selection, particles, animation loop
  main.ts                 entry point
  color-ramp.ts           log-scaled speed -> color over [floor, cap] (GLSL + legend)
  data/
    crs.ts                generic CRS (EPSG -> proj4-style defs), createCrs()
    projection.ts         EPSG:3413 <-> EPSG:4326, mercator helpers, grid windows
    vector-field.ts       VectorField: mask (NoData AND speed floor), magnitude
    field-cache.ts        pixel-budget LRU of built fields (keyed by speed floor)
    field-builder.ts      raw components -> VectorField -> RGBA texture data
    itslive/
      catalog.ts          the 16 RGI regions (URLs, NoData, units)
      regions.ts          viewport bbox -> region selection, coverage tests
      cog-reader.ts       remote COG reader (range reads, overviews, LRU)
      adapter.ts          viewport bbox -> raster window -> vx/vy window (CRS-agnostic)
      types.ts            shared raw component type
      errors.ts           typed COG errors
  workers/
    raster-worker.ts      worker protocol + request handler (COG reads)
    raster-worker-entry.ts worker entry
  particles/
    gl.ts                 WebGL2 context, capabilities, shader/FBO helpers
    simulation.ts         GPU ping-pong particle state (RGBA32F)
    renderer.ts           trail ping-pong framebuffers + additive drawing
    shaders/              GLSL ES 3.00 sources (common, simulation, draw)
  map/
    map.ts                MapLibre setup, viewport -> RP bounds, Jacobian
    globe.ts              MapLibre globe projection data -> shader uniforms
  ui/
    controls.ts           DOM controls, status line, legend
    styles.css
```

### Data path

1. **Viewport -> lon/lat bbox.** The viewport corners (plus edge midpoints and
   centre) are unprojected; the smallest longitude arc is kept, so views that
   cross the antimeridian stay a single bbox.
2. **bbox -> regions.** `selectRegions` (regions.ts) intersects the bbox with
   every region extent (computed once from the COG headers), prefers the region
   containing the viewport centre, and keeps at most **2** regions. If nothing
   intersects it falls back to the nearest region as a hint or reports "no
   velocity data in view" -- it never pretends a distant mosaic is local.
3. **Region -> CRS.** Each COG declares its CRS in its GeoKey directory
   (`CogInfo.epsg`). `createCrs` knows the 9 EPSG codes the regions actually use;
   an unknown code is an error, never silently treated as 3413.
4. **Viewport -> bbox in that CRS.** The lon/lat viewport is converted to the
   region's projected metres (RP).
5. **bbox -> window.** The bbox is converted to a pixel window of the region's
   grid and clamped to the raster.
6. **Window -> COG read.** `RemoteCog` opens each GeoTIFF once (memoized by URL)
   and reads only the requested window, choosing the overview IFD that best
   matches the output size. Decoded tiles are kept in an LRU; geotiff's own
   block cache is bounded too.
7. **Components -> field.** `vx` and `vy` are read for the same window (the `v`
   raster is never read at runtime). NoData (`-32767`), NaN and Infinity are
   masked, a NoData-aware bilinear resample produces the display grid
   (256/512/1024, default 512), and the **speed floor** is applied. Magnitude is
   `hypot(vx, vy)`.
8. **Field -> textures.** The field is uploaded as an RGBA32F texture (`vx`,
   `vy`, mask, magnitude). A per-field RG32F **mercator LUT** is filled on the
   CPU from the region's exact CRS inverse: texel centre -> lon/lat -> web
   mercator [0,1]^2. The shader never does CRS math.

Each remote GeoTIFF is opened once and reused; only requested windows are
fetched, and never the whole mosaic.

A rebuild is triggered when the viewport leaves the loaded extents
(`viewportCovered`: centre inside a loaded region and at least half the
viewport area covered), when the zoom changes past a threshold, or when a pan
moves more than a quarter of the viewport. Requests are coalesced: a rebuild
asked for while one is in flight runs once afterwards.

### Speed floor and color scale

Velocities below the **speed floor** (default **25 m/yr**, configurable in the
UI) are treated as invalid: a pixel is valid only if it is not NoData *and*
`|V| >= floor`. Particles never spawn below the floor, are killed and respawned
when they enter it (the same path as NoData), and are never drawn below it.
25 m/yr keeps the slow interior of the ice sheets (tens of m/yr) populated
while staying above the mosaic's noise on stagnant ice.

The color ramp is logarithmic over `[floor, cap]` (cap default **1000 m/yr**,
also configurable). The legend shows the actual range (e.g. `25 - 1k m/yr`)
with ticks positioned on the same log scale as the shader, so legend and
particle colors cannot drift apart.

### Particle motion and globe projection

Particles live in the region's projected metres (RP) and are stored in RGBA32F
ping-pong textures. Every frame a fragment shader integrates all particles on
the GPU:

```
dRP/dt = V(rp) * yearsPerSecond          [m/yr * yr/s = m/s]
```

where `V(rp)` is the bilinearly sampled velocity at the particle position and
`yearsPerSecond` is the user speed control. Spawn/rejection sampling uses the
same RP bounds as the simulation.

At draw time the particle position is projected through **MapLibre's real globe
projection**, not a local affine approximation: RP metres -> lon/lat (via the
mercator LUT) -> web mercator -> MapLibre's globe matrix. Each frame the app
reads `map.transform.getProjectionDataForCustomLayer(true)` and forwards
`mainMatrix`, `fallbackMatrix`, `clippingPlane`, `projectionTransition` and
`tileMercatorCoords`; the shader replicates MapLibre's documented custom-layer
recipe (`projectToSphere` + `interpolateProjection`). Particles near the horizon
or behind the globe are culled by the clipping plane.

Trails are screen space: they are cleared whenever the map moves, and the
projection is recomputed from the live transform every frame. If a transform
does not expose projection data (old MapLibre, no globe), the app falls back to
the affine draw path (`clip = J' * rp + b` with `J = d(screen px) / d(RP m)`), so
particles stay aligned instead of being drawn with a stale globe matrix.

Particles spawn only where the field mask is 1 (rejection sampling). A particle
that leaves valid data is killed and respawned from the current mask, so trails
never smear across NoData regions.

### Rendering

WebGL2, float render targets (`EXT_color_buffer_float` is required; the app
shows a clear error if it is missing). Trails use two RGBA8 ping-pong
framebuffers: a fade pass decays the previous frame by a frame-rate-independent
factor, then each particle is drawn additively as a short **line segment** from
its previous position (the other half of the state ping-pong) to its current
one, colored by the log-scaled magnitude ramp. Segments whose endpoints are
implausibly far apart in clip space (a respawn teleport), or that are dead,
below the floor or behind the globe, are parked outside the clip volume
instead of drawn. There are no per-particle CPU updates.

## Running

```bash
npm install
npm run dev          # Vite dev server
npm run build        # type-check + production bundle in dist/
npm test             # vitest unit tests
npm run probe:itslive # read the real remote COGs and print what was fetched
```

The probe needs network access to `its-live-data.s3.amazonaws.com`. It prints,
per region, the CRS/EPSG, grid geometry, NoData value and a small window read
with min/max/valid counts.

## Testing

```bash
npm test             # unit tests (Vitest)
npm run test:browser # GPU smoke test (Playwright, Chromium)
```

The unit tests cover the pure layers: CRS/projection math, viewport -> region
selection, field building and resampling, the shader sources' structure, and
the globe uniform mapping.

The GPU smoke test runs the **production bundle** (built and served by
`vite preview`) in headless Chromium with WebGL2 on **SwiftShader**, the
software rasterizer, so it needs no GPU. It waits for the app's debug handle
(`window.iceflowDebug`), then asserts on the real GPU buffers:

- shaders compile and link, and `gl.getError()` is clean after startup;
- the field texture contains masked texels (the mercator LUT is not empty);
- more than 1000 particles are alive with a non-zero position and speed;
- both trail framebuffers contain lit texels (particles are actually drawn);
- the draw program links with the LINES path: its vertex shader pairs two
  vertices per particle from `gl_VertexID`, binds `u_prevState` and has no
  `gl_PointSize`;
- the particle state changes over one second (animation advances);
- `gl.getError()` is still clean after the frames.

Its limits: it is not a screenshot diff, so it cannot judge visual quality;
SwiftShader is a software rasterizer, so its timings say nothing about real
GPU performance; and it exercises the default start view only. It also cannot
see "teleport artifacts": the segment-rejection branch in the draw shader is
checked structurally (unit tests) and the program is checked to link, but
whether a given frame would have drawn a long fake line is not asserted.

## Scientific caveats

- The ITS_LIVE mosaic is a **composite climatology (2014-2024)**, not a
  snapshot of any single day.
- The animation is a **visualization of the velocity field, not a physical
  time simulation**: particles are advected through a static annual-mean field
  and `years per second` is a display speed, not real time.
- Velocities are **metres per year**; nothing here is real-time motion.
- NoData regions (ice-free land, ocean, masked gaps) are excluded from the
  field and particles are never spawned or advected into them.
- **Slow ice is hidden by design.** The speed floor (25 m/yr by default)
  discards slow-flowing ice to make outlet glaciers stand out. Lower it to
  see slower motion; it is a display choice, not a property of the data.
- The color scale is logarithmic over `[floor, cap]`; values outside that range
  share the end colors.
- Region extents are derived from each COG's geotransform and CRS corners; they
  are bounding boxes, so a viewport inside the box may still fall on NoData.

## Verification notes

- `npm run build`, `npm test` and `npm run test:browser` run in this
  environment (the browser test on Chromium's SwiftShader software WebGL2).
- `npm run probe:itslive` reads the real remote COGs (RGI05A and RGI01A by
  default): per-file CRS, grid, NoData and a small window read are printed, and
  the CRS is not assumed to be EPSG:3413.
- The globe projection helpers and the RP -> lon/lat -> mercator chain are unit
  tested (the mercator step against MapLibre's own `MercatorCoordinate`).
- The shader sources are checked structurally by the unit tests (version
  directive, no removed `texture2D` builtins, precision ordering, ramp table
  consistency, LINES vertex pairing) and the GPU smoke test links the real
  programs on SwiftShader. Behaviour SwiftShader cannot check (how a segment
  looks on a real GPU, whether the teleport threshold is visually right) is
  not verified.
