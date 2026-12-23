# Plan: from terrain demo to a relaxing Iceland driving game

Status: planning document, December 2026. Figures marked **measured** were checked against the live
services while writing; everything marked *(estimate)* or *(verify)* still needs confirming.
Effort: **S** ≤ 1 session, **M** 1–2 sessions, **L** 3+ sessions.

The owner's goal: *"a beautiful relaxing game where you can drive around Iceland, listen to radio,
see a map, change your position, select from a couple of different car models, move the camera via
the mouse, draw simple buildings based on official data"*. The constraints in
[AGENTS.md](../../AGENTS.md) still apply: static hosting, 60 FPS on integrated GPUs, no
post-processing or shadows, attribution for every data source, tunables in `src/config.ts`.

## Summary: recommended order

Each milestone is 1–3 sessions and is shippable by itself. Road smoothing and gravel shoulders
(milestone 0) are being done now by another agent.

| # | Milestone | Effort | Done when |
| --- | --- | --- | --- |
| 1 | **Camera and sound**: mouse-orbit chase camera, hood and drone cameras, photo mode; Web Audio engine, wind, tyre and gravel sounds | M | Dragging orbits the car and it eases back behind after 2 s; the wheel zooms; P hides the UI and saves a PNG; the engine pitch follows speed and the tyre sound changes on gravel; no measurable CPU cost (< 0.1 ms per frame). |
| 2 | **UI shell**: start menu, pause, settings with quality presets (and Auto from the GPU timer), saved in `localStorage`; gamepad | M | The game opens to a menu within 1 s, terrain preloads behind it, Esc pauses, the preset changes `view`/`lod`/`dpr`/`detail` without a reload, and an Xbox-style pad can drive. |
| 3 | **National grid, SW Iceland block** (Reykjavík, Reykjanes, Hengill, Þingvellir, Geysir, Gullfoss, Selfoss; about 100 × 80 km, 20 root tiles) | L | One continuous world without invisible walls between the old regions; per-root manifests load lazily; a floating origin re-centres every 4 km without visible jumps; seams between batches pass the edge verifier; about 130 MB on the host *(estimate)*. |
| 4 | **Map and travel**: pipeline-rendered map tiles, place names, minimap, full-screen map, click-to-teleport, search, curated places | M–L | M opens a map with the car's position and heading; clicking a road teleports there and the car is drivable within 2 s; typing "thingvel" finds Þingvellir. |
| 5 | **Cars**: 3–4 low-poly glTF vehicles with their own physics tuning and a garage screen | M | The menu offers the vehicles with a turntable preview; each drives noticeably differently (the super-jeep crawls over rough lava, the hatchback is quick on asphalt and poor off road); each model is ≤ 150 kB. |
| 6 | **Radio**: built-in ambient station plus a CC music station; RÚV live channels if the owner (and ideally RÚV) agree | S–M | A radio button or the key Q cycles stations, with volume and mute; the radio's code loads only when it is first turned on; credits are listed in the menu. |
| 7 | **Beauty I**: time of day from the real sun position, golden-hour palettes, a cloud layer with cloud shadows, lakes and rivers as water surfaces, yellow road posts (stikur) | M–L | A time slider (or the real clock) changes the light smoothly; lakes are water at their DEM level; posts line the roads; GPU cost ≤ +0.5 ms on the reference card. |
| 8 | **Buildings**: footprints extruded into simple prisms with gable roofs, farms from official points | M | Hveragerði, Selfoss and Reykjavík show their houses; farms appear as small clusters; ≤ 0.3 M extra triangles in a town view. |
| 9 | **Ring Road corridor** and **cruise mode**: about 100 root tiles along Route 1; hosting on an object store; cruise control and lane-keeping assist | L | The whole Ring Road is drivable; tiles are packed per root tile; cruise mode keeps speed and follows the lane hands-free on Route 1. |
| 10 | **Beauty II**: birch woodland, road signs, points of interest (waterfalls, viewpoints), seasons | M–L | Woodland shows instanced trees within about 600 m; waterfalls are labelled; a winter palette exists. |
| 11 | **Whole country**, then bathymetry | L | All roughly 300 root tiles with land are hosted (about 2 GB *(estimate)*); the highlands and F-roads are drivable; the seabed comes later. |

Milestones 1, 2, 5 and 6 do not depend on the data work and can be done in any order or in
parallel with 3. Milestone 4 should follow 3, because the map tiles and teleporting use the
national grid. The open questions for the owner are collected at the end.

---

## 1. Whole-Iceland scale

### What changes

| Topic | Today | Needed |
| --- | --- | --- |
| Grid | One grid per region, snapped to the DEM lattice | **One national grid**: a fixed origin (for example the NW corner of the ÍslandsDEM extent, 52 000 × 37 000 px at 10 m, i.e. 520 × 370 km) and fixed root-tile indices. That gives a bounding box of 26 × 19 = 494 root tiles of 20.48 km, of which about 300 contain land *(estimate: 103 000 km² of land is 54% of the box, plus coastal tiles)*. |
| Processing | The whole region in memory | **Per root tile with a halo**, so that batches give identical results at their seams: the DEM window plus about 1 km (the pyramid's tent filters need 2^levels samples, road flattening needs the profile beyond the edge, land-cover majority needs its footprint). Roads are taken from a 1 km buffered box. The national 10 m DEM as float32 would be 7.7 GB, so per-tile windows are essential. |
| Sources | Remote reads per region | Download the national DEM once (2.7 GB) and fetch the habitat raster in blocks (or ask Náttúrufræðistofnun for the file); national road layers are a few MB. |
| Manifest | One manifest listing every tile | A small **index** (grid, encoding, attributions, list of root tiles with height ranges, about 15 kB) plus **one manifest per root tile** (341 tile entries, about 4 kB gzipped), loaded when the root comes within view distance plus a margin. Format version 3. |
| Encoding | Scale and offset per region | One national encoding: −20 to 2 110 m (Hvannadalshnúkur) at 0.05 m steps fits in uint16. Later bathymetry down to about −1 500 m fits at 0.1 m steps. Coarser steps also compress better. |
| Seams | Edge-replicated aprons at the region boundary | Aprons come from the real neighbour. The verifier must compare edges across batches (load the neighbouring roots' edge tiles from the output). |
| Sea | Filled with −20 m | Tiles that are entirely sea are **not written**: the manifest marks them as sea and the game draws only the sea plane there. A vehicle that drives into the sea is gently reset to the nearest road. |
| File count | 341 files per region | About 100 000 tiles nationally, more than Cloudflare Pages allows (20 000 files on the free plan, 100 000 on paid plans) and more than the 1 GB GitHub Pages limit in bytes. **Pack each root tile into one file** (tiles concatenated, the offsets in the root manifest, fetched with HTTP `Range` requests): about 300 files of 2–7 MB each. [PMTiles](https://github.com/protomaps/PMTiles) is the mature general-purpose alternative (one archive, Hilbert-ordered index) and worth reconsidering if we move to an object store. |
| Coordinates | Origin at the region centre | A **floating origin** (below). |
| Physics | Invisible walls at the region boundary | Walls only at the edge of the national data. |

### Floating origin

Three.js computes model-view matrices in double precision on the CPU, so plain rendering would
survive large coordinates, but two things would not:

- Rapier works in float32: at 260 km from the origin a float32 step is 3 cm, enough to make the
  wheels jitter.
- The shaders use world x/z for the detail texture (3 m repeats), the brightness noise and the
  haze. At 500 km the 6 cm float32 steps make close-up detail swim.

Re-centre when the vehicle is more than 4 km from the origin, by a whole number of metres, during
a quiet frame:

1. update `GeoReference.origin`;
2. shift the tile meshes (they are already placed at their NW corner), the sea plane, the vehicle
   body and its interpolation state, the cameras, the `RoadNetwork` hash (store projected
   coordinates and convert on query), and every fixed collider (`setTranslation`);
3. pass an `originOffset` uniform, taken modulo each pattern's period in double precision on the
   CPU, so the shader patterns stay fixed to the ground.

`npm test` should get a test that drives across a re-centring and checks that the sampled height
is unchanged. Effort **M**.

### Sizes, budgets and build time

| Item | SW block (20 roots) | Ring Road corridor (about 100 roots) | Whole country (about 300 roots) |
| --- | --- | --- | --- |
| Terrain tiles (6–7 MB per root, less for coastal roots) | about 130 MB | about 650 MB | 1.6–2.0 GB |
| Roads (about 20 kB per root) | 0.4 MB | 2 MB | 6 MB |
| Map tiles (section 2) | 3 MB | 10 MB | 30 MB |
| Buildings, place names | 2 MB | 5 MB | 10 MB |
| Build time *(estimate; measure on the SW block)* | 20–30 min | 1–2 h | 3–8 h on one process, about 1–2 h with 4–8 processes in parallel per root |

Per player the download depends only on distance driven: about 12–15 MB per hour at 90 km/h
*(estimate: a corridor about 8 km wide at 10 m resolution, plus the coarser levels)*. Memory stays
as today, because the height cache (500 tiles, about 42 MB) and the mesh budget do not grow with
the world. Keep 2–4 workers.

Hosting: the SW block fits anywhere (GitHub Pages, Cloudflare Pages). For the corridor and the
country, put the app on Pages and the tiles in an object store with public read and CORS, for
example Cloudflare R2 (no egress fees), and set `terrainBaseUrl` to it. The site is still static.
Limits: [Cloudflare Pages](https://developers.cloudflare.com/pages/platform/limits/) (25 MiB per
file, 20 000 files on the free plan) and [GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits)
(1 GB site, 100 GB a month soft bandwidth).

**Risks:** batch seams (mitigated by the halo and the cross-batch verifier); the national habitat
raster download (WCS blocks are slow, so ask Náttúrufræðistofnun for the GeoTIFF); range requests
and the browser's HTTP cache *(verify that 206 responses are cached; otherwise use the Cache API)*.

**Bathymetry (later):** [EMODnet DTM 2024](https://emodnet.ec.europa.eu/en/emodnet-bathymetry-dtm-2024-release)
(about 115 m, includes data from the Marine and Freshwater Research Institute of Iceland, with
GEBCO and IBCAO as gap fill; earlier releases are CC BY 4.0, *verify the 2024 licence*), and
Landhelgisgæslan's depth contours on Náttúrufræðistofnun's WFS (`LHG:dypislinur`, 4 949 lines,
**measured**; licence not stated). Merge below the IS 50V coastline (`IS_50V:strandlina_flakar`).

---

## 2. Map, place names and changing position

### Options

| Option | Pros | Cons |
| --- | --- | --- |
| **A. Our own raster map tiles from the pipeline** (hillshade from the DEM, the game's land-cover palette, roads, water) plus labels drawn in the browser | Matches the game's look, works offline and statically, only our licences (CC BY), uses the national grid directly (no Web Mercator), small | Pipeline work, plus a small map viewer |
| B. OpenStreetMap tiles (`tile.openstreetmap.org`) | No work | The [tile usage policy](https://operations.osmfoundation.org/policies/tiles/) gives no guarantee and forbids heavy or bulk use; a Web Mercator map does not match the game's projection or look |
| C. Náttúrufræðistofnun/LMÍ basemap services (WMS/WMTS) | Official cartography | CORS and the terms for third-party use are unknown *(verify)*; a live dependency |
| D. A self-hosted vector basemap ([Protomaps](https://protomaps.com/) PMTiles + MapLibre GL) | Crisp vector map, mature | MapLibre is about 230 kB gzipped, ODbL data, a second WebGL context, a different look |

**Recommendation: A.** For each root tile the pipeline renders a 512 × 512 WebP at 40 m/px, plus
80 and 160 m/px levels and one overview image of Iceland (about 1 600 × 1 150 px at 320 m/px,
about 300 kB). About 60–100 kB per root and 30 MB for the whole country, loaded only when visible.
The land-cover palette should then live in one JSON file that both `src/config.ts` and the
pipeline read. The viewer is our own canvas with pan, zoom and a rotating minimap (about 250
lines). Leaflet with Proj4Leaflet (BSD-2, about 45 kB gzipped) is the fallback if it grows.

### Place names

The IS 50V place names on Náttúrufræðistofnun's WFS (`https://gis.natt.is/geoserver/wfs`), CC BY 4.0
under the institute's open-data policy (**measured** feature counts):

| Layer | Features | Notes |
| --- | --- | --- |
| `IS_50V:ornefni_punktar` | 45 592 | `ornefni` (name), `nafnberi` (feature type: foss, fjall, hamar …), `ornefnaflokkur` (size class: Lítið/Mið/Stórt), `birtingarkvardi` (display scale) |
| `IS_50V:ornefni_linur` | 43 544 | Rivers, ridges, coasts: label along the line |
| `IS_50V:ornefni_flakar` | 112 496 | Areas: label at a representative point |
| `IS_50V:v_ornefni_allt` | 201 632 | All of the above in one layer |
| `IS_50V:mannvirki_flakar` / `ERM:BuiltupAreaPoints` | 110 / – | Towns and villages, with population |

The pipeline writes a **national label file** of the larger names (towns, size class Stórt/Mið,
display scale ≥ 1:250 000; about 5–10 000 entries, 150–250 kB gzipped *(estimate)*) for the
overview map and the search, plus **per-root label files** with all names, loaded with the map
tiles (about 3 MB in total). Search: prefix matching over names folded to ASCII (þ→th, ð→d, æ→ae,
ö→o, accents removed), about 50 lines; Fuse.js only if fuzzy matching is wanted.

### Teleport and position

- The map shows the car's position and heading arrow, the visible road network and the region's
  attributions.
- Clicking snaps to the nearest road within 300 m (from the root's road file); otherwise the
  car is placed on the clicked terrain point. Then: move the floating origin, load the root
  manifest, wait for `groundReady` (do not remove that guard), place the car along the road
  heading. Show a short fade instead of a loading screen.
- A curated `places.json` (Þingvellir, Geysir, Gullfoss, Seljalandsfoss, Vík, Jökulsárlón,
  Mývatn …) with lon/lat and heading, in the start menu and the map.
- The last position is saved in `localStorage`, and the URL can carry `?at=lon,lat,heading` for
  sharing.

Effort: map tiles **M**, viewer and minimap **M**, names and search **S**, teleport **S** (after
milestone 3).

---

## 3. Radio and sound

### Radio options

| Option | Feasibility from a static site | Legal | Notes |
| --- | --- | --- | --- |
| **RÚV live** (Rás 1, Rás 2, Rondó) | **Measured:** `https://geo.spilari.ruv.is/channel/ras2` returns the HLS URL `https://ruv-radio-live.akamaized.net/streymi/ras2/ras2.m3u8` (AAC, about 350 kbps), with `geoblock: false`; the playlist sends `Access-Control-Allow-Origin: *`, so it is HTTPS and CORS-friendly. Safari plays HLS natively; Chrome, Edge and Firefox need [hls.js](https://github.com/video-dev/hls.js) (Apache-2.0, about 100–150 kB gzipped *(verify)*, lazy-loaded) | No public terms for third-party players found. We would not rehost anything (the browser streams from RÚV's CDN, like an embedded player), but the channel resolver API is undocumented and could change. **Ask RÚV for permission before a public release.** | Most authentic "driving in Iceland" feeling. Rondó (classical and jazz) suits the relaxed mood. |
| Other Icelandic stations (Bylgjan, FM957, X977, K100 …) | Unknown: needs per-station checks of HTTPS, CORS and terms *(verify)* | As above | Optional later |
| **Our own CC music station** | Opus files on our host, streamed with a plain `<audio>` element (64–96 kbps, about 30–45 MB per hour, only while playing) | CC0 or CC BY tracks only (for example [incompetech](https://incompetech.com/) by Kevin MacLeod, CC BY 4.0; CC0 or CC BY albums on the [Free Music Archive](https://freemusicarchive.org/)). Avoid NC/ND unless the game stays non-commercial, and avoid the Pixabay licence (not CC). | Credits in the menu. |
| **Generative ambient station** | Web Audio only: slow pads from oscillators, filtered noise and a generated reverb impulse; zero download | No third-party rights | A good default "Hringurinn FM". |

**Recommendation:** ship the generative ambient station and a small CC playlist first. Add RÚV as
an opt-in station labelled "live from RÚV", with a link, resolving the URL at runtime, once the
owner has decided (and ideally RÚV has replied). Radio volume ducks under menus; the radio pauses
with the game.

### Vehicle and world sound (Web Audio)

- **Engine:** two detuned oscillators plus filtered noise, or a short CC0 loop played at a rate
  driven by a virtual RPM (speed and throttle with a simple gear curve).
- **Tyres and surface:** band-passed noise with a gain driven by speed and the surface under each
  wheel (gravel crunch, a soft hiss on asphalt, quiet on moss); `SurfaceModel` already knows this.
- **Wind:** low-passed noise rising with speed.
- **Ambience:** birds near woodland and wetland, waves near the shore, keyed to land cover and
  distance to the sea.
- All parameters are updated at 20 Hz without allocation. The `AudioContext` starts on the first
  user gesture (the start menu's Drive button).

CC0 sound sources: [Kenney audio packs](https://kenney.nl/assets/category:Audio) and the CC0 filter
on [freesound.org](https://freesound.org/). Effort: sound **M**, radio **S** (plus the hls.js
integration).

---

## 4. Car models

### Line-up (generic designs, no brand names or logos)

| Vehicle | Character | Physics in `config.vehicles` |
| --- | --- | --- |
| **Jeppi**: classic boxy 4×4 (the current car's role) | Balanced, all terrain | Today's values |
| **Smábíll**: small hatchback | Quick and light on asphalt, low clearance, poor off road | Lower mass, stiffer and shorter suspension, front-wheel drive, lower off-road grip |
| **Húsbíll**: camper van | Slow, soft, rolls in bends; the cruise car | High mass and centre of mass, soft springs, lower top speed |
| **Fjallajeppi**: super-jeep on 38" tyres for F-roads | Crawls over lava, high clearance | Large wheels, long suspension travel, low gearing, extra grip on loose surfaces |

`config.vehicle` becomes a table `config.vehicles[id]` with mass, half extents, centre of mass,
wheel positions, radius and width, suspension, engine and brake force, maximum speed, drive
(front, rear, all), a surface-grip multiplier, the model URL and paint colours.
`VehiclePhysics` takes a spec (it must stay free of Three.js imports).

### Model sources

| Source | Licence | Formats | Fit |
| --- | --- | --- | --- |
| [Kenney Car Kit](https://kenney.nl/assets/car-kit) | CC0 | glTF, OBJ, FBX; about 40 models including SUVs, vans, trucks and sedans *(verify the exact list)* | Ready to use, separate wheels, but a toy-like look |
| [Quaternius](https://quaternius.com/) car and vehicle packs (e.g. [on OpenGameArt](https://opengameart.org/content/lowpoly-cars)) | CC0 | Blend, FBX, OBJ (convert to glTF in Blender) | Slightly more realistic low-poly |
| [Poly Pizza](https://poly.pizza/) | Per model: CC0 or CC BY | glTF | Check and credit each model |
| Our own Blender models (about 1–3 k triangles each, vertex colours) | Ours | glTF | Best fit for the stylised look; about one session per car |

**Recommendation:** start with Kenney models (CC0, glTF, separate wheel nodes) tinted with our
palette, so that the garage and the per-model physics can be built now; replace them with our own
or Quaternius-based models if the toy look clashes with the landscape. Budget: ≤ 5 000 triangles
and ≤ 150 kB per model after [gltfpack](https://github.com/zeux/meshoptimizer) (MIT; the meshopt
decoder is about 20 kB), and one shared palette texture or vertex colours. Only the selected car
is downloaded.

### Garage

A DOM overlay in the start menu with the car on a turntable rendered by the main renderer (no
second WebGL context), name, three bars (speed, off-road, comfort) and a colour choice. Effort:
models and physics **M**, garage **S**.

---

## 5. Camera

| Mode | Behaviour | Effort |
| --- | --- | --- |
| **Orbit chase** (default) | Drag (left or right button) adds a yaw and pitch offset around the car; the wheel zooms between 4 and 40 m; after about 2 s without input the offset eases back behind the car. Terrain clearance and occlusion as today. Pointer lock is optional. Touch: one-finger drag. | S |
| Hood or driver | Fixed on the chassis, slight look-ahead into bends | S |
| Drone follow | High, slow, smooth: lags behind and above, looking down the road | S |
| **Scenic auto camera** (relax) | Every 10–20 s chooses a shot: roadside fixed point ahead (the car passes by), low side tracking, high orbit; chooses points with a clear line of sight using `HeightSampler` | M |
| **Photo mode** | Pauses physics, hides the HUD, free orbit around the car, FOV and time-of-day sliders, saves a PNG (render, then `canvas.toBlob` in the same frame) | S |

All camera state is preallocated (no per-frame allocation). C cycles the modes; the free debug
camera stays on a developer key.

---

## 6. Buildings from official data

### Sources (checked December 2026)

| Source | Content | Licence | Usable? |
| --- | --- | --- | --- |
| HMS **Mannvirkjaskrá** (the building register since 2021) | Buildings with floors, area, use and year, by property | Lookup site only; no bulk download found | Not as footprints. Ask HMS (`land@hms.is`). |
| HMS **Staðfangaskrá** (address register), WFS `https://gis.fasteignaskra.is/geoserver/wfs`, `public:Stadfangaskra` | **140 144** address points (**measured**) with municipality, postcode, street, and a usage code `NOTNR` *(meaning to verify)* | Metadata: free to copy, adapt and use commercially; no endorsement *(the record is partly inconsistent)* | Yes: to place generic houses where no footprints exist, and to tag building use |
| IS 50V `mannvirki_punktar` | **23 607** points (**measured**): farms, huts and other structures with names | CC BY 4.0 | Yes: farms and mountain huts as small building clusters |
| Reykjavík open data ([Hús í Reykjavík](https://gagnagatt.reykjavik.is/en/dataset/landupplysingar_hus_i_reykjavik): building polygons and outlines) | Footprints for Reykjavík only | "Other (Open)" on the portal *(verify)*; data from the LUKR extraction service may not be passed on to third parties | Possibly, for Reykjavík, after checking the licence |
| **OpenStreetMap** buildings ([Geofabrik Iceland extract](https://download.geofabrik.de/europe/iceland.html)) | Footprints, sometimes `building:levels`, `height`, `roof:shape`; good in the capital area and towns, patchy on farms *(coverage to be measured in the pipeline; Overpass was overloaded during this research)* | ODbL (accepted) | **Yes: primary footprint source** |
| Minjastofnun `hus_og_mannvirki` (on the same WFS) | Protected and listed buildings | Not stated | Later, for landmarks |

No open national footprint dataset from HMS or Náttúrufræðistofnun was found. "Based on official
data" can be met as: OSM footprints where they exist, with building use from the official address
register, and official farm and structure points (IS 50V) for the countryside.

### Pipeline and rendering

1. Per root tile: OSM footprints (simplified to 0.5 m, at most about 16 vertices), height from
   `height`, else `building:levels × 3 m`, else a default by type (house 5.5 m, farm building
   6 m, apartment block 12 m). Base height = the lowest DEM sample under the footprint, minus
   0.5 m.
2. Where IS 50V has a farm point and OSM has no building within 100 m: a deterministic
   farmhouse-plus-barn cluster, marked as indicative.
3. Write `buildings/<x>_<y>.bin` (integer decimetres, delta coded like the road files): about 30
   bytes per building gzipped, about 1–1.5 MB for the capital area *(estimate)*.
4. The tile worker builds one merged mesh per terrain tile up to level 1 (about 2 km), like the
   roads: walls, plus gable roofs on narrow rectangles (white or pale walls with red, green or
   dark corrugated roofs, the Icelandic look), flat roofs otherwise, colours by hash. Level 2
   draws plain boxes; beyond it, nothing.

Budget: about 40 triangles per building; a Reykjavík view within 2 km is about 10 000 buildings,
about 0.4 M triangles and 10–20 extra draw calls, ≤ 0.3 ms GPU on the reference card *(estimate)*.
Attribution: "Buildings © OpenStreetMap contributors (ODbL); addresses © HMS; IS 50V ©
Náttúrufræðistofnun Íslands (CC BY 4.0)". The derived building files are published under ODbL.
Effort **M**.

---

## 7. Beauty and relaxation

| Feature | Approach | Data and licence | GPU budget | Effort |
| --- | --- | --- | --- | --- |
| **Time of day, golden hour** | Sun position from the real date, time and latitude ([SunCalc](https://github.com/mourner/suncalc), BSD-2, or a 40-line NOAA formula). Sun, sky, haze and hemisphere colours interpolated from a few keyframes by sun elevation. Icelandic summer nights give hours of golden light. Options: the real clock, a slider, or a slow day cycle. | – | ≈ 0 (uniforms) | M |
| **Clouds** | Two scrolling noise layers on the sky dome, plus **cloud shadows**: one low-resolution noise read in the terrain shader that darkens the sun term. Weather presets: clear, broken, overcast with drizzle (haze density, light colours). | Procedural | ≤ 0.2 ms | M |
| **Lakes and rivers** | Pipeline: water polygons from habitat classes V1/V2 or IS 50V `vatnafar_flakar`, height = a low percentile of the DEM inside, triangulated (earcut); per-root water files. Shader as the sea: fresnel, sky colour, gentle normal ripples. Rivers wider than about 15 m from polygons; streams stay ground colour. | IS 50V, Vistgerðakort (CC BY 4.0) | ≤ 0.2 ms | M |
| **Yellow road posts (stikur)** | Instanced posts (one draw call) generated in the worker from road lines: Vegagerðin's guidance is yellow posts, 90 cm, every 50 m on both sides or 100 m on one side outside towns, closer in bends ([2013 handbook](https://www.vegagerdin.is/SthbThjon.nsf/2d1e761d5db9cd840025702a00731850/834ac531379fc5a4002577ee003ccbac/$FILE/ATTGPGB4.pdf/Handb%C3%B3k%20K%20%C3%96nnur%20merki.pdf); *verify the 2025 edition*). Only within about 1 km. | Road data | ≤ 0.1 ms | S |
| **Birch woodland** | Three low-poly birch variants (about 100–200 triangles) as an `InstancedMesh`, placed deterministically in the worker from woodland samples, only on level-0 tiles (about 600 m); crossed quads further out. At most about 10 000 instances. | Vistgerðakort L11 | ≤ 0.4 ms | M |
| **Road signs** | Route-number signs at junctions, place-name signs at town entries, from road numbers and IS 50V towns; text drawn into a small canvas atlas. | Vegagerðin, IS 50V | ≤ 0.1 ms | M |
| **Points of interest** | Waterfalls (`ni:ni_n50v_serstok_vernd_1_n50v_fossar_p`, **1 624**, NÍ/LMÍ) and geothermal areas (`ni:ni_j500v_jardhiti_*`) on the map and as labels in the world. Ferðamálastofa's tourist sites (`ferdamalastofa:vidkomustadir`, **2 191**, with categories and descriptions) and rest areas (`aningarstadir`, 198) are attractive, but their metadata gives no clear licence, so ask Ferðamálastofa first. | NÍ (CC BY 4.0); Ferðamálastofa *(licence unclear)* | – | S–M |
| **Seasons** | Palette tables per season (`materialColours` variants), a snow line and snow-cover rule by material and slope, frozen lakes; northern lights on winter nights as a cheap sky band. | – | ≈ 0 | M |
| **Calm UI and cruise mode** | A minimal HUD that fades while cruising; **cruise control** (hold the speed) and **lane-keeping assist** (steer towards the right lane using the `RoadNetwork` centreline) so that one can just watch and listen. A gentle hint when leaving roads: off-road driving is illegal in Iceland, so an optional "stay on roads and tracks" mode fits the setting. | Road data | – | M |

No real-time shadows, no post-processing, no imagery. Every feature gets a quality-preset switch.

---

## 8. UI shell

- **Start menu**: Drive · Places · Garage · Settings · Credits. Plain DOM and CSS in `src/ui/`
  (no framework), shown while the core JS has loaded and terrain preloads behind it at the
  last or chosen position.
- **Pause** (Esc, or when the tab is hidden): stops physics and the clock, ducks the radio.
- **Settings**, stored in `localStorage` and overridable by the existing URL parameters: quality
  preset, view distance, units (km/h), language, audio volumes (engine, music, ambience), camera
  return delay and invert, time of day mode.
- **Quality presets** drive `view`, `lod`, `dpr`, `detail`, trees, buildings and clouds:

  | Preset | View | LOD | DPR | Detail | Trees, buildings | Clouds |
  | --- | --- | --- | --- | --- | --- | --- |
  | Low | 8 km | 0.8 | 1.0 | off | off, boxes only | sky only |
  | Medium | 12 km | 1.0 | 1.25 | on | near, simplified | with shadows |
  | High | 16 km | 1.2 | 1.5 | on | full | with shadows |

  **Auto** starts on Medium and measures for 10 s: GPU time from `EXT_disjoint_timer_query_webgl2`
  where available (Chrome, Edge), otherwise frame time. It steps down when the GPU time exceeds
  about 12 ms and suggests stepping up below about 5 ms, never changing during driving without
  a short fade.
- **Input:** keyboard as today; the **Gamepad API** with the standard mapping (left stick to
  steer, triggers for throttle and brake, buttons for the camera, map and radio) **S**; **touch**
  (on-screen pedals and a steering slider, orbit by dragging) **M**, later.
- **Language:** Icelandic and English string tables (a plain object per language).
- Attributions stay visible on screen and in full in the Credits page, generated from the manifest
  and the asset list.

---

## 9. Performance and load-time budgets

Reference: today about 2 ms GPU on an RX 580 and 1.0–1.2 ms main-thread CPU; integrated GPUs are
expected to be 3–15× slower, **still unmeasured**. Measure on a real laptop before milestone 7.

| Budget | Target |
| --- | --- |
| Frame on an integrated GPU, Medium | 60 FPS: GPU ≤ 10 ms, main-thread CPU ≤ 4 ms |
| GPU added by all of milestones 7–10, reference card | ≤ +1.5 ms (each feature listed above, each switchable) |
| Draw calls | ≤ 100 (today 53–63) |
| Triangles | ≤ 2 M on High, ≤ 1.2 M on Medium |
| Per-frame allocation | None (camera, audio parameters, HUD, minimap) |
| Initial JS (gzipped) | ≤ 250 kB including the menu (about 200 kB today) |
| Menu visible | ≤ 1 s on broadband |
| First drivable view | ≤ 3 s on 20 Mbit/s (terrain about 1.8 MB, Rapier 1.7 MB, one car ≤ 150 kB) |
| Lazy, on demand | Rapier (consider the non-compat build with a separate `.wasm`), hls.js, music, map tiles, place names, buildings, tree and post models |
| Textures | ≤ 1 MB in total (detail 240 kB today, plus clouds and the car palette) |
| Map | Overview image about 300 kB, about 60–100 kB per root-tile map tile |

Keep `npm run perf` as the gate for every milestone, and extend it with a teleport test (time to
`groundReady`) and a re-centring test.

---

## Open questions for the owner

1. **Radio:** may the game play RÚV's live channels directly from RÚV's servers (opt-in,
   labelled, linked)? Should we ask RÚV for permission first? Is non-commercial (NC) music
   acceptable, or only CC0/CC BY?
2. **Hosting:** where will the game live (GitHub Pages, Cloudflare Pages + R2, your own server),
   and is there a budget for an object store? This decides the tile packaging and how far beyond
   the SW block we can go.
3. **Scope and order of the world:** SW block → Ring Road → whole country, as proposed? Is the
   seabed still a priority, and should the highlands (F-roads, closed in winter) be included?
4. **Buildings:** OSM footprints (ODbL) as the primary source, with official points for farms,
   acceptable? Should we ask HMS (mannvirkjaskrá) and Reykjavík (húsflákar) for footprint data
   and licence?
5. **Cars:** which 3–4 vehicles, and is a toy-like CC0 look (Kenney) acceptable, or should we
   model our own?
6. **Points of interest:** should we ask Ferðamálastofa about the licence of its tourist-site
   database, or use only Náttúrufræðistofnun's waterfalls and place names?
7. **Language:** Icelandic, English, or both?
8. **Off-road driving:** free everywhere, or an optional "stay on roads" mode that reflects the
   Icelandic law?
9. **Time and season:** the real clock and date in Iceland, a fixed golden hour, or a slider?
   When should winter come?
10. **Mobile:** how important are touch controls and phones (they change the budgets)?
