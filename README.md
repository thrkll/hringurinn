# Iceland Terrain Explorer (Hringurinn)

A lightweight browser game for driving and exploring real Icelandic terrain. The landscape is
built from the official **ÍslandsDEM** elevation model at its true scale: 1 scene unit is 1 metre,
and positions keep their real geographical coordinates.

This repository is a proof of concept and the foundation for a larger project. The long-term aim
is to make the whole of Iceland explorable, including the seabed.

![Driving towards Hengill](docs/screenshot.png)

## Features

- Real terrain at 10 m resolution. The default world is **the Golden Circle** (102 × 61 km:
  Hellisheiði, Hveragerði, Selfoss, Þingvellir, Laugarvatn, Geysir and Gullfoss), streamed in
  20 km root tiles. The smaller **Hengill & Hellisheiði** and **Reykjanes · Fagradalsfjall**
  regions (20 × 20 km) are kept for tests (`?region=hengill`).
- The ground is coloured by real land cover from the national habitat map (moss-covered lava,
  heath, wetland, woodland, lakes, towns …) in a stylised summer palette, with procedural
  ground detail near the camera, height-dependent haze and a sky with the sun, all without
  post-processing passes.
- Car damage from real impacts (bumps do nothing): light smoke, heavy smoke, fire, an explosion,
  then a fresh car on the nearest road. A condition bar in the HUD. Small trees snap and fall
  when you hit them at speed; big ones stop the car.
- The capital area (Reykjavík, Seltjarnarnes, Kópavogur, Garðabær, Hafnarfjörður, Mosfellsbær)
  with its streets from OpenStreetMap, sidewalks and kerbs.
- Buildings from OpenStreetMap (72,900 in the Reykjavík and Golden Circle world, 2,100 in
  Hengill): extruded footprints with gable or flat roofs, solid to drive into. Walls of painted
  corrugated iron, plaster, concrete panels or timber, windows and doors, shop fronts with sign
  bands where OSM maps shops and cafés, and greenhouses that glow under their grow lights at
  night. Lawns, gardens, car parks and yards from OSM on the ground around them.
- Real roads from Vegagerðin, from the Ring Road to F-road tracks, with town streets and motorway
  ramps from OpenStreetMap. Divided roads (Hellisheiði, the capital's main roads) are drawn as
  OpenStreetMap's two carriageways, with their lane counts, 2+1 lanes tapering in and out, and
  ramps peeling off and joining at the edge. Asphalt carries Icelandic markings, patches, cracks and worn paint;
  gravel roads and tracks have their own look. Junctions and roundabout entries are drawn as one
  shape each, with rounded kerbs and sidewalks round the corners; at merges sidewalks open and
  markings break; no kerb or line crosses another carriageway. Yellow edge posts line rural
  roads, their reflectors catching the headlights at night, and Vegagerðin's surveyed guard rails
  (W-beam, wire rope, pipe) stand beside the roads, never across them, with median barriers on
  divided roads, and stop the car. Rivers and lower
  roads pass under real bridges: decks with railings on piers, arches, trusses and the suspension
  bridge at Selfoss, by the structure type in Vegagerðin's bridge register. The road corridors are smoothed into
  the terrain, grip depends on the surface under each wheel (asphalt, gravel, moss, sand,
  glacier …), and the HUD shows the road you are on.
- Rivers, lakes and the sea with flowing ripples, sky reflections and a bed you can see in the
  shallows; whitewater on rapids, and waterfalls (Gullfoss, Öxarárfoss, Urriðafoss …) with mist
  and a roar you hear as you get close. Water you can ford or drown in: streams are shallow, lakes deep (beds estimated from
  the distance to the shore); each car has its own wading depth (the Pajero 70 cm, the Polo 25 cm). The Pajero has
  a snorkel: it fords any lake or river, and the sea up to 1.9 m. Spray in water,
  dust on gravel and tracks. A soft stop at the edge of the map.
- Finding your way: a minimap (land cover, hill shading, roads, landmarks), real place names that
  fade in as you arrive (Hveragerði, Hengill 805 m, Reykjadalur …) and a discovered list kept in
  the browser. The game remembers where you were and starts there next time (`?resume=0` to
  start at the spawn point).
- Time of day (T) and weather (Y): the real summer sun path for the region, low golden light in
  the evening and bright midnight-sun twilight; cloud, fog, rain and snow. Wet and snowy ground
  has less grip. "Real time" (the default) follows the solar clock at the region.
- Night in town: windows light up after dusk (fewer late at night), sodium street lamps at the
  positions mapped in OpenStreetMap light the streets in warm pools, and the car's headlights
  light the road ahead.
- Radio (R): live Icelandic stations (RÚV Rás 1, Rás 2, Rondó; Bylgjan, Létt Bylgjan, FM957,
  X977), played straight from the broadcasters' own public streams, plus a generative ambient station.
- Terrain is streamed from an LOD tile pyramid. A quadtree picks the tile levels (10–160 m
  samples), mesh skirts hide cracks between levels, and tile meshes are built in web workers.
- Six cars (Volkswagen Polo GTI, Suzuki Grand Vitara, Volvo 850 Estate, Dacia Duster, Tesla
  Model S Plaid, Mitsubishi Pajero) on Rapier's ray-cast vehicle
  controller, driving on heightfield colliders built from the same elevation data as the visible terrain.
  Each car drives from its own real figures (`src/cars/`): power, torque, weight, drivetrain,
  top speed, ground clearance, tyres and low range.
- Chase (mouse orbit and zoom), hood and drone cameras, a photo mode, an optional free camera, a minimal HUD (speed, elevation, latitude/longitude, road and surface)
  and a developer overlay with performance figures.
- An offline Python pipeline (Rasterio/GDAL) that turns any GeoTIFF DEM, plus an optional
  land-cover raster, into compressed terrain tiles.
- A static web application: no backend, so it can be hosted on any web server.

## Quick start

Requirements: Node.js 20+ (Node 23.6+ to run the tests, which rely on built-in TypeScript type stripping).

```bash
npm install
npm run dev          # http://localhost:5173/
```

The processed terrain for both regions is already in `public/terrain/`, so no Python is needed to
run the game. To load the second region, open `http://localhost:5173/?region=reykjanes`.
Other URL parameters: `view` (metres), `lod`, `dpr`, `vmax` (km/h), `detail` (0 = off), `haze`
(density), `tone` (`neutral`, `aces`, `agx`, `none`) and `roadlod` (coarsest tile level that
draws roads; −1 = no roads), `volume` (master volume, 0–1) and `mute=1`.

### Menu and settings

Choose **Cars** at the start or while paused to switch vehicles. The game remembers your choice
in this browser. Switching preserves position and velocity. Each car has its own file in
`src/cars/` with the real figures and their sources (estimates are marked), and the selector's
speed, acceleration, handling and off-road ratings are computed from them. The Pajero and the
Grand Vitara have a low range (L, when stopped). The colour swatches above the list repaint the
selected car (the palette is `config.carPaints`); each car keeps its own colour.

The interface is in Icelandic by default; switch to English (or back) under the main menu or in
**Settings**. The choice is saved with the other settings.

The game opens on a start menu while the terrain streams in behind it: **Drive** starts, **Esc** pauses (the simulation stops; also when the tab is hidden). **Settings** are saved in
the browser (`localStorage`) and apply without a reload: quality preset (Low, Medium, High, or
**Auto**, which steps between them from the measured GPU time), view distance, terrain detail (LOD),
maximum pixel ratio, ground texture, road distance (new tiles only), km/h or mph, HUD on/off,
mouse sensitivity, inverted mouse look, and master, effects and radio volume. Turning the ground texture on after starting with it off needs a reload.

### Controls

The in-game Controls screen is built from [src/ui/controls.ts](src/ui/controls.ts); keep this table
in step with it.

| Key | Action |
| --- | --- |
| W / ↑ | Accelerate |
| S / ↓ | Brake, then reverse |
| A D / ← → | Steer (in the air, A/D also turn the car a little) |
| A D / ← →, W S / ↑ ↓ | On its side or roof: roll the car over, tip it end over end |
| Space | Handbrake |
| H | Horn (gamepad: press the left stick) |
| B | Back to the nearest road (also in the pause menu) |
| L | Low range on/off (Pajero, Grand Vitara; when stopped) |
| Backspace | Back to the spawn point |
| F | Put the vehicle back upright where it is |
| R | Radio: on, next station, off after the last (Shift+R: off) |
| N | Sound on/off |
| Mouse / wheel | Click Drive or the view once to look around freely. Scroll to zoom. Drag if pointer lock is unavailable. |
| V | Next camera: chase, hood, drone |
| M | Map: small, large, off |
| Alt | Jump high (with **Cheats** on in Settings; then a click on the large map also takes the car there) |
| T | Time of day: next |
| Y | Weather: next (clear, cloudy, fog, rain, snow) |
| U | Season: summer or winter (snow on the ground, a low sun, short days, dark nights). **Christmas mode** in Settings puts a tree on the car's roof and turns on winter |
| P | Photo mode (hides the HUD); K or Enter saves a PNG |
| C | Toggle the free camera (drag to pan, right-drag to rotate, wheel to zoom) |
| F3 or ` | Developer overlay |
| F4 | Wireframe (shows the LOD tiles) |
| [ / ] | Decrease / increase the view distance |
| Esc | Pause menu (in menus: back) |
| W S / ↑ ↓, A D / ← →, Enter | In menus: move, change a value (or move along a row of colours), select. The whole game can be played from the keyboard |

Gamepad (standard mapping, e.g. Xbox): left stick steers, RT accelerates, LT brakes and reverses,
A handbrake, Y puts the car upright, Start opens the pause menu. In menus the d-pad or stick moves
between items and changes values, A selects, B goes back.

### URL parameters

| Parameter | Effect | Default |
| --- | --- | --- |
| `region` | Terrain folder under `public/terrain/` (`sw`, `hengill`, `reykjanes`) | `sw` |
| `quality` | Quality preset: `low`, `medium`, `high`, `auto` | saved setting, else `auto` |
| `menu` | `0` skips the start menu (the browser scripts use it) | `1` |
| `view` | View distance in metres | from the preset (Medium: `12000`) |
| `lod` | LOD split factor (lower is faster and coarser) | from the preset (Medium: `1.0`) |
| `dpr` | Maximum device pixel ratio | from the preset (Medium: `1.25`) |
| `vmax` | Speed limit in km/h on top of each car's own top speed | `400` |
| `roadlod` | Coarsest tile level that draws roads (−1 = none) | from the preset (Medium: `2`) |

URL parameters override the saved settings for that visit without changing them.

All other tunable values are in [src/config.ts](src/config.ts).

## Building and hosting

```bash
npm run build        # type-checks, then writes dist/
node scripts/check-cars.mjs  # test switching and driving all three cars in dist/
npm run preview      # serves dist/ locally
```

**GitHub Pages:** `.github/workflows/pages.yml` tests, builds and publishes `dist/` on every push
to `main` (Settings → Pages → Source: GitHub Actions). `public/CNAME` sets the custom domain
(`hringurinn.thorkell.lv`), so the DNS needs a CNAME record from `hringurinn` to
`<github-user>.github.io`.

`dist/` is a self-contained static site with relative paths, so it can be served from any
directory of any ordinary web server (for example nginx, GitHub Pages, S3, or
`python -m http.server`). Each region adds about 6–7 MB of tiles. The initial JavaScript bundle is
about 200 kB gzipped. The physics engine (about 1.7 MB gzipped, mostly WebAssembly) loads in
parallel while the terrain is already rendering.

## Terrain data and the pipeline

The terrain comes from **ÍslandsDEM v1.0** (10 m, ISN2016 / Lambert 2016, EPSG:8088) by
Náttúrufræðistofnun Íslands (the Natural Science Institute of Iceland, formerly Landmælingar
Íslands). The pipeline reads only the required window directly from the official server, so the
3 GB national file does not need to be downloaded. Land cover comes from **Vistgerðakort
Íslands** (habitat types, 5 m), also by Náttúrufræðistofnun Íslands, fetched from its WCS
service. Roads come from **Vegagerðin** (the Icelandic Road and Coastal Administration): the
public road network and the register of roads in nature, fetched from its WFS service.
Town streets (which Vegagerðin does not cover), buildings, and the river lines and waterfall
nodes that join rivers across their falls come from **OpenStreetMap**, read
from Geofabrik's daily Iceland extract (`iceland-latest.osm.pbf`, downloaded once into
`data/cache/osm/` and decoded by `pipeline/demtiles/osmpbf.py`; without an `extract` in the
config the pipeline queries the Overpass API instead). Buildings are footprints and, where tagged,
heights (other heights are estimates by building type), processed by
`pipeline/build_buildings.py` (run it after `build_terrain.py`) into one file per 20 km root tile;
the game never calls OSM. Official Icelandic open data has address points but no building
footprints for this area.
Place names and landmarks (towns, peaks, waterfalls, hot springs, lakes, viewpoints …) also come
from OpenStreetMap, by `pipeline/build_places.py`; Landmælingar's official place-name database
(Örnefnagrunnur, CC BY 4.0) is richer and the natural next source.
Street lamps are OpenStreetMap `highway=street_lamp` nodes, written by
`pipeline/build_features.py` (kinds in `pipeline/features/osm.json`) into one small file per root
tile. Town ground (parks, lawns, car parks, paved squares, industrial lots) comes from OSM areas,
by `pipeline/build_ground.py` (`pipeline/ground/osm.json`). Trees in town are crowns found on
the aerial photos used for roof colours, plus OSM `natural=tree` nodes, by
`pipeline/build_trees.py` (`--rewrite` rewrites the files from the cached crowns). Guard rails come from Vegagerðin's
register of road restraint systems (CC BY 4.0), by `pipeline/build_rails.py`, and road markings
on the national roads (lines, and painted shapes such as stop lines, crossings and arrows) from
its register of surface markings (CC BY 4.0), by
`pipeline/build_markings.py`. Road surfaces are polygons of the carriageways at their surveyed
widths (Vegagerðin's edge lines; in Reykjavík the city's own survey of carriageways, painted
lines and kerbs), by `pipeline/build_surfaces.py`. Bridges are built
with the roads by `build_terrain.py`: spans from OpenStreetMap bridge ways, structure, width and
name from Vegagerðin's bridge register (CC BY 4.0). Run
`build_buildings.py`, `build_places.py`, `build_features.py`, `build_ground.py`,
`build_markings.py`, `build_rails.py` and `build_surfaces.py` (both after `build_markings.py`) and `build_trees.py` (after `build_buildings.py`) after `build_terrain.py`,
which replaces the region's folder.

```bash
python -m venv .venv
.venv/Scripts/pip install -r pipeline/requirements.txt        # Windows (Linux/macOS: .venv/bin/pip)
.venv/Scripts/python pipeline/build_terrain.py pipeline/regions/sw.json      # about 8 min
.venv/Scripts/python pipeline/build_buildings.py pipeline/regions/sw.json
.venv/Scripts/python pipeline/build_places.py pipeline/regions/sw.json
.venv/Scripts/python pipeline/build_features.py pipeline/regions/sw.json
.venv/Scripts/python pipeline/build_ground.py pipeline/regions/sw.json
.venv/Scripts/python pipeline/build_markings.py pipeline/regions/sw.json
.venv/Scripts/python pipeline/build_rails.py pipeline/regions/sw.json
.venv/Scripts/python pipeline/build_surfaces.py pipeline/regions/sw.json    # road surfaces
.venv/Scripts/python pipeline/build_trees.py pipeline/regions/sw.json      # about 20 min (photo tiles cached)
```

To add a region, copy a file in `pipeline/regions/`, change the centre, spawn point and output
folder, and run the pipeline. The game code does not change. See
[docs/terrain-pipeline.md](docs/terrain-pipeline.md) for details, the tile format, and how to
download the data manually.

### Attribution and licence

> Elevation data: **ÍslandsDEM v1.0 © Náttúrufræðistofnun Íslands** (formerly Landmælingar
> Íslands), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
> Source: <https://dem.gis.is/>.
>
> Land cover: **Vistgerðakort Íslands © Náttúrufræðistofnun Íslands**, licensed under
> [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Source: <https://www.natt.is/is/grodur/vistgerdir>.
>
> Roads: **Road data © Vegagerðin** (Icelandic Road and Coastal Administration), datasets
> `vegakerfi_ist120_2024_1` and `vegirinatturuislands_2022_1`, guard rails from
> `vegrid_2024_1` and bridges from `bru_bryr_2024_1`, downloaded December 2026, licensed
> under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Source: <https://gagnaveita.vegagerdin.is/>.
>
> Road surfaces, painted lines and kerbs in Reykjavík: **© Reykjavíkurborg, Landupplýsingar LUKR**,
> used with permission. Source: <https://reykjavik.is/upplysingar-um-gagnauttekt-lukr>.
>
> Streets, bridge spans, buildings and place names: **© OpenStreetMap contributors**, available under the
> [Open Database Licence (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/).
> Source: <https://www.openstreetmap.org/copyright>. `public/terrain/*/buildings/`, `places.json`
> and the street lines and bridge spans in `public/terrain/*/roads/` are derived databases (simplified, classified
> footprints with estimated heights; named points by kind; classified, simplified centrelines and spans)
> and are themselves available under the ODbL.

The processed tiles in `public/terrain/` are derived from ÍslandsDEM, Vistgerðakort Íslands and
Vegagerðin's road data:
- the elevations are cropped, tiled, resampled into an LOD pyramid and quantised to 16 bits;
- road corridors are rebuilt as smooth road beds in the elevations (by 0.7 m on average), with gravel verges in the land cover;
- the ground under bridge decks is lowered to the ground beside them;
- the habitat classes are grouped into materials;
- the road lines are classified and simplified;
- the guard rails are classified by kind and simplified;
- the bridges get deck heights from the elevations and a structure kind from the register.

The game shows all the attributions on screen (and in Credits). Anyone who
redistributes the tiles must keep them.

Vehicle model: [Volkswagen Polo GTI Mk5 Typ 6R 2012](https://sketchfab.com/3d-models/volkswagen-polo-gti-mk5-typ-6r-2012-021de920b682415c9de3737154cddedb)
by [giuffrida.rosario](https://sketchfab.com/giuffrida.rosario), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The game uses a compressed exterior with white paint, tinted glass and animated wheel assemblies.
To regenerate it from the original Sketchfab download, run
`node scripts/prepare-polo.mjs volkswagen-_polo-gti-_mk5-_typ-6r-2012.glb`.

[Suzuki Grand Vitara MK2](https://sketchfab.com/3d-models/suzuki-grand-vitara-mk2-2005-2014-4cc735d517124205be5721e42b315443)
by DEMON_SCARY1235, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The exterior is simplified and painted burgundy, with four animated wheels derived from one.
Regenerate with `node scripts/prepare-suzuki.mjs suzuki_grand_vitara_mk2_2005-2014.glb`.

[1996 Volvo 850 Estate](https://sketchfab.com/3d-models/1996-volvo-850-estate-465b48cfb4724f2282129a0be1ea4722)
by ActsOfDoge, [Sketchfab Standard](https://sketchfab.com/licenses).
The steel-blue exterior and animated wheels are used with the owner's permission. Keep the
licensed source private. Rebuild `public/models/volvo.glb` with `node scripts/prepare-car.mjs volvo`
from your licensed copy.

[Dacia Duster Low Poly](https://sketchfab.com/3d-models/dacia-duster-low-poly-ea275644cd634593b6a97eacf0ede405)
by Danut_Stanciu,
[2023 Tesla Model S Plaid](https://sketchfab.com/3d-models/2023-tesla-model-s-plaid-2f23bc6da9d84630997ae3927469b5ca)
by twr422 and
[Mitsubishi Pajero MK4 2006-2021](https://sketchfab.com/3d-models/mitsubishi-pajero-mk4-2006-2021-c21994c767b34212b5ad8bcb80bb7ffb)
by Mercedesiarz_2025, all [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The game
versions drop the interiors, merge parts by material, cut out or rebuild the wheels and compress
the result (the Pajero gets generated tyres). The original downloads stay in the project root and
are not committed. Regenerate with `node scripts/prepare-car.mjs <duster|tesla|pajero>`; the
recipes are in `scripts/cars/`. `node scripts/car-thumbnails.mjs` (dev server running) renders the
menu thumbnails.

Third-party libraries: [Three.js](https://threejs.org/) (MIT), [Rapier](https://rapier.rs/)
(Apache-2.0), [proj4js](https://github.com/proj4js/proj4js) (MIT), and for the pipeline
[Rasterio](https://rasterio.readthedocs.io/)/GDAL (BSD/MIT), NumPy (BSD), SciPy (BSD) and pyproj (MIT).

## Testing

```bash
npm test             # Node tests: terrain decoding, mesh/sampler/physics agreement, vehicle behaviour
npm run typecheck
npm run dev          # then, in another terminal:
npm run smoke        # drives in a real browser (installed Edge or Chrome), saves screenshots to test-results/
npm run perf         # teleports across the region and reports frame-time percentiles plus CPU and GPU ms
npm run test:ground  # every car drives varied terrain; fails if a visible wheel sinks into the drawn ground
npm run route -- --label x  # fixed test route (use with vite preview on :4173): load, download, frame times, screenshots
npm run test:rocks   # rock colliders match the drawn rocks, roads stay clear, boulders are solid
npm run test:buildings # building colliders match the drawn roofs, walls are solid, no rocks inside
node scripts/radio-check.mjs [--offline]  # every live station plays (or, offline, fails politely)
node scripts/water-check.mjs  # deep water drowns, the Pajero fords a stream, the map edge stops the car
node scripts/bridge-check.mjs  # drives across Ölfusá, Þjórsá, Stóra-Laxá and a Reykjavík overpass: on the deck, dry, and off the far end
node scripts/road-check.mjs [--count 12 --seed 1 --kinds junction,ramp,roundabout,rail --at "x,z"]  # random junctions, ramps, roundabouts, rail sites: top/drive shots, rails vs roads, drives through (test-results/road-check.json)
node scripts/highway-drive.mjs [--from lat,lon --to lat,lon --via "lat,lon" --offline]  # drives a highway route (default Reykjavík–Ingólfsfjall): road width across it, gaps, jolts, stops, shots (test-results/highway/)
node scripts/views.mjs --label x  # fixed close-up viewpoints per land-cover type, for before/after looks
```

## Project layout

```
src/
  app/        game loop (App.ts), keyboard input
  terrain/    manifest, tile worker, loader queue, LOD manager, height sampling, mesh building,
              road ribbons and road lookup
  physics/    Rapier world and streamed heightfield colliders
  vehicle/    vehicle physics (Rapier ray-cast vehicle), surface grip and the visual model
  camera/     chase, drone and hood cameras with mouse orbit, photo mode, free camera
  render/     renderer, lights, haze, sky, water, terrain and road materials
  geo/        scene ↔ projected ↔ WGS84 coordinates (proj4)
  ui/         HUD, developer overlay, attribution
  perf/       frame, CPU and GPU timing
  config.ts   all tunable parameters
pipeline/     offline DEM, land-cover and road processing (Python)
public/terrain/<region>/   generated tiles, road files and manifest.json
tests/        Node tests
scripts/      browser smoke and performance tests
docs/         architecture, terrain pipeline, roadmap
```

More reading: [docs/architecture.md](docs/architecture.md) ·
[docs/terrain-pipeline.md](docs/terrain-pipeline.md) · [docs/roadmap.md](docs/roadmap.md) ·
[AGENTS.md](AGENTS.md)
