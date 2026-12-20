# IceFlow

Browser-native particle visualization of the **ITS_LIVE** Greenland glacier
surface-velocity mosaic. Velocity vectors are read on demand from the public
Cloud-Optimized GeoTIFFs with HTTP range requests, resampled into an
EPSG:3413 vector field, and animated as GPU particles on a WebGL2 canvas over
a MapLibre map. There is no backend and no full-mosaic download.

## Architecture

```
src/
  app.ts                  wiring: map, field loading, particles, animation loop
  main.ts                 entry point
  color-ramp.ts           log-scaled speed -> color (shared by GLSL + legend)
  data/
    projection.ts         explicit EPSG:3413 <-> EPSG:4326 (Snyder formulas)
    vector-field.ts       VectorField: mask, magnitude, bilinear resampling
    field-cache.ts        pixel-budget LRU of built fields
    field-builder.ts      raw components -> VectorField -> RGBA texture data
    itslive/
      catalog.ts          dataset + region descriptors (URLs, NoData, CRS)
      cog-reader.ts       remote COG reader (range reads, overviews, LRU)
      adapter.ts          viewport bbox -> raster window -> vx/vy window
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
  ui/
    controls.ts           DOM controls, status line, legend
    styles.css
```

### Data path

1. **Viewport -> bbox.** The current map viewport corners are unprojected to
   lon/lat and converted to EPSG:3413 metres
   (`WGS 84 / NSIDC Sea Ice Polar Stereographic North`), producing a bbox.
2. **bbox -> window.** The bbox is converted to a pixel window of the 120 m
   mosaic grid (13333 x 23334) and clamped to the raster.
3. **Window -> COG read.** `RemoteCog` opens each GeoTIFF once (memoized by
   URL) and reads only the requested window. It picks the internal overview
   IFD whose resolution best matches the output size, so a zoomed-out view reads
   overview tiles instead of full-resolution ones. Decoded tiles are kept in an
   LRU; the byte-level block cache inside geotiff is bounded too.
4. **Components -> field.** `vx` and `vy` are read for the same window (the
   `v` raster is never read at runtime). NoData (`-32767`), NaN and Infinity are
   masked, and a **NoData-aware bilinear** resample produces the display grid
   (256/512/1024, default 512). Magnitude is `hypot(vx, vy)`.
5. **Field -> texture.** The field is uploaded as an RGBA32F texture
   (`vx`, `vy`, mask, magnitude) consumed by the particle shaders.

Each remote GeoTIFF is opened once and reused; only requested windows are
fetched, and never the whole mosaic.

### Particle motion

Particles live in EPSG:3413 (RP) space and are stored in RGBA32F ping-pong
textures. Every frame a fragment shader integrates all particles on the GPU:

```
dRP/dt = V(rp) * yearsPerSecond          [m/yr * yr/s = m/s]
```

where `V(rp)` is the bilinearly sampled velocity at the particle position and
`yearsPerSecond` is the user speed control. The map affine

```
J = d(screen px) / d(RP m)               (fitted least-squares from the map transform)
```

is recomputed whenever the map moves or zooms and applied at draw time
(`clip = J' * rp + b`), so the on-screen speed is `J * V * yearsPerSecond`.
Raw m/yr values are never treated as pixels per frame.

Particles spawn only where the field mask is 1 (rejection sampling). A particle
that leaves valid data is killed and respawned from the current mask, so trails
never smear across NoData regions.

### Rendering

WebGL2, float render targets (`EXT_color_buffer_float` is required; the app
shows a clear error if it is missing). Trails use two RGBA8 ping-pong
framebuffers: a fade pass decays the previous frame by a frame-rate-independent
factor, particles are drawn additively as ~1.75 px points colored by a
log-scaled magnitude ramp (1..3000 m/yr, clamped), and the trail is composited
over the map. There are no per-particle CPU updates.

## Running

```bash
npm install
npm run dev          # Vite dev server
npm run build        # type-check + production bundle in dist/
npm test             # vitest unit tests
npm run probe:itslive # read the real remote COGs and print what was fetched
```

The probe needs network access to `its-live-data.s3.amazonaws.com`.

## Scientific caveats

- The ITS_LIVE mosaic is a **composite climatology (2014-2024)**, not a
  snapshot of any single day.
- The animation is a **visualization of the velocity field, not a physical
  time simulation**: particles are advected through a static annual-mean field
  and `years per second` is a display speed, not real time.
- Velocities are **metres per year**; nothing here is real-time motion.
- NoData regions (ice-free land, ocean, masked gaps) are excluded from the
  field and particles are never spawned or advected into them.
- The color scale is logarithmic, clamped at 1 and 3000 m/yr; values outside
  that range share the end colors.

## Verification notes

- `npm run build` and `npm test` run in this environment.
- `npm run probe:itslive` reads the real remote COGs: 7 IFDs per file,
  grid 13333 x 23334, EPSG:3413, NoData -32767, 512x512 tiles, Float32.
- **WebGL2 rendering and GLSL compilation could not be executed here**: the
  sandbox has no GPU/WebGL2 context and no GLSL compiler. The shader sources are
  checked structurally by the unit tests (version directive, no removed
  `texture2D` builtins, precision ordering, ramp table consistency), but the
  rendered result has not been visually verified.
