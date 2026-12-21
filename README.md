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
    glaciers.ts           layer definitions, glacier GeoJSON types + loader
    graticule.ts          meridian-only graticule geometry
    layers.ts             layer visibility state + localStorage persistence
  ui/
    controls.ts           DOM controls, status line, legend, Layers checkboxes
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

Trails are screen space: they are not accumulated while the map moves. The
particles keep moving instead of freezing: while the globe is dragged or zoomed
the simulation and draw passes run every frame through the live matrix, but the
trail fade is 0, so each frame shows only the current particle positions and
nothing smears. On `moveend` accumulation resumes with the user's trail length
and the particles stay where they are (no respawn). The projection is recomputed
from the live transform every frame. If a transform does not expose projection
data (old MapLibre, no globe), the app falls back to the affine draw path
(`clip = J' * rp + b` with `J = d(screen px) / d(RP m)`), so particles stay
aligned instead of being drawn with a stale globe matrix.

Particles spawn only where the field mask is 1 (rejection sampling). A particle
that leaves valid data is killed and respawned from the current mask, so trails
never smear across NoData regions. At the field boundary the draw shader fades
segments out over the last 3% of the field in field UV space
(`smoothstep(0, 0.03, distance-to-edge)`), so the rectangular bbox does not show
as a hard rim around the data.

### Base layers

Three bundled context layers sit under the particles, each toggled from the
Layers section of the panel and persisted per layer in localStorage
(`iceflow.layer.<id>`):

- **Land outline** (default on): the 110m countries, bundled as TopoJSON.
- **Graticule** (default off): meridians every 30 degrees only. Parallels read
  as rings around the pole on a globe, which is the artifact this avoids.
- **Glacier outlines + names** (default off): prepared GLIMS outlines for all
  ITS_LIVE regions (see below), drawn as thin lines with at most 20 name labels
  per region in a MapLibre symbol layer.

Glacier data is prepared offline by `scripts/prepare-glaciers.ts` and committed;
the app only loads the prepared file of each selected region. The script reads
the GLIMS inventory from Google Earth Engine (a service account key at
`GEE_KEY_FILE` or `/srv/hermes/.config/gee/service-account.json`; the NSIDC RGI
download needs an Earthdata token and is not used), keeps features of at least
5 km², simplifies rings with Douglas-Peucker at a 1.5 km tolerance, drops rings
below 0.5 km², rounds coordinates to 4 decimals and writes minified GeoJSON.
Labels prefer real inventory names (largest first) over ids, and skip
placeholder names and the ice-sheet remainder. `npx tsx scripts/prepare-glaciers.ts
--all` prepares every region declared in `GLACIER_REGIONS` (one file per RGI
region of the catalog):

| Region | File | Outlines | Bytes |
| --- | --- | ---: | ---: |
| RGI01A Alaska | `alaska-glaciers.geojson` | 2,557 | 899,173 |
| RGI02A Western Canada & US | `western-canada-and-us-glaciers.geojson` | 405 | 105,234 |
| RGI03A Arctic Canada North | `arctic-canada-north-glaciers.geojson` | 3,133 | 926,784 |
| RGI04A Arctic Canada South | `arctic-canada-south-glaciers.geojson` | 2,058 | 543,164 |
| RGI05A Greenland | `greenland-glaciers.geojson` | 3,154 | 933,800 |
| RGI06A Iceland | `iceland-glaciers.geojson` | 90 | 25,481 |
| RGI07A Svalbard & Jan Mayen | `svalbard-and-jan-mayen-glaciers.geojson` | 479 | 142,812 |
| RGI08A Scandinavia | `scandinavia-glaciers.geojson` | 34 | 8,521 |
| RGI09A Russian Arctic | `russian-arctic-glaciers.geojson` | 1,099 | 317,250 |
| RGI10A North Asia | `north-asia-glaciers.geojson` | 32 | 8,144 |
| RGI11A Central Europe | `central-europe-glaciers.geojson` | 459 | 116,019 |
| RGI12A Caucasus & Middle East | `caucasus-and-middle-east-glaciers.geojson` | 255 | 64,699 |
| RGI14A Central Asia | `central-asia-glaciers.geojson` | 1,162 | 314,643 |
| RGI17A South Asia West | `south-asia-west-glaciers.geojson` | 2,644 | 777,969 |
| RGI18A South Asia East | `south-asia-east-glaciers.geojson` | 122 | 32,369 |
| RGI19A Low Latitudes | `low-latitudes-glaciers.geojson` | 2,137 | 633,972 |
| **Total** | | **19,820** | **5,850,034 (5.85 MB)** |

Every file is well under the 3 MB per-region budget, and only the files of the
selected regions are downloaded (the app shows at most two field regions).

Glacier name labels are a symbol layer with bundled SDF glyphs
(`public/glyphs/Glacier/0-255.pbf`, ASCII plus Latin-1, generated once with
`fontnik` from Liberation Sans), so no glyph server is needed.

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
selection, field building and resampling, the shader sources' structure, the
globe uniform mapping, the edge-fade factor (1 in the middle of the field, 0 at
the boundary), layer visibility toggling and persistence (including corrupted
storage entries), the glacier GeoJSON loader against a small fixture, the
meridian-only graticule, and the committed glacier file (it parses, its rings
are closed valid polygons inside the region, it has at most 20 labels and is
within the 3 MB budget).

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
- a programmatic drag keeps the field moving: `fieldMoving()` is true and the
  trail fade is 0 mid-drag, the particle canvas screenshot differs from the
  pre-drag one (no freeze), the lit trail texel count stays bounded during the
  drag instead of accumulating, trails accumulate again after `moveend`, and
  particles are still alive (no respawn);
- `gl.getError()` is still clean after the frames.

Measured trail texels during a 20-step drag: 8,470 lit before (accumulated
trails), 490 / 356 / 280 / 125 / 449 during the drag (fade 0: one frame of
segments), then 1,981 right after `moveend`, 2,270 after 0.5 s and 5,072 after
2.5 s as accumulation resumes.

Its limits: it is not a screenshot diff, so it cannot judge visual quality;
SwiftShader is a software rasterizer, so its timings say nothing about real
GPU performance. It also cannot see "teleport artifacts": the segment-rejection
branch in the draw shader is checked structurally (unit tests) and the program
is checked to link, but whether a given frame would have drawn a long fake line
is not asserted. The glacier symbol labels are verified to be in the style and
toggleable, but their glyph rendering is only exercised by MapLibre on
SwiftShader, not visually diffed.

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
- **A ring of concentric arcs is still visible around the South Pole** on the
  Antarctic view. It has not been removed; see "Polar ring investigation"
  below for what was ruled out. Treat it as a known visual limitation.
- Antarctica is catalogued as `RGI19A`, whose catalogue entry is named
  "Low Latitudes" and centred in South America; the per-region extent from the
  COG headers is what actually selects it, but the label is misleading.
- The Antarctic region's lon/lat extent is clamped to -85.05 deg latitude
  (`MERCATOR_MAX_LAT` in `src/data/itslive/regions.ts`), even though the mosaic
  reaches the pole. The clamp belongs to bbox normalization; it makes the
  viewport test under-state the region's polar coverage.
- `MAX_REGIONS = 2` lets two regions load, but the simulation binds a single
  set of field uniforms and draws only `loaded[0]` (`primary`), so the second
  region is fetched and built for nothing.

## Polar ring investigation

The Antarctic view draws a ring of concentric arcs around the pole. It is
**not** a projection bug in the usual sense, and it is **not removed** by any
of the changes below. What was measured, in order:

1. **Not the antimeridian or the ring closure.** Antarctica's outline in the
   bundled 110m TopoJSON is a single ring with one 180 -> -180 jump; after the
   antimeridian split the drawn ring has 653 points, no segment spanning more
   than 180 deg, and stays 477-2956 km from the pole (median 1892 km) with no
   chord through the interior.
2. **Not a latitude clamp in the LUT.** A clamp to +-85.051 folded everything
   poleward onto one ring; it is now +-89.999 (`79f47ed`).
3. **The offshore drift band is real data.** Far from the coast the mosaic is
   valid out to ~7000 km and tangential-dominant (circling the pole) at low
   speed, while near the continent it is 93% radial. It is sea-ice/iceberg
   drift drawn faithfully. It was clipped with a committed land + ice-shelf
   mask (`9ff56ff`, `src/map/land-mask.ts`, `public/land-mask.geojson`); that
   removes the drift, not the ring.
4. **The metric itself was wrong at first.** Counting "lit" pixels with a
   threshold of 60 counted the whole viewport, since the map background
   `#0a1420` sums to 62. With a threshold above the background **and the DOM UI
   hidden**, only trails remain, and they concentrate in a band peaking at
   550-750 px from the pole (peak/mean ~4.2).
5. **The ring follows the field window's rim.** Live particles span 603-2447 km
   from the pole, i.e. the inscribed disk of the square field window, and the
   interior within ~250 px has no trails because the Antarctic interior is
   genuine NoData.

Attempts that did **not** move the peak:

| Change | peak/mean (trail-only) |
| --- | --- |
| deployed `84bff4a` | 4.27 |
| edge fade 3% -> 25% (`b05cf2b`) | ~1.9 with the old viewport metric; no change with the corrected one |
| quadratic fade instead of smoothstep | ~1.9 (old metric) |
| density-weighted spawn (`9673f33`) | 4.27 (no measurable change; reverted) |
| fade by local data support (`9adabe8`) | 4.20 |

The honest conclusion: every render-side parameter tried (fade width, fade
curve, spawn weighting, support-based fade) leaves the radial concentration
essentially unchanged, so the visible ring tracks the shape of the valid-data
region and the circular outline of the coast in a polar projection, rather
than a single tunable artifact. Removing it would need a different framing
(e.g. not showing the whole continent at once), not another shader constant.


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
  consistency, LINES vertex pairing, edge-fade width and smoothstep) and the GPU
  smoke test links the real programs on SwiftShader. Behaviour SwiftShader
  cannot check (how a segment looks on a real GPU, whether the teleport
  threshold is visually right) is not verified.
- The committed glacier file was checked in the browser on SwiftShader: its
  outline and label layers exist, toggle from the Layers checkbox, persist
  across a reload, and draw (outline-colored pixels at both the default zoom
  and zoom 7).
