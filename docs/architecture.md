# Architecture

This document covers the core design and the decisions that future work should respect or
consciously revisit.

## Overview

```
OFFLINE (Python, pipeline/)                 BROWSER (TypeScript, static files)

ÍslandsDEM GeoTIFF (remote or local)        App: game loop, fixed-step physics
  → crop + reproject to region grid          ├─ TerrainManager: quadtree LOD, height cache, meshes
  → fill missing data                        │    └─ TileLoader: priority queue → 2–4 web workers
  → flatten road corridors                   │         (fetch, decode, build mesh and road arrays)
  → LOD pyramid (10, 20, … 160 m)            │
Habitat raster (WCS) → material per sample   │
Road lines (WFS) → classes, road files       │
  → gzip tiles + manifest.json     ───────►  ├─ HeightSampler: same triangles as mesh and physics
     public/terrain/<region>/                ├─ PhysicsWorld: Rapier, streamed heightfield colliders
                                             ├─ VehiclePhysics (Rapier vehicle) + VehicleView
                                             ├─ CameraRig (chase, hood, drone) / FreeCamera
                                             ├─ Environment: renderer, lights, haze, sky, water
                                             └─ Hud, PerfMonitor
```

| Responsibility | Module |
| --- | --- |
| Application and game loop | `src/app/App.ts`, `src/main.ts` |
| Input | `src/app/Input.ts` |
| Terrain asset loading | `src/terrain/manifest.ts`, `TileLoader.ts`, `tileWorker.ts` |
| Terrain tile management (LOD, caching) | `src/terrain/TerrainManager.ts` |
| Terrain geometry generation | `src/terrain/heightGrid.ts` (`buildTileMesh`, `buildTileIndices`) |
| Road lines and ribbon geometry | `src/terrain/roads.ts` (`parseRoadFile`, `buildRoadMesh`) |
| Terrain height sampling | `src/terrain/HeightSampler.ts`, `heightGrid.ts` (`sampleGrid`) |
| Geographical coordinate conversion | `src/geo/GeoReference.ts` |
| Physics and terrain colliders | `src/physics/PhysicsWorld.ts` |
| Vehicle models | `VehicleView` fits batched meshes to the axle dimensions in `config.ts`. The Polo, Suzuki, Duster, Tesla and Pajero use Meshopt-compressed GLBs (the last three from `scripts/prepare-car.mjs` recipes; textured parts such as the Duster body get Lambert copies of their materials). The Volvo uses a lazy game module with Meshopt vertex streams and embedded trim textures. App caches each loaded view and updates Rapier contact points, radii and collision bounds when switching. |
| Vehicle controller | `src/vehicle/VehiclePhysics.ts` (physics), `VehicleView.ts` (visual) |
| Road lookup and surface grip | `src/terrain/RoadNetwork.ts`, `src/vehicle/Surfaces.ts` |
| Camera controllers | `src/camera/CameraRig.ts` (modes, V), `ChaseCamera.ts` (chase and drone profiles: orbit, zoom, terrain clearance), `HoodCamera.ts`, `OrbitInput.ts` (canvas drag and wheel), `PhotoMode.ts` (P: `body.photo-mode`, PNG via `toBlob` right after the render, no `preserveDrawingBuffer`), `FreeCamera.ts` |
| Rendering and environment | `src/render/Environment.ts`, `Atmosphere.ts` (haze, sky), `TerrainMaterial.ts` (terrain shader, detail, relief), `RoadMaterial.ts` (road surfaces, markings), `GroundScatter.ts` and `treeShapes.ts` (scattered rocks and trees, colliders; placement in `src/terrain/scatter.ts`), `Buildings.ts` (building cells and colliders; footprints and geometry in `src/terrain/buildings.ts`) |
| User interface | `src/ui/Hud.ts` (HUD), `Menu.ts` (start and pause menu), `settings.ts` (saved settings, quality presets, Auto quality), `controls.ts` and `credits.ts` (data for the Controls and Credits screens), `style.css`, `index.html` |
| Sound and radio | `src/audio/AudioEngine.ts`, `VehicleSound.ts`, `Gearbox.ts`, `engineLoops.ts`, `Radio.ts`, `AmbientStation.ts` |
| Performance monitoring | `src/perf/PerfMonitor.ts` |
| Configuration | `src/config.ts` |

`heightGrid.ts`, `roads.ts` and `VehiclePhysics.ts` deliberately have no Three.js or DOM
dependency, so the tile worker and the Node tests can use them.

## Coordinate systems

There are three spaces, and conversions happen only in `GeoReference` and `TileIndex`.

1. **Projected CRS** of the terrain dataset. For ÍslandsDEM this is ISN2016 / Lambert 2016
   (EPSG:8088), in metres. The manifest records it as an EPSG code and a PROJ string. The game
   works for any metric projected CRS, because it never hard-codes Iceland.
2. **Scene space** (Three.js and Rapier): 1 unit = 1 metre, +x = east, +y = up, +z = south.
   `y` is the elevation above mean sea level exactly as in the DEM. There is no vertical offset,
   and elevations may be negative.
   Scene x/z are offsets from a **scene origin**: a projected point that is currently the region
   centre, rounded to the metre. This keeps coordinates small, which preserves float32
   precision on the GPU and in Rapier.
3. **WGS84 longitude/latitude** for display, computed with proj4 from the manifest's PROJ
   string. ISN2016 is aligned with ITRF2014, so the difference from WGS84 is well below a metre.

Tile meshes are positioned at their north-west corner in scene space, and their vertices are
relative to that corner. **Floating origin:** to move the origin later, change
`GeoReference.originX/Y` and shift every scene object, tile mesh and collider by the same
amount. Nothing else stores absolute scene positions. The physics world would be shifted the
same way (or rebuilt around the vehicle).

## Terrain data model

The pipeline writes a **tile pyramid**. Every tile at every level has the same number of
samples (default 128 × 128 cells, i.e. 129² samples plus a one-sample apron). Level *L* has a
sample spacing of `resolution × 2^L`. Neighbouring tiles share their edge samples, and the apron
lets normals be computed seamlessly across tile edges. Elevations are stored as `uint16` with
`height = offset + value × scale`. A tile may also carry a **material layer**: one land-cover id
per sample, in the same layout, which is the majority cover in the sample's footprint. Both are
packed into one gzip file per tile, so land cover costs no extra requests (see
[terrain-pipeline.md](terrain-pipeline.md)).

This uniform layout means:

- one shared index buffer serves every tile mesh at every level;
- distant terrain needs only coarse data (a 160 m tile covers 20 km²), which is what makes a
  country-scale dataset feasible;
- the per-tile cost (memory, triangles, decoding) is the same at every level.

## Level of detail and streaming

`TerrainManager.selectTiles()` runs after the camera moves 20 m, every 0.1 s, or when new meshes
become ready. It walks the quadtree from the root tiles:

- A tile is **split** into its four children while the camera is closer than
  `splitFactor × tileSize` to its 3D bounding box (built from per-tile min/max heights in the
  manifest). With the default factor of 1.2, the terrain within about 2.5–4 km is drawn at 10 m
  resolution.
- Tiles beyond `renderDistance` are neither loaded nor drawn. Fog ends at the same distance.
- **No holes during transitions:** a tile is only replaced by its children once all of them have
  meshes, and when merging, the children stay visible until the parent mesh exists.
- **Cracks** between tiles of different levels are hidden by vertical skirts. The skirt depth is
  `skirtBase + skirtPerMetre × spacing`.

Loading is asynchronous and prioritised. `TileLoader` keeps a keyed queue in which coarse tiles
come first, then nearer tiles, and collider tiles always come first. Jobs run on 2–4 web
workers (by CPU core count), which fetch the tile, decompress and decode it, and build
positions, normals and colours (about 6 ms per tile). The results
come back as transferable typed arrays. The queue is re-prioritised on every LOD update, and
jobs that are no longer wanted are dropped. The main thread uploads at most a few meshes per
frame. A failed tile is retried with exponential backoff.

Overlay data is per root tile too: road files (`RoadNetwork`, and in each tile worker the nine
most recently used), building footprints, town ground and street lamps load within their load
radius and are dropped once the camera and car are more than that radius + `config.overlays.keep`
(3 km) away (`rootDistance` in `manifest.ts`). `RoadNetwork` then rebuilds its segment hash from
the files it keeps. So memory depends on the area around the car, not on the size of the world
(see [ICELAND_SCALING_PLAN.md](ICELAND_SCALING_PLAN.md)).

Memory management:

- **Meshes** exist only while displayed (or while about to be displayed). Undisplayed meshes are
  disposed immediately: the shared index is detached first, then `geometry.dispose()`.
- The CPU copies of vertex arrays are released after they are uploaded to the GPU
  (`onUpload`). Bounding volumes are set explicitly from the manifest's height range.
- **Decoded heights** (about 68 kB per tile, plus 17 kB of material ids) are kept in an LRU
  cache of `heightCacheTiles` entries for height queries and colliders. Displayed and collider
  tiles are never evicted.

Frustum culling is done per tile mesh by Three.js, using those bounding spheres. Each tile is
one draw call (about 45 draw calls in a typical view).

## Surface consistency (mesh = sampler = physics)

`heightGrid.ts` defines one triangulation: each grid cell is split along the diagonal from
(i+1, j) to (i, j+1). That matches Rapier's heightfield, which was verified by raycasting. The
same rule is used by:

- `buildTileIndices()`, for the rendered mesh;
- `sampleGrid()`, for HUD elevation and camera clipping;
- `toRapierHeights()`, for the collider, which uses the same base-level heights. Rapier
  heightfields are column-major, with rows along z.

Road surfaces with their own heights (below) add a second surface: the terrain is lowered
under them (`carveTerrain`, on decode, so mesh, heightfield and sampler share it), and the drawn
polygons are also a trimesh collider and `HeightSampler.heightAt` returns their height
(`RoadNetwork.surfaceHeight`; `terrainAt` gives the terrain alone).

`tests/terrain.test.ts` checks this on real tiles, with differences below 1 cm. The vehicle is
always on base-level (10 m) tiles, because the LOD rule always splits down to level 0 around the
camera, so what is drawn under the vehicle is exactly what it drives on.

## Physics and vehicle

- **Rapier** (`@dimforge/rapier3d-compat`, a WebAssembly build) provides the rigid body, the
  collision detection and the ray-cast vehicle controller: suspension, wheel friction,
  engine and brake forces. `VehiclePhysics` maps input to those forces from each car's file in
  `src/cars/` (one `CarSpec` per car, real figures with sources): drive force
  min(torque × first gear / r, power / v) on the driven wheels (front, rear or all), capped by
  traction (grip × the wheel's share of the weight), air drag ½ρC<sub>d</sub>A·v² and rolling
  resistance, brakes in g, weight with driver, a scaled centre-of-gravity height, suspension
  stiffness and travel, tyre grip on asphalt versus loose ground, a low range for the 4x4s and
  a chassis collider whose underside is at the real ground clearance (low cars catch on rocks).
  `src/cars/derived.ts` holds the shared derived values and `ratings.ts` the selector ratings.
  Shared values are in `config.vehicle`. `tests/cars.test.ts` drives every car on asphalt,
  gravel, sand, rough lava and moss-heath rock fields and checks 0–100, top speed and braking
  against the real figures.
- **Car health** (`src/vehicle/Damage.ts`, `src/render/CarEffects.ts`, thresholds in
  `config.damage`): the chassis collider reports Rapier contact-force events (above 3 kN). Each
  step's force × dt / mass is a velocity change; consecutive steps above 0.4 m/s form one impact,
  capped at the speed before it. Impacts above 14 km/h cost scale × (Δv − min)² × (1500 kg / mass)
  health, so heavy cars are sturdier, and low cars, which touch rocks more, get hurt more often.
  The wheels are rays, so bumps never reach the chassis. Stages: light smoke ≤ 65, heavy smoke
  ≤ 40, fire ≤ 15, explosion 7 s later (impulse, charred paint, a boom), respawn on the nearest
  road 4 s after that. Effects are two pooled point clouds with soft sprites drawn in the shader.
- **Water** (`src/vehicle/Water.ts`, `config.water`): depth under the car = the tiles' water
  surface (`HeightSampler.waterAt`) minus the ground, or sea level minus the ground. The beds are
  carved in the pipeline (see [terrain-pipeline.md](terrain-pipeline.md), step 4b), so the car
  drives down into rivers and lakes: narrow streams are shallow, lake middles deep. Each car
  has a wading depth (`wadingMm`: Polo 25 cm … Pajero 70 cm). Water adds resistance that grows
  with depth and with speed squared (the bow wave) and lowers grip; deeper than the wading depth
  for 1.2 s drowns the engine, and 3 s later the car is put on the nearest road. A car with a snorkel (`snorkelMm`,
  the Pajero; drawn up the right A-pillar by `Snorkel.ts`, fitted to the measured body) never
  drowns in lakes and rivers, and in the sea only deeper than its intake (`WaterModel.lastSea`);
  the water slows it no more than at its wading depth.
- **Map edge** (`App.updateEdge`, `config.edge`): within 300 m of the region's edge the outward
  part of the velocity is damped, growing towards a stop line 40 m inside; a notice says why.
- **Wheel spray and dust** (`CarEffects.wheel`): from each wheel's contact point, water spray
  (falls back) or dust (drifts; dark grit on lava), by the surface in `config.effects`.
- **Fixed timestep** of 60 Hz with an accumulator (`App.updateVehicle`). The vehicle is drawn by
  interpolating between the last two physics states, so movement is frame-rate independent and
  smooth.
- **Streamed colliders:** a heightfield collider exists for each base-level tile within
  `colliderRadius` (900 m) of the vehicle. Colliders are removed beyond the radius plus
  `colliderHysteresis` (500 m). Collider tiles are loaded with top priority. If any tile within
  60 m of the vehicle has no collider yet, the simulation **pauses**, so the vehicle cannot
  fall through missing ground. Invisible walls along the region boundary keep the vehicle on the
  data. As a final safety net, the vehicle is placed back on the surface if it is ever found
  below it. Where the road surfaces have their own heights, each base tile's collider is joined
  by a trimesh of its drawn surface polygons and the slopes at their edges (from the worker's mesh job, kept with the tile's
  cached heights; a tile the physics needs gets a mesh job for them even when it is not drawn),
  so the car drives on what is drawn. The simulation also pauses until those are in place.
- **Guard rails are solid** (`src/physics/RailColliders.ts`): the main thread fetches the rail
  files of roots near the car, places them like the worker (`placeRails` with
  `RoadNetwork.query`), and keeps
  thin cuboid colliders (4 m pieces, 0.4 m deep behind the face) within 60 m of the car,
  rebuilt every 10 m of movement. The chassis has continuous collision detection, so it cannot
  tunnel through them at speed. Pieces on a bridge deck are left out: the parapet is the rail.
- **Bridge decks are solid** (`src/physics/BridgeColliders.ts`): the pipeline lowers the ground
  under each deck (so rivers and lower roads pass beneath), so the heightfield alone would drop
  the car into the river. For every loaded bridge within `config.bridges.collideRadius` (300 m)
  there is a triangle-mesh strip across the deck at its heights (`FIX_INTERNAL_EDGES`, so wheels
  do not catch on seams) and 4 m parapet cuboids over the kerbs, rebuilt every 40 m of movement
  or when bridges load. On a deck the water depth is zero, and the HUD, placement and road
  queries use the deck: `RoadNetwork.query(x, z, r, y)` skips a road whose deck is more than 4 m
  from `y`, so a car under an overpass is on the lower road, and a placement on a road waits
  until its road file (with its decks) is loaded.
- **Surface grip** (`src/vehicle/Surfaces.ts`, `src/terrain/RoadNetwork.ts`):
  - `RoadNetwork` loads the road files of root tiles near the car and keeps a spatial hash of
    their segments (48 m cells). Its allocation-free queries return the nearest road: class,
    name and lateral distance.
  - Every 0.05 s, `SurfaceModel` classifies each grounded wheel's contact point. A wheel within
    a road's driven half width gets the road's surface (paved, gravel or track); any other wheel
    gets the land-cover material of the nearest level-0 sample.
  - The `config.surfaces` table gives each surface a grip and a rolling-resistance value. Grip
    scales the wheel's friction slip and brakes, and resistance takes force from the engine or
    adds braking (`VehiclePhysics.setWheelSurface`).
  - Values are eased over 0.2 s, so surface changes do not jolt the car.
  - The HUD shows the road name and surface under the car.
- Rapier is loaded with a dynamic `import()`. Its chunk embeds the WebAssembly binary, so it
  stays out of the initial bundle and downloads while the terrain streams in.

## Sound and radio

All sound is procedural Web Audio (`src/audio/`), so there are no audio files or licences.
`AudioEngine` creates the `AudioContext` on the first key press or click (autoplay policy),
mixes buses for engine, tyres, wind and radio into a master gain and a limiter, and
suspends the context while the tab is hidden or the sound is muted (N). Its per-frame `update`
only acts every `config.audio.updateInterval` (0.05 s) and only sets `AudioParam` targets: no
nodes or objects are created after start-up (≈ 0.02 ms per update).

- **Engine** (`VehicleSound`, `Gearbox`): a virtual automatic gearbox turns speed and throttle
  into rpm. A CC0 Mini Cooper idle recording by seth-m supplies the firing pulses for
  six seamless loops (`engineLoops.ts`). Adjacent loops crossfade as rpm changes.
  A quiet oscillator covers loading or a failed download.
- **Horn** (H): two sawtooth oscillators a minor third apart (`config.audio.horn`) through a
  band-pass, created on the first press and then only faded in and out.
- **Tyres:** three looping noise textures generated at start-up (`buffers.ts`), each faded by the
  share of grounded wheels on that kind of surface (`config.audio.surfaceSound` maps the
  `SurfaceModel` keys): asphalt hiss, gravel crunch (dense noise grains) and an off-road rumble
  with thumps. Crunch and rumble play faster with speed. **Wind** is low-passed noise rising with
  speed and silent at rest.
- **Radio** (`Radio`): station 1 is "Hringurinn FM", a generative ambient station
  (`AmbientStation`, a lazy-loaded chunk: pads, bass and pentatonic bells in D major with a
  generated reverb, scheduled by a look-ahead timer outside the render loop). Further stations come
  from `config.audio.radio.stations`: live Icelandic stations played straight from the
  broadcasters' own public HTTPS streams (RÚV Rás 1, Rás 2 and Rondó as HLS; Bylgjan, Létt Bylgjan,
  FM957 and X977 as Icecast AAC). Nothing is proxied or stored. One `<audio>` element is routed into
  Web Audio, so a stream needs CORS headers (all of these send them). HLS plays natively where the
  browser can, otherwise through **hls.js** (Apache-2.0, imported lazily on the first HLS tune, so it
  costs nothing until then). A station that errors, or has not started within
  `config.audio.radio.startTimeout` seconds, gives one "not available right now" notice; the radio
  stays usable. Audio starts only after a key press or click (browser autoplay rules).

## User interface

Plain DOM and CSS over the canvas, no framework. The start menu's markup is in `index.html`, so it
shows before the script has loaded; `Menu.ts` renders the screens. `main.ts` loads the settings
(`settings.ts`) and writes them into `config` before the app is built; `App.applySettings()`
applies later changes live (view distance, LOD factor, pixel ratio, detail strength through a
uniform, road level for new tiles, units, HUD visibility, mouse look, volumes). Ground detail is
compiled into the terrain shader only when it is on or Auto may need it. App state: `state`
(`loading`/`driving`), `paused` (ground under the car not loaded), and `menu.mode`
(`title`/`pause`/null): the pause menu freezes the simulation; on the start menu the car settles
with the handbrake on. Before `loading` turns into `driving`, `App.warmShaders` compiles every
shader in parallel (`compileAsync`, with a hidden stand-in for the road ribbons), draws them once
into one pixel and takes the first physics step. Without this, the first second of driving
stalls for 100–200 ms at a time. Auto quality averages the GPU timer over 10 s of driving and steps the
preset down above 12 ms or up below 5 ms, never back up to a level it left. Gamepads are polled
once per frame in `Input.ts` (standard mapping), only after one has connected. Overlays respect
`body.menu-open`, `body.hud-off` and `body.photo-mode`.

**Languages** (`src/ui/i18n.ts`): Icelandic (default) and English. Each text is written where it
is used, as a pair, `tr('English', 'Íslenska')`, which returns the one for the current language;
there are no string keys or catalogue files. Static markup in `index.html` carries
`data-tr="English|Íslenska"` (and `data-tr-title`) and is written in the default language, so the
page reads right before the script runs. `setLanguage` sets `<html lang>`, rewrites the static
markup and calls the `onLanguage` listeners (the menu re-renders, the HUD rebuilds its credit
line). Texts read at the moment they are shown (notices, the place card) need no listener. Names
from the data (places, roads, licensor credits in the manifest) are shown as they are.

**Terrain sun shadows** (`src/render/SunShadow.ts`, `config.sky.shadow`). No shadow maps: a 512 ×
512 height grid at 40 m around the camera is sampled from the loaded terrain, 4 rows per frame
(again after the camera moves 3 km, and every 30 s while finer tiles arrive), and a line sweep away
from the sun (horizon mapping; Reusser, "Line-sweep terrain lighting") finds where the terrain
towards the sun rises above the sun's line. That is 2.6 ms once, again only after the sun has moved
0.3°. The result is one R8 texture: `Atmosphere.patchShader` scales the directional light by it in
the terrain, road, water, rock, tree and building shaders (the sky light still reaches the shade,
which therefore turns cool blue), and the car's materials read the value at its position
(`CAR_SUN`). Fine relief is shaded by the normal lighting as before; this adds the long shadows of
hills and mountains at low sun. `?shadows=0` switches it off.

**Loading cover and look-ahead.** `#fade` covers the view in the sky's colour until no terrain
tile is loading or queued (at most 4 s after driving starts), then fades out; a jump covers it
again. Terrain, scatter and buildings are chosen around the camera moved ahead along the car's
smoothed velocity (`config.terrain.lookaheadSeconds`, at most `lookaheadMax` m), so they load
before a fast car arrives; rocks and trees grow in over the outer fifth of their drawing radius.

**Large map and cheats.** M cycles the map: small, large (7 km radius; land cover where it is
loaded, plain land or sea by the coarse height elsewhere), off. With `settings.cheats`, Alt adds
`config.cheats.jumpSpeed` upwards (no crash damage for `jumpGrace` s) and a click on the large map
moves the car there (onto a road within 300 m when one is loaded), behind the loading cover.

**Steering in the air.** After `config.vehicle.air.delay` s with no wheel on the ground,
`VehiclePhysics.airControl` turns A/D into a torque about the vertical (yaw only, scaled by the
chassis inertia, so it is the same for every car) plus a yaw-only damping, so the car turns about
35° over a long jump and stops spinning when the keys are released; pitch and roll are untouched.

**Rolling an overturned car back.** On its side or roof and nearly still (`config.vehicle.flip`),
`VehiclePhysics.flipControl` turns A/D into a torque about the car's own length and W/S into one
about its width, each with a damping of the rate in that direction, so the player can rock it back
onto its wheels; air steering is off meanwhile. After a second on its roof a notice says how.
`CarHealth` ends an impact once it has taken away all the car's speed, so a car wedged against a
wall still takes its damage.

**Christmas mode.** `settings.christmas` puts an oversized fir on every car's roof
(`src/vehicle/ChristmasTree.ts`): cones with ragged rims, a trunk stub and rope bands, merged into
one vertex-coloured geometry shared by all cars (one draw call), sized from `config.christmas` and
placed by `VehicleView.measureRoof` (a height profile along the middle line, so spoilers and roof
boxes are ignored). Turning it on sets the season to winter. The tree has no collider.

**Car colours.** `config.carPaints` lists the palette; `settings.paints` keeps a palette id per
car. `VehicleView.setPaint` changes the `paint` group's material colour; for a car whose paint is
in its texture (`CarSpec.paintInTexture`, the Duster), a small patch of `map_fragment` moves texels
close in hue to the original paint (and saturated enough) to the new colour, keeping their
lightness, so lights, trim and badges stay as they are.

**Time of day, weather and season** (`src/render/SkyController.ts`, `config.sky`). The sun follows
its real path for the manifest's centre latitude and longitude on the season's day (summer:
midsummer; winter: mid-February, about 12° at noon and 9½ hours of daylight);
"Real time" is the solar time there (UTC + longitude / 15). Sun colour and intensity, sky light,
haze, sky zenith and sun disc blend between the day colours (`config.render`), golden hour (sun
below 18°), twilight (below 4°) and night (below −13°: dim blue, readable without headlights).
How strong the sun and the sky light are comes from clear-sky irradiance (`clearSky`: the
Kasten–Young air mass, Meinel's direct beam and Haurwitz's global irradiance): at 25° flat ground
gets the tuned total light, split sun : sky = 1.1; elsewhere the total follows the global
irradiance to the power 0.35 (the eye adapts) and the split follows the physical one, softened, so
a low sun gives warm light against cool sky-lit shade while shaded slopes stay readable
(`config.sky.light`). Winter keeps snow on the ground (`uSnow` at 0.92) and scales the grip by 0.82. Weather scales the sun and sky light, mixes the haze to grey
and multiplies its density (fog ×14); rain and snow are one 7,000-point cloud wrapping around the
camera, moved entirely in the vertex shader (one draw call, no CPU work per frame). Grip ×0.85 in
rain, ×0.6 in snow. Wet ground: a shared `uWet` uniform (0–1) rises in about 10 s of rain and
falls over about 90 s after it. Roads darken, apart from their markings, and get a sky sheen at
grazing angles. The ground darkens a little (`config.sky.wet`). Snow settles the same way through
`uSnow`, over a minute of snowfall, and melts over two. It whitens ground and roofs that face up;
steep slopes stay bare, and roads turn packed grey-white (`config.sky.snow`). Applied when the setting changes and once a minute in real-time mode; the
browser scripts pin `?time=16`. No northern lights: midsummer nights are bright.

**Night lights** (`config.lights`, `config.buildings.windows.lit`). `uLights` (0 by day, 1 at
night) follows the sun between −6° and 1° (`config.sky.lightsOn`), earlier in heavy weather.
- *Windows*: the window pattern in `Buildings.ts` lights a share of the panes after dusk, by the hour
  (`lit.share`), in a few warm tints with curtains and a ceiling gradient. Each building gets a
  seed packed into its `facade` attribute (`z = half length + 1000·seed`), so the lit panes are
  stable. Far away the pattern fades to the average glow.
- *Street lamps* (`src/render/StreetLights.ts`): `features/{x}_{y}.json` files (OSM street lamps in
  decimetre grid coordinates, from `pipeline/build_features.py`) are fetched for root tiles within
  `loadRadius`. Each lamp faces the nearest road (`Roads.nearest`). Within `poleRadius` they are
  one instanced pole mesh with an arm and a head that glows at night. Within `glowRadius` they are
  additive point sprites with a minimum pixel size, so distant streets read as strings of light.
  Rebuilt after the camera moves 20 m (about 1.6 ms for 27,000 lamps).
- *The light they cast* is a lamp light map, not lights. It is a 512² half-float render target
  covering 1024 m around the camera, redrawn after the camera moves 96 m. Each lamp adds a soft
  disc (inverse-square-ish falloff from the head, `pool`). Alpha max-blends its base height, so
  roofs far above a lamp and valleys below it get no light.
- *Headlights* are one analytic cone from the car's front (`uHead*` uniforms, `headlights`).
- Both go through `nightLight()` in `Atmosphere.ts`, which every patched Lambert material (terrain,
  roads, buildings, water, scatter) adds to its diffuse light. Overlapping pools saturate softly.
  The car's own materials are not hazed: `StreetLights.lightAt` sums the pools at the car on the
  CPU into `CAR_LAMP` (`VehicleView.ts`).
- Cost on the RX 580 at 720p: about 1–1.5 ms more GPU at night in the city (2–3.5 ms in all),
  nothing by day (the code returns early, and glows are hidden).

**Finding your way.** `PlaceGuide.ts` checks a few times a second which place from `places.json`
(`src/terrain/places.ts`, from `pipeline/build_places.py`) the car is at (within its kind's radius,
nearest relative to the radius), fades in its name with the kind and elevation, and records
discoverable kinds in localStorage (`hringurinn.discovered.v1`, per region), with a soft chime.
`Minimap.ts` draws a north-up 2.4 km map on a 2D canvas five times a second: a 64 × 64 land-cover
sample with hill shading from the loaded terrain (re-sampled after 150 m), the road segments from
`RoadNetwork.forEachSegment`, landmarks (filled once discovered) and the car. `App.savePosition`
stores the car's projected position and heading every 5 s when it is dry and intact
(`hringurinn.save.v1`); the next visit starts there (the GeoReference origin too).

## Rendering

- `MeshLambertMaterial` with vertex colours: one shared material for all terrain
  (`TerrainMaterial.ts`). The colours are computed in the worker. The base colour comes from the **land-cover material**
  (the summer palette `materialColours` in `src/config.ts`: a base and an alternate colour per
  material, mixed by large-scale noise), blended over a 3×3 tent so that boundaries soften over
  about one cell. Where there is no land cover, elevation bands are used instead. On top come
  slope (rock), snow, a shoreline tint, an underwater tint (`colours.underwater`: ground under
  the water layer fades towards a deep blue-green with depth, and a wet band darkens the shore;
  detail textures fade out with it), curvature (darker gullies, lighter ridges) and a subtle
  position-based brightness variation that matches across tiles and fades out at coarse
  levels. Positions are `Float32`; normals, colours and detail weights are normalised
  `Int16`/`Uint16`/`Uint8`, about 480 kB of GPU memory per tile.
- **Ground detail** near the camera: one procedural 256×256 RGBA texture (240 kB, generated by
  `pipeline/build_detail_textures.py`) holds four greyscale patterns: clumps, grain, crags and
  streaks. Each vertex carries a weight per pattern (from the material table `detail` in
  `src/config.ts`, blended like the colours, with the crag pattern on steep slopes). The
  fragment shader reads two layers, a 3 m one that fades out by 75 m and a rotated 17 m one with
  anti-tiling (random offsets chosen by a low-frequency value) that fades out by 1 km, and
  modulates the brightness of the vertex colour. Pixels beyond that distance skip the texture
  reads. The mapping is planar (x/z), so patterns stretch on cliffs. The clumps and crags
  patterns also tilt the lighting normal (relief): their gradients are precomputed at load time
  into a second 256×256 texture (central differences, mip-filtered, so the relief fades without
  sparkle), three extra reads near the camera (`detail.bump`).
- **Rocks and lava blocks** (`src/terrain/scatter.ts`, `src/render/GroundScatter.ts`): one candidate per
  ~3 m cell on a fixed 64 m chunk grid in grid coordinates; an integer hash of the cell decides,
  with the land cover (jittered lookup for ragged edges), slope, a low-frequency clustering
  pattern and the roads, whether a rock stands there and its shape, size, tilt and moss. So the
  same place always gets the same rocks, independent of load order, quality and origin. Shapes
  are generated in code (convex hulls of noise-deformed icosahedra; 80 and 20 faces) and drawn as
  six `InstancedMesh`es (three shapes × near/far), with moss on upward faces in the shader.
  Rocks protruding ≥ 0.2 m within 30 m of the car get Rapier convex-hull colliders built from
  the same points as the drawn near shape, so they match exactly (`scripts/rocks-check.mjs`).
  Rock collision never depends on the quality setting; only the drawing radius does. Trees get
  trunk cylinders only when trees are drawn (none on Low), so there are no invisible obstacles.
  Small trees (trunk radius ≤ `config.rocks.trees.break.radius`) snap: before each physics step,
  `GroundScatter.breakTrees` removes the collider of one the car is about to hit fast enough, takes
  the trunk's momentum share off the car's speed and tips the tree over in the direction of travel
  (only the falling instances' matrices are rewritten each frame). Felled trees stay down for the
  session; bigger trees are solid. A placed or reset car is moved to the nearest spot clear of
  solid rocks (`GroundScatter.clearSpot`).
- **Surveyed trees** (`pipeline/build_trees.py`, `src/render/TreeSurvey.ts`): crowns found on the
  aerial photos the roof colours come from (vegetation that is green and textured, off roofs and
  roads, split at distance-transform peaks; 1.5 M in Reykjavík) and OSM `natural=tree` nodes, in
  gzip binary files per 2.56 km block (3 bytes a tree, 3.6 MB for sw), loaded within
  `config.rocks.trees.survey.loadRadius`. Each file also marks the 64 m chunks a photo shows;
  there the scatter plants these trees (height from the crown radius) instead of its own
  settlement trees, and waits for the file. Woodland keeps its own trees. `?survey=0` turns them
  off; they cost no measurable GPU time.
- **Buildings** (`src/terrain/buildings.ts`, `src/render/Buildings.ts`): OpenStreetMap footprints
  preprocessed by `pipeline/build_buildings.py` into one file per root tile,
  `buildings/{x}_{y}.json` (format 3: decimetre rings in grid coordinates, kind, height, gable
  height, flags, tagged wall and roof colours; 200 kB for Hengill), listed in the manifest. The
  pipeline also reads `roof:shape`, `building:material`, `building:colour` and `roof:colour`;
  untagged roofs get a colour family sampled offline from an orthophoto (`roof_imagery`,
  `pipeline/imagery/roofs.json`, `pipeline/demtiles/imagery.py`: Reykjavík's 2025 photo first,
  more towns as their photos come; flags bit 5, credited in the HUD). It also
  marks shop fronts: a building that holds an OSM shop or café point (or is within 6 m of one)
  gets one on the wall nearest the point, which becomes the ring's first wall (three or more
  points: every wall). A footprint reaching over 1 m into a drawn road's driven width, or over
  its centreline (over a tunnel or an underpass, or mapped off), is left out, since it would be a
  wall across the road; service roads and tracks do not count (`road_reach_*` in
  `pipeline/buildings/osm.json`). A file is fetched when the camera or the car comes
  within `config.buildings.loadRadius` (at least the drawing radius + 1 km) of its root tile;
  rocks and trees wait for the file under them (`Buildings.readyAt`). In the game buildings are
  grouped in 512 m cells (a building belongs to the cell, and so the file, of its first point); a cell becomes one merged, vertex-coloured Lambert mesh when the ground
  under it has loaded: walls from 0.3 m below the lowest corner, eaves at the mean ground height
  plus the wall height, a gable roof on rectangular houses (ridge along the long side) and a flat
  ear-clipped roof otherwise. Windows are a shader pattern, with no texture and no extra triangles. A `facade`
  attribute gives each wall vertex its place on the wall and its kind's window style
  (`config.buildings.windows`). The pattern draws framed rows per storey, centred on each wall,
  and fades to their average tone where they would shimmer. A door goes in the middle of each
  building's longest wall: wide on farm and industrial buildings. A `skin` attribute gives each
  vertex its cladding (tagged, else picked by kind from `palette.cladding`) and its height above
  the ground under the wall. The shader draws, with no texture: corrugated metal (bárujárn: a
  normal ripple across the wall or down the roof, faded out where it would alias; metal-clad houses
  are painted from `palette.metalHouse`), plaster noise, concrete panel joints, timber boards,
  brick courses, greenhouse glass (with orange grow lights after dusk), gravel on flat roofs, a
  concrete plinth and contact shading at the foot of walls (`config.buildings.skin`). Shop fronts
  turn the ground storey of their wall into glass panels under a coloured sign band, lit after
  dusk (`config.buildings.shops`). Cells within 1.2 km are rebuilt from base-level heights once those
  load. Cells within 250 m of the car get a static triangle-mesh collider made from the same
  triangles, so collision matches what is drawn (`scripts/buildings-check.mjs`). Rocks and trees
  keep 1.5 m clear of footprints, and spawning avoids them. Drawing radius per quality preset
  (1.5 / 3 / 5 km); about 11 extra draw calls in Hveragerði at 5 km.
- **Town ground** (`src/terrain/ground.ts`, `src/render/GroundMap.ts`): land cover is sampled
  every 10 m, too coarse for lawns and car parks. OpenStreetMap areas (parks and lawns, car parks
  and paved squares, industrial and construction lots; `pipeline/build_ground.py` with
  `pipeline/ground/osm.json`, one file per root tile, 2 MB for the capital area) are triangulated
  in a worker (earcut) and drawn, with a band around every building wall (a garden around houses,
  a paved yard around industrial buildings, contact shade at the foot), into a 1024² RGBA8 map
  covering 1 km around the camera: R lawn, G paved, B gravel, A shade, all max-blended. It is
  redrawn only after the camera moves 160 m or new data arrives (0.1 ms; the bands are built per
  building cell, about 2 ms for four cells). The terrain shader paints the ground from it with one
  texture fetch (paved over gravel over lawn, lawns varied by a grid-fixed noise) before the
  detail texture, fading out at the map's edge (`config.ground`).
- **Road sources.** The region's `roads` file (Vegagerðin's public roads) can be supplemented by
  `streets` (`pipeline/roads/osm-streets.json`: OpenStreetMap streets, read from the Geofabrik
  Iceland extract by `pipeline/demtiles/osmpbf.py`, or from Overpass in cached tiles). Streets are classified by their `highway` and `surface` tags, skip bridges and
  tunnels, and lose the stretches that run along a public road (`dedupe`: points within the road's
  half width + 5 m for more than 30 m), so every road is drawn once while crossings and junctions
  stay. Motorway and trunk ramps (`motorway_link`, `trunk_link`), which Vegagerðin's register does
  not have, come from OpenStreetMap as the one-lane `ramp` class (solid edge lines). Their classes
  come after Vegagerðin's, so public roads keep their surface where they meet. The manifest's
  `roads.sources` credits both; the HUD adds streets to the OpenStreetMap line.
- **Divided roads** (`replace_divided` in `pipeline/demtiles/roads.py`, the `carriageways` block of
  `osm-streets.json`): the register draws every road, divided ones too, as one centreline, while
  OpenStreetMap maps a divided road as two one-way carriageways, with the ramps joined to them.
  Where a register line has a one-way carriageway abeam on either side (within 40 m, parallel, the
  right one running along it and the left one against it, at least 1.5 m apart), the carriageways
  replace it: classes `oneway_1` to `oneway_3` by their `lanes` (5, 8.5 and 12 m, solid edge lines
  and dashed lane lines; edge posts on the right only, the median being on the left). The register
  line's cut ends move to the node where the carriageways meet; side roads surveyed to the old
  centreline end on the carriageway they cross. Carriageways keep their direction of travel (they
  are joined only end to start), and no two lines are joined where the result would turn back on
  itself (by over 135° within 5 m: the two carriageways where they meet would otherwise become one
  loop with a U-turn). A divided street the register leaves out (both carriageways only
  in OSM, within 25 m of each other) gets the same one-way classes, not two overlapping two-way
  streets. 162 km of the sw region's register lines, Hellisheiði and the
  capital's main roads among them, became carriageways. A road meeting a carriageway at a shallow
  angle (a ramp; OSM ends it on the centreline) has its end moved out to that carriageway's edge on
  its side, bent back over 40 m (`offset_merges`), so the two lie side by side like an acceleration
  or deceleration lane.
- **Cleaning the road lines** on loading a root file: `parseRoadFile` drops copies (a road lying
  within 1 m of another along all of its length: Vegagerðin's register has nested sections that
  start at the same junction, each of which would draw its own markings and junctions; the more
  major, then longer line stays), and the worker's `dropInside` drops short roads (≤ 80 m) lying
  wholly on the carriageway of a road at least as major (OpenStreetMap fragments left inside a
  public road's junction by the dedupe). It also trims merges: a road ending deep inside a
  divided road drawn as one line (driven half width ≥ 6 m, where OpenStreetMap has no
  carriageways) at a shallow angle (< 35°), as ramps drawn to the register's centreline do, is
  cut back to 1 m inside that carriageway, so it neither crosses the lanes nor runs into the
  median barrier. Side roads at crossings keep their line, and with it the median opening.
- **Lane changes and merges.** A road running straight on into a narrower road of the same name
  (a carriageway losing a lane, as a 2+1 road does every kilometre or two) narrows to it over
  `roads.taper` (80 m): the ribbon's width and its edge lines come in, and the lane lines follow
  the width there, one lane per 4 m (`taperAt`; the shader gets the narrowing in the class
  attribute's fraction). A more minor road of another name meeting a road at a shallow angle
  (< 30°: a ramp merging or splitting off, at a T or end to end) tapers to 0.3 m at that end, so
  acceleration and deceleration lanes are drawn as wedges, and gets no junction zone. A junction
  whose legs all lie in line, by their own direction over their first 10 m, with the same road
  running through gets no junction shape (`isMerge`): the overlap mask opens the edges where the
  carriageways overlap, so the ramp lane peels off or joins without a patch.
- **Road surfaces** (`surfaces.ts`, `pipeline/build_surfaces.py`): where the manifest has
  `surfaces`, paved and gravel roads are drawn as polygons of their real outline per base tile
  (1.28 km), not as ribbons: the carriageways at their surveyed widths with round corners where
  roads meet, an outer band for shoulders and sidewalks, and the painted lines and kerbs. The
  worker fetches the base tiles under a tile, triangulates the polygons once (earcut) and clips
  them to the base tile and the tile's grid triangles, so they lie on the drawn terrain at every
  level of detail; each vertex carries its distance to the edge for the shader's fade and fray,
  the style of the road it lies on (shoulder, sidewalk, fray, chip seal: of the widest road whose
  driven width covers it, so the main road's surface runs through a junction) and an age for
  wear and tone (`surfaceAge`: value noise over 700 m cells, so it never changes at a tile or
  polygon boundary). Junction shapes are off, ribbons remain on bridge decks and for tracks. `RoadNetwork` loads the
  base tiles within 400 m of the car for grip (`SurfaceIndex`, on the same triangles) and edge
  posts stand the same distance beyond the real edge. `?surf=0` returns to the ribbons.
  - *Own heights* (the files' fifth element): on base-level tiles the worker lowers the terrain
    under the surfaces as it decodes them (`carveTerrain`) and draws surfaces, lines, paint,
    posts and rails at the lattice heights (`surfaceGround`, `RoadMeshParams.ground`). Where an
    edge lies above the terrain, a slope runs down to it (`emitSkirts`), drawn as a "ground
    patch" child mesh in the terrain material with colours taken from the tile's grid
    (`heightGrid.ts terrainPatch`). Coarser tiles, whose terrain is not lowered, draw the
    surfaces on their terrain. The car's visual road lift applies only where it rides the
    terrain, not the surface collider.
- **Roads** are ribbon meshes. Each tile up to `roads.maxLevel` (default 2, i.e. 40 m samples,
  about 3–5 km from the camera) gets one road mesh, built in the worker together with the tile
  mesh and attached to it as a child:
  - On loading a root file, the worker and RoadNetwork round whole centrelines with tangent
    circular arcs before clipping or indexing. Trim is limited to half either adjacent segment
    and the offset from the surveyed corner is capped (`roads.bends`). Line endpoints stay fixed.
    Markings and grip use the same rounded path, with dash distances measured along it.
  - On loading a root file the worker also finds where roads meet (`findJunctions`, a spatial
    hash; 80–170 ms for Reykjavík's 8,600 roads, once per file and worker): crossings, Ts (a
    road ending on another's carriageway), and ends meeting ends, either running straight on
    (one street split into two ways: no junction, markings carry on) or at an angle. Each
    junction is stored on the road with its side (left, right or both) and the joining road's
    class, so tiles that do not draw that class ignore it. A roundabout ring has no ends: a road
    meeting it at the ring's start point is a T, never a continuation.
  - **Junction shapes** (`junctions.ts`, after osm2streets' intersection polygons, on levels up to
    `roads.junctions.maxLevel`): the meeting points are clustered into junctions; every road
    leaving one is a leg, cut back to where its driven edges clear its neighbours' plus a
    rounded kerb (`cornerRadius`), at most half way to the next junction (so neighbours meet
    there) and at most `maxTrim`. The junction is one polygon (mouths joined by kerb lines;
    folded-over corner loops are cut off) drawn as a plain patch of the widest road's surface,
    clipped to the tile's height-grid triangles, with the corner's shoulder or sidewalk as a strip
    along each kerb line. Between a divided road's carriageways both are cut to the same place and
    the median ends in a rounded nose (half the median deep, at most 2 m); where one is cut short
    (the next junction is near), the other's edge runs back to it and the nose is there, or where
    the median opens if that is further out. Carriageways that touch get no kerb between them. Ribbons stop at the mouths (`RoadLine.cuts`): a mouth is the ribbon's
    own cross-section there, and the ribbon keeps a vertex exactly at each cut end. Edge posts
    stay out of cut stretches. About 17,000 shapes in the sw region, built once per root file and
    worker (0.3 s for Reykjavík's 8,400 roads); clusters with tracks or that fail are left to the ribbons' junction zones below.
    A junction whose roads are all on decks (an interchange on a bridge) is drawn at the decks'
    heights (each outline point the nearest road's deck level, interpolated across), with a 1 m
    corner radius and no kerb strips (the decks draw their own); one with roads both on a deck
    and on the ground is left to the ribbons.
    `?junctions=0` turns them off.
  - It clips the centrelines to the tile and resamples them every 2 m (level 0) to 8 m
    (level 2), with three vertices across (left edge, centre, right edge), plus a vertex at each
    junction and at the edges of its zone so the interpolated junction distances are exact.
  - Vertex heights come from the **tile's own height grid** (`sampleGrid`) plus a small lift, so
    a ribbon lies on exactly the surface that is drawn at every level of detail. Normals are
    taken from the terrain. The lift is 3 cm on level 0, where the car drives (more on coarse
    levels), and the polygon offset hides the rest. The physics surface is the terrain itself,
    so App draws the car 3 cm higher while its wheels are on a road: the tyres sit on the
    asphalt (`scripts/ground-test.mjs` checks this; the old 11 cm lift made cars look sunk).
  - The pipeline has already rebuilt the road corridors (a smooth, robustly fitted profile;
    every grid triangle under the road is level across it). So the surface across a road is
    level and smooth along it, for the ribbon and for the physics heightfield alike.
  - Where the terrain creases between ribbon vertices (above all at junctions, where corridors
    meet at different grades) it could rise through the ribbon. Each ribbon triangle is sampled
    at three points and its corners are raised by their share of any shortfall, at most
    1.5 % of the sample spacing (15 cm on level 0). About 1 % of vertices move, hardly ever on
    the centreline; this costs about 25 % of the ribbon build.
  - `RoadMaterial.ts` is a blended Lambert material with the atmosphere patch, using a per-vertex
    attribute (across, along, distance to the line end, class) and a `join` attribute (distance
    to the junction zone on the left, on the right and of a crossing; the road's age):
    - a photographed surface on paved classes (`roads.texture`, `public/textures/road.bin`,
      512² RG, 470 kB, from `pipeline/build_road_textures.py`: Poly Haven CC0 asphalt and
      tarred-gravel photos, shading divided out): chip seal (klæðing) on the rural national
      classes, asphalt elsewhere. Looked up twice in ground coordinates (the second lookup
      rotated and scaled), so the 2.15 m repeat does not show and junction patches match the
      ribbons; mipmaps fade it to plain grey with distance. `?roadtex=0` turns it off;
    - surveyed markings on the national roads (`src/terrain/markings.ts`; Vegagerðin's register
      of surface markings, `markings/{x}_{y}.json` from `pipeline/build_markings.py`): the worker
      matches the marking lines to each road of a road file once (about 0.2 s for a town root),
      as a profile every 2 m: the centre line's pattern (solid no-overtaking line, warning line
      9 m/3 m, broken 3 m/9 m, double, solid beside broken …) and offset (on roads wide enough
      for 2+1 only, smoothed), each edge line's pattern and offset (so a too-wide class reads as a
      paved shoulder), and lane lines. The ribbons carry it in `mark` and `mark2`, with a pair of
      cross-sections 6 cm apart wherever it changes, and the shader draws it instead of the
      class's markings (a side never surveyed keeps the class's edge line; roads with under 40 %
      surveyed keep everything). The painted shapes (stop lines, give-way triangles, crossings,
      arrows, hatching, text) are triangulated (earcut) and clipped to the tile's cell triangles
      like the junction patches, on level-0 tiles only, and appended to the road mesh after them
      (class 128: the shader paints them white and worn). Shapes on a bridge deck, or reaching
      more than 1 m beyond every drawn road's driven edge (a wider carriageway than ours, or a
      road we lack), are left out. `?marks=0` turns all of it off, `?paint=0` the shapes;
    - asphalt with Icelandic markings: white, a dashed centre line (3 m line, 9 m gap),
      dashed or solid edge lines, and lane lines on 2+1 and divided roads, all faded out near
      junctions, plus a gravel shoulder strip (`roads.shoulder`) that runs into the gravel verge
      the pipeline puts in the land cover;
    - town streets (OpenStreetMap) with a pale concrete sidewalk and a kerb line instead of the
      gravel shoulder (`roads.sidewalk`), and service roads with none (`roads.classShoulder`);
    - gravel with darker wheel tracks;
    - tracks as two ruts, with the terrain showing in between;
    - at junctions the sidewalk or shoulder opens on the joining side with a rounded kerb
      (`roads.junctionCorner`), the corner filled with the road's surface; edge lines break
      there and centre and lane lines stop inside crossings;
    - the same happens wherever a ribbon overlaps another road (the *overlap mask*: per vertex,
      how far each driven edge, and the centre, lie inside another drawn road's carriageway,
      from `RoadIndex.clearOf`, min-combined with the junction distances): a ramp merging into
      a main road, a ramp splitting off, carriageways that touch. So kerbs, sidewalks and edge
      lines never cross another carriageway, and centre lines stop where they run on a more
      major road. Roads meeting end to end, and the stretch of a road on a deck, do not count;
    - wear by the road's age, a hash of its name (so every carriageway and section of one road
      matches), or of its id for unnamed roads (`roads.wear`): a tone per road, repaired
      patches, sealed cracks along and across, patchy paint, and frayed edges on rural paved
      and gravel roads.
  - Edges fade into the terrain. Lines are antialiased with derivatives and fade to their
    average brightness below a pixel.
  - Minor classes are drawn before major ones, so main roads stay on top at junctions.
- **Road furniture** (`src/terrain/furniture.ts`, pure; `config.furniture`) is built in the worker
  with the ribbons, on level-0 tiles only, as one mesh per tile (`FurnitureMaterial.ts`), hidden on
  tiles beyond `drawDistance` (1.5 km) of the focus:
  - *Edge posts* (vegstikur) every 50 m of a road's arc length (so tiles agree), on both sides,
    0.5 m beyond the shoulder, on the rural classes. None in junction zones (+ 8 m), near line
    ends, on water, on another road, within 4 m of a guard rail, or in town: the land cover marks
    road corridors themselves as man-made land, so "town" means urban land 30 m out on *both*
    sides. A `RoadIndex` (segment hash, 32 m cells) answers "which road is here" per root file.
  - Their reflectors carry corner codes in a `glow` attribute: the vertex shader grows them to a
    minimum size on screen, and the fragment shader adds a retroreflection from the headlight
    uniforms (inside the beam, on faces turned to the lamps, fading slowly with distance), so a chain of dots recedes
    down the road at night.
  - *Guard rails* are Vegagerðin's surveyed lines (`manifest.rails`, `rails/{x}_{y}.json`, fetched
    once per root by the worker). The survey runs along the rail but is often a metre or two off,
    and our roads have one width per class, so `placeRails` (`config.furniture.rails`) densifies
    each line to 2 m and:
    - pushes points that fall a little inside a carriageway out to its driven edge + 0.6 m;
    - drops points deeper inside than `maxPush` (2.5 m): there the survey and our road disagree
      (a rail end at a junction, a ramp splitting off, a rail crossing the road), and pushing
      would bend the rail across the road;
    - drops points, and splits at segments, that still end up on any carriageway (pushed off a
      ramp onto its main road);
    - puts a median barrier on a road drawn as one line on that road's centreline, where the
      markings divide the directions, and cuts it where another road's carriageway crosses it (a
      junction). The survey's median is often 1–4 m off our centreline (a 2+1 road's barrier
      changes sides, the median widens at interchanges), which put it in a lane. A surveyed
      median counts as on one line when most of it lies over 1 m inside a road of one class;
      points more than 2 m beyond that road's edge are dropped. A median between two
      carriageways, or mostly inside a one-way road (`rails.oneWay` classes: one carriageway of a
      divided road, whose line is off the real one), is not moved to a centreline; it is only
      pushed out of the driven width like a side rail. A rail lying mostly deep inside a road with a driven half width
      ≥ `medianHalf` (6 m: motorways, 2+1 roads) is taken for an unmarked median;
    - splits rails where points were dropped (pieces under 4 m go) and sets each rail's road
      side by majority vote.
    Where the region has road surfaces (`keepMedians`), surveyed median rails stay where
    surveyed, split only at bridge decks: the surfaces follow the same survey, so the median
    lies between their carriageways. The worker places each root's rails once against its own
    `RoadIndex` with class widths, as `RailColliders` does (`railOptions`), so the drawn rails
    and their colliders agree. Points under or on a bridge deck (within `RAIL_DECK_MARGIN`, 1.5 m,
      of one; the worker and `RailColliders` use the same test) are left alone.
    W-beams have four tilted rows (lit like the real profile) and posts every 2 m on the far side;
    wire rope, pipe and New Jersey concrete profiles are drawn too. Heights come from the tile's
    height grid like the ribbons. Posts and rails leave out bridge decks.
- **Bridges** (`src/terrain/bridges.ts`, pure; `config.bridges`): spans come with the road files
  (`bridges`; see [terrain-pipeline.md](terrain-pipeline.md)). `parseRoadFile` projects each span
  onto its rounded road line (`RoadLine.spans`: arc lengths and deck heights) and resamples the
  deck centreline every 2 m.
  - On a span the ribbon takes the deck heights (flat normals) instead of the tile's grid, and
    narrows to the deck between its kerbs, tapering in at 0.3 m per metre; vertices are added at
    the span and taper ends. Junctions are level-aware: `findJunctions` joins roads only where
    both are on the ground or both on decks within `LEVEL_GAP` (2 m) of each other
    (`deckLevel`, `sameLevel`), so an overpass does not open the road below while a ramp joining
    on the bridge does join; the overlap mask for furniture is level-aware the same way.
  - Decks of one structure (`Bridge.group`) leave out kerbs, fascia, railings, posts and parapet
    colliders along their open edges (`Bridge.open`, `edgeOpen`, where the edge lies on another
    deck) and abutment walls at inner ends (`Bridge.inner`).
  - The worker builds the bridges into the furniture mesh, first, then retaining walls
    (`walls.ts`, from the road files' `walls`; `config.walls`), and records their index count
    (`bridgeIndices`): tiles beyond the furniture draw distance draw that range only, so bridges
    and walls stay visible from afar. Walls are drawn whenever the road files have them, with or
    without bridges. They are built on every level with roads (≤ `roads.maxLevel`), with
    railing posts, mid rails and hangers on level 0 only.
  - Geometry by the register's structure type and material: deck, kerbs, fascia and underside;
    railings; girder, slab and truss decks on piers (32, 14 and 45 m apart, 8 m for timber; none
    on another road's carriageway or under 1 m high) between abutment walls; steel through
    arches with hangers or concrete deck arches; suspension bridges with towers, cables and
    hangers; trusses with chords, verticals and diagonals. Tiles with bridges grow their bounding
    box by 40 m upwards for culling.
  - `BridgeIndex` (in `RoadNetwork.bridges` and the worker) answers "which deck is here, at what
    height": the nearest segment of each bridge in a 32 m hash cell, then the deck nearest a
    reference height (the highest by default).
- **Atmosphere** (`Atmosphere.ts`): Three.js fog is replaced by height-dependent haze, the
  optical depth through air that thins exponentially with height (hazier valleys and sea, clearer
  summits), tinted warm towards the sun and forced to 1 just before the view distance so tiles
  never pop in. The sky dome is a small shader that uses the same colour function at the
  horizon, so distant terrain dissolves into the sky in every direction; above it a zenith
  gradient, a sun disc and a glow. Haze colours are display-space (sRGB) values, mixed after tone
  mapping like Three.js fog.
- The haze, colour and detail varyings use **centroid** interpolation. Without it, MSAA
  extrapolates varyings on distant, nearly edge-on triangles and leaves single unhazed dark
  pixels along ridges.
- A directional sun and a soft, strong hemisphere light, so shaded slopes stay readable. No
  shadows and no post-processing passes. **Neutral tone mapping** (`?tone=` to compare) runs
  inside the material shaders and keeps the palette colours while compressing highlights.
- **Water surfaces** (`WaterMaterial.ts`, `config.water.look`): the worker builds a mesh from the
  tile's water layer (cells whose four corners have a surface and one is above the ground), with
  a `flow` attribute per vertex: depth and a flow vector down the surface slope
  (`config.water.flow`). The patched Lambert shader scrolls a generated 128² ripple normal map
  along the flow in two phases (8 m and 32 m scales, calmed with distance), reflects the sky
  dome's colour by Fresnel, adds a sun glint and fades in with depth, so the tinted bed shows
  through at the shore. The fourth `flow` component is the surface's steepness (largest drop to
  a neighbouring sample per metre): rapids (from 1.5 %) get choppier ripples and foam patches
  carried by the current, falls (from 25 %) a white curtain streaked by their fast flow and lit
  along their own slope (`config.water.look.rapids`, `falls`). Over falls the worker also emits
  mist particles (finest level only), drawn as points by a shader-animated material that rises,
  spreads and drifts with the wind and fades out before the level changes (`config.water.mist`),
  and `TerrainManager.fallLoudness` sums them into the roar heard at the car
  (`audio/WaterSound.ts`, `config.water.roar`). The sea plane at `seaLevel` (added only when the
  terrain reaches that level) uses the same shader with a fixed depth; tile water writes 1 to the stencil and the sea
  plane draws only elsewhere, so the two never double up. `?water=0` leaves the tile surfaces
  out, for comparison: on the RX 580 they cost about 0.3 ms of GPU time on average in `npm run perf`,
  and 0.8 ms looking down on Gullfoss (foam and mist included).
- The device pixel ratio is capped (`render.maxPixelRatio`). The near plane is 1 m, for depth
  precision at a 14 km view distance.

## Performance

Measured with `npm run perf` at 1280×720 on an AMD Radeon RX 580 (Edge, ANGLE/D3D11), December
2026, Hengill with land cover, haze, detail and roads:

| Metric | Typical |
| --- | --- |
| Frame time | vsync-locked at 16.7 ms, 99th percentile 16.8 ms, no streaming hitches |
| Main-thread CPU per frame | 1.05–1.25 ms |
| GPU per frame | 1.8–2.5 ms (land cover 1.4–1.7, + haze and sky ≈ 0.2, + detail ≈ 0.4, + roads up to ≈ 0.3) |
| Triangles / draw calls | 1.0–1.2 M / 53–63 (one extra draw per tile with roads) |
| Tiles displayed | 50–90 |
| All tiles loaded and meshed after a cold teleport | 0.3–0.5 s (the floor is the 3 mesh uploads per frame) |
| Download for the first view | about 1.8 MB of tiles |
| Initial JS | about 200 kB gzipped (+1.7 MB lazily loaded Rapier) |

GPU time barely changes with resolution or triangle count in this range, so the frame is
dominated by fixed per-frame costs. Integrated GPUs typically have 3–15× less throughput than
this card, which suggests 5–20 ms of GPU time. This has **not yet been measured on integrated
graphics**, so verify it with the developer overlay (F3 shows CPU and GPU ms). The first knobs
to turn are `?lod=0.8`, `?view=8000`, `?dpr=1` and `?detail=0` (removes the detail shader code).

## Dependency choices

- **OpenStreetMap data from a Geofabrik extract, decoded in pure Python** (`pipeline/demtiles/osmpbf.py`).
  Streets, buildings and place names are read from `iceland-latest.osm.pbf` (one 65 MB download,
  cached). The public Overpass servers limit requests per client, which made a 7,500 km² region
  take hours, and pyosmium's compiled module is blocked by Windows Application Control on the
  development machine. The PBF format is protobuf + zlib; NumPy decodes the packed node arrays, so
  a pass over Iceland takes about 30 s. Overpass remains the fallback when a config has no `extract`.

| Need | Choice | Rationale | Alternatives considered |
| --- | --- | --- | --- |
| Road profile fitting, water beds (pipeline) | **scipy** (`solveh_banded`, `ndimage`) | Mature banded solver for the Whittaker smoother; distance transform and filters for the beds | A hand-written pentadiagonal solver |
| Rendering | **three** | Mature, small API surface for our needs, MIT | Babylon.js (heavier, more engine-like than needed) |
| Physics, vehicle | **@dimforge/rapier3d-compat** | Actively maintained, fast (WebAssembly), heightfield colliders, built-in ray-cast vehicle controller, Apache-2.0 | cannon-es (has a RaycastVehicle and heightfields, but no release since 2022 and slower); the non-compat Rapier build (separate .wasm, smaller, but needs a bundler WebAssembly plugin) |
| Coordinate transforms | **proj4** | Standard, MIT, about 30 kB gzipped; uses the CRS definition from the manifest, so any region and CRS works | Hand-written Lambert formulas (smaller, but specific to one CRS) |
| Polygon triangulation (town ground) | **earcut** | The standard, small (3 kB), fast and robust ear-clipping triangulator, ISC; also inside Three.js, but importing Three.js into a worker for it would be heavy | Our own ear clipping (O(n³) on large parks), pre-triangulating in the pipeline (larger files) |
| HLS radio streams | **hls.js** | The standard MSE player for HLS, Apache-2.0; loaded lazily, only when an HLS station is tuned; Safari plays HLS natively | Hand-written HLS parsing (fragile), MP3 mirrors of RÚV (none official over HTTPS) |
| Free camera | **three/addons MapControls** | Part of Three.js, well suited to inspecting terrain | camera-controls (good, but an extra dependency for a debug camera) |
| Driving cameras | own (about 250 lines) | Exponential smoothing plus terrain clearance is simpler than adapting a general controller | camera-controls |
| Terrain LOD and streaming | own (quadtree over a pyramid) | Needs exact control over tile data, colliders, real-world geo-referencing and seabed-ready elevations | geo-three, three-tile (map-tile services and Web Mercator oriented, imagery-first, not suited to physics colliders or a local projected CRS); three-geo (unmaintained); CDLOD/geomipmapping libraries (more complex than needed now) |
| Performance overlay | own (renderer.info + GPU timer queries) | Needs terrain-specific figures (tiles, LOD, cache, colliders) next to FPS | stats.js (unmaintained), stats-gl (good GPU graphs; a possible later addition) |
| DEM processing | **rasterio / GDAL, NumPy, pyproj** | Industry standard; reads remote, tiled GeoTIFFs over HTTP range requests | — |
| Tests | Node's built-in test runner with type stripping, **playwright-core** for browser checks | No test framework dependency; playwright-core drives an installed Edge or Chrome without downloading browsers | Vitest, full Playwright |

| Sky, sun and terrain light | own: clear-sky irradiance formulas (Kasten–Young, Meinel, Haurwitz), line-sweep horizon shadows | Physically based sun : sky balance and long terrain shadows with no extra pass, texture download or shadow map; works with the existing haze and Lambert materials | **@takram/three-atmosphere** (MIT, Bruneton's precomputed scattering: physically correct sky, sun colour and sky irradiance; the aerial perspective that would replace our haze is a post-processing effect, needs the `postprocessing` composer with float buffers and ECEF world coordinates: a possible later step for the sky dome alone); `postprocessing` (bloom, AgX tone mapping; one more full-screen pass); three's cascaded shadow maps (expensive over 16 km of terrain, the contrary of the look's no-real-time-shadows rule) |

No frontend framework is used, because the UI is a few DOM text nodes.
