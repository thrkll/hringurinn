# AGENTS.md: guidance for coding agents

Iceland Terrain Explorer: a browser-based driving and exploration game on real ÍslandsDEM
elevation data at true scale. Read [README.md](README.md) and
[docs/architecture.md](docs/architecture.md) before making changes.

## Principles

- **Performance is a requirement.** Aim for 60 FPS on integrated laptop GPUs. Measure before and
  after changes (F3 overlay, `npm run perf`) instead of assuming.
- **Geographical accuracy.** 1 scene unit = 1 metre. y = elevation above sea level, unchanged
  from the DEM. +x = east, +z = south. Never substitute procedural or fictional terrain.
- **Simplicity and maintainability.** Avoid unnecessary abstraction, design patterns and
  frameworks. Plain TypeScript modules with clear responsibilities.
- **Reuse mature open-source libraries** for problems that are already solved (physics, CRS
  transforms, rendering). Write our own code for the project's distinctive parts: Icelandic data,
  terrain streaming, geo-referencing. Record significant dependency choices in
  `docs/architecture.md`.
- **The terrain is a generic geo-referenced elevation surface.** Elevations may be negative
  (bathymetry is planned). Do not hard-code Iceland, the region or the CRS in game code: they come
  from the manifest.

## Hard constraints

- A static web app with no backend, database, frontend framework or game engine. Stack: Three.js +
  TypeScript + Vite; Rapier for physics; proj4 for coordinates; Python (rasterio/GDAL, NumPy,
  pyproj) for offline data processing.
- Never commit original DEM files (`*.tif`, `data/`). Processed tiles in `public/terrain/` are fine.
- Keep the attributions of ÍslandsDEM, Vistgerðakort Íslands and Vegagerðin's road data (all
  CC BY 4.0) visible in the game and in derived data. Any new data source gets its attribution in the manifest and the HUD.
- Centralise tunable parameters in `src/config.ts` (game) or the region JSON files (pipeline).
- Keep the look stylised and light: no expensive real-time shadows, post-processing passes,
  per-tile imagery or heavy vegetation systems. Small shared detail textures (≤ 1 MB in total)
  are fine. See `docs/roadmap.md` and `docs/research/land-cover-roads-and-look.md`.

## Invariants that are easy to break

- **Mesh, sampler and physics describe one surface.** `src/terrain/heightGrid.ts` defines the cell
  triangulation (diagonal from (i+1, j) to (i, j+1)), which matches Rapier's heightfield. If you
  change the mesh layout, sampling or collider construction, keep them in step. `npm test` checks
  this. Road surfaces with their own heights (`surfaces.ts`) are part of it: the terrain is
  lowered under them on decode, and their polygons are drawn, collided with (trimesh) and sampled
  (`HeightSampler.heightAt`) at the same lattice heights.
- **Tiles share edge samples and carry a one-sample apron**, for every layer (heights and
  materials). The pipeline verifies this on every run. Keep the pipeline (`pipeline/demtiles/writer.py`) and the loader (`src/terrain/manifest.ts`,
  `heightGrid.ts`) in step, and bump the format version for incompatible changes.
- **The shared index buffer:** detach it (`geometry.setIndex(null)`) before disposing a tile
  geometry, otherwise its GPU buffer is freed for every tile.
- **Scene coordinates are relative to `GeoReference.origin`.** Convert through `GeoReference`
  only, so that a floating origin remains possible.
- **No allocation in per-frame code paths** (the render loop, physics step, camera, HUD). Reuse
  vectors and arrays.
- **Physics steps only while colliders exist around the vehicle** (`PhysicsWorld.groundReady`).
  Do not remove that guard.
- **Terrain and water shaders are patched Lambert materials** (`Atmosphere.patchShader`,
  `TerrainMaterial.ts`, `RoadMaterial.ts`). They replace Three.js chunk includes through `patchChunks`, which throws
  if a chunk is missing: after a Three.js upgrade, check the console for that error. The terrain
  sun shadow (`SunShadow`) also patches the directional light call in `lights_fragment_begin`, in
  `Atmosphere.ts` and `VehicleView.ts`; both throw if that call changes.
- **Road ribbons take their heights from the tile they are drawn on** (`roads.ts`, built in the
  worker with the tile mesh), so they match every level of detail. Junction patches (`junctions.ts`)
  are clipped to the tile's grid triangles, and a ribbon ends exactly on its junction's mouth. Road corridors are flattened
  in the pipeline before the pyramid is built, so physics, mesh and ribbons share them.
- `heightGrid.ts`, `roads.ts`, `junctions.ts`, `markings.ts` and `VehiclePhysics.ts` must not import Three.js or DOM APIs. The worker and the
  Node tests use them.
- TypeScript is erasable-only (Node runs the tests with type stripping): no `enum`, no
  `namespace`, no constructor parameter properties. Use `.ts` extensions in relative imports.

## Workflow

```bash
npm install && npm run dev                  # develop at http://localhost:5173/
npm run typecheck && npm test               # always before finishing
npm run smoke                               # with the dev server running: real-browser check + screenshots
npm run perf                                # with the dev server running: performance figures
npm run build                               # static site in dist/
.venv/Scripts/python pipeline/build_terrain.py pipeline/regions/<region>.json   # regenerate terrain
.venv/Scripts/python pipeline/check_ground.py pipeline/regions/sw.json        # ground vs Reykjavík lidar
```

- Test changes in a real browser (`npm run smoke` or `npm run dev`), not just with a successful
  build. Look at the screenshots in `test-results/`.
- The browser scripts use `playwright-core` with an installed Edge or Chrome (no browser
  download). The app exposes `window.app` for scripted inspection.
- Keep the documentation concise and up to date when the architecture, data format or controls
  change.
