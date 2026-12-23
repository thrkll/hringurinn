# Progress log (overnight session, 2026-12-23)

Branch: `overnight-2026-12-23` (from `main`, which holds a snapshot of the project as found).
One commit per finished task step. Nothing is pushed or deployed.

## How to run and test

```bash
npm install
npm run dev                                   # http://localhost:5173/  (?menu=0 skips the menu)
npm run typecheck && npm test                 # before every commit
npm run build && npx vite preview --port 4173 # production build for measurements
node scripts/baseline.mjs --label <name>      # fixed test route → test-results/route-<name>.json + screenshots
```

## Status

| Task | Status |
| --- | --- |
| 1 Get up to date, baseline | done |
| 2 Car sinking into the landscape | done |
| 3 Add Duster, Tesla, Pajero | done |
| 4 Graphics plan | done ([docs/GRAPHICS_PLAN.md](docs/GRAPHICS_PLAN.md)) |
| 5 Build the graphics plan | done (5a–5c; 5d deferred) |
| 5.5 Real driving character per car | done |
| 6 Buildings | done |
| 7 Car health | done |
| 8 Icelandic radio | done |
| 8b Exploration features | done |
| 9 Whole-game test | done |
| 10 Iceland scaling plan | done ([MORNING_REPORT.md](MORNING_REPORT.md)) |
| Follow-up (owner's six changes, same day) | done, see below |

## Follow-up: the owner's six changes

| Change | Commit | Notes |
| --- | --- | --- |
| A very hard crash explodes the car at once | c5813c9 | `config.damage.explodeDamage` 160: about 85 km/h into a wall in a Polo, 110 km/h in a Pajero |
| Rocks more forgiving, lava more rugged | 58aa95f | per-rule `bury`; fewer, smaller rocks off lava. Top speed in rough country, before → after: Polo 5 → 21 km/h, Tesla 7 → 36 km/h |
| See-through car models | 75923b9 | Tesla rear window, Pajero sunroof, seals and underbody; Volvo is a 185 kB .glb (was an 840 kB JS chunk); dark underbody panel for all cars |
| Larger map | ffa8b61 | Golden Circle, 15 roots, 102 × 61 km (`?region=sw`, the default); 87 MB of tiles. Route: 59.9 FPS, CPU 1.71 ms, GPU 1.91 ms, 7.9 MB at start |
| Car colours | a852115 | 10 colours plus the original, per car; the Duster's texture paint recoloured in the shader |
| Icelandic interface | a852115 | default; Íslenska / English on the main menu and in Settings. The F3 overlay stays English |

Known issues after the follow-up:
- The game reports "ready" when the physics has ground, about 1–3 s before the nearby terrain
  mesh is drawn: the title screen briefly shows the car over sea colour (sky on Hengill). It
  was like this before the follow-up.
- `buildings.json` is loaded whole (4 MB, 1.3 MB gzipped for the Golden Circle); splitting it
  per root tile would save about 1 MB at start.
- Selfoss has no streets in the road data (state roads only).
- The Suzuki stays at about 100 k triangles (its mesh resists simplification).
- The worst frame at spawn is 66 ms (was 50 ms on Hengill before); not investigated.

## Task 1: what the earlier sessions left (no git history existed)

There was no git repository, so there is no history to read. `main` has one snapshot commit of
the tree as found. From the files and docs, after the Claude session ended (power cut, then the
usage limit), Codex and the interrupted agents left:

- **Cars:** a car selector (menu → Cars, thumbnails) with a Volkswagen Polo GTI Mk5 (CC BY),
  Suzuki Grand Vitara Mk2 (CC BY) and Volvo 850 Estate (Sketchfab Standard licence, so it is
  embedded as encoded geometry in `src/vehicle/estateData.ts` rather than shipped as a .glb).
  `scripts/prepare-*.mjs` turn the original Sketchfab downloads into small meshopt .glb files.
  All cars share one engine and suspension tune; only wheels, tyres and collision box differ.
- **Roads:** circular bends replace the sharp corners of the survey lines (`config.roads.bends`).
- **Camera:** mouse look with pointer lock (GTA-style), recentring while driving, look into turns.
- **Sound:** sample-based engine loops (`src/audio/engineLoops.ts`, `public/sounds/engine-idle.mp3`),
  tyre/wind sounds, generative "Hringurinn FM". **No live radio stations** (list is empty).
- **UI:** start/pause menu, settings with quality presets (Low/Medium/High/Auto) and volumes,
  credits, gamepad support.
- **Terrain:** format v3 (per-root manifests, floating origin, `tests/origin.test.ts`).
- Typecheck clean, 31/31 tests pass.

### Problems found

- `public/terrain/sw/` was an **interrupted build** of a larger SW-Iceland world (no manifest, so
  the game cannot load it), but it added 21 MB to every build. Moved to
  `data/partial-builds/sw/` (local, not in git). Hengill stays the default and the test area.
- `scripts/cam-tmp.mjs` and `scripts/ui-tmp.mjs` were leftover temporary scripts: removed.
- The Rapier bundle is 4.3 MB (1.7 MB gzipped), the largest download by far.
- The Volvo is a 840 kB JS chunk (base64 inside JS): works, but is larger than a .glb would be.
- The Polo still shows the VW badge and a German number plate (owner's chosen model; kept).

## Baseline (task 1)

Fixed route: `scripts/baseline.mjs` (spawn with 20 s weaving drive, then four fixed spots with
8 s full throttle each; Hengill, quality High, 1280×720, headless Edge, production build).
Machine: AMD Radeon RX 580 (a desktop GPU, faster than the integrated laptop target).
Full figures: `docs/perf/route-baseline.json`; screenshots: `docs/screenshots/route-baseline-*.jpg`.

| Metric | Baseline |
| --- | --- |
| Load to driving / fully settled | 1.3 s / 2.1 s |
| Download at start / after the route | 5.7 MB / 9.1 MB (297 requests) |
| FPS (vsync-capped) | 59.9 average; frame p50 16.7 ms, worst p99 16.8 ms |
| CPU (main thread) per frame | 1.30 ms average |
| GPU per frame | 1.85 ms average (0.5–2.5) |
| Draw calls / triangles | max 63 / max 1.32 M |
| JS heap / terrain GPU memory | ≤ 16 MB / ≤ 46 MB |
| Build size (without terrain) | ~9.6 MB on disk; JS 923 kB + Rapier 4.3 MB + Volvo 842 kB; models 3.1 MB |

## Task 2: car sinking (done)

Measured with `scripts/ground-test.mjs` (now `npm run test:ground`): off-road, the visible tyre
bottoms, the drawn terrain and the physics surface agree within ~5 mm at up to 180 km/h, at tile
edges, on rough ground and at Low and High quality (the base level is always drawn under the
car). **On roads every wheel sat 0.11 m below the drawn asphalt**: ribbons were lifted
0.05 + 0.006 × cell size above the terrain, but physics uses the terrain. Fix: 3 cm lift on the
base level (measured: enough for 99.9 % of the road area; the polygon offset hides the rest),
2 m ribbon spacing, and the car is drawn 3 cm higher while its wheels are on a road. After: tyre
bottom − drawn road p50 0.000 m, min −0.004 m. New tests: `tests/ground.test.ts` (physics, every
car, 3×3 real tiles) and the browser test.

Seen while testing: at 170+ km/h the chase camera trails far behind the car (task 8b/9).

## Task 3: Duster, Tesla, Pajero (done)

One generic preparation script, `scripts/prepare-car.mjs <id>`, with a short recipe per car in
`scripts/cars/` (source, frame, which parts to keep, how to colour them, where the wheels are).
It drops interiors and hidden mechanics, merges by material, gives each wheel its own node,
simplifies, compresses textures to WebP and meshopt-encodes. Originals stay in the project root
(ignored by git).

| Car | Source (all CC BY 4.0) | Triangles | File | Wheels |
| --- | --- | --- | --- | --- |
| Dacia Duster | Danut_Stanciu, low poly, textured body | 21 k | 498 kB | cut out of the merged mesh with cylinders |
| Tesla Model S Plaid | twr422 | 39 k | 252 kB | separate in the source; red calipers steer |
| Mitsubishi Pajero Mk4 | Mercedesiarz_2025 | 36 k | 209 kB | source rims cloned to four corners; tyres generated (the source tyres were missing/unusable) |

The config dimensions (wheel radius/width, track, wheelbase) are measured from the prepared
models, so `VehicleView` does not distort them. Collision boxes follow the body sizes. All three
pass `tests/ground.test.ts`, the new `tests/vehicleview.test.ts` cases (tyre size and position
match the physics axles) and the browser ground test (tyre bottom − drawn surface p50 0.000 m on
road and off road, up to 178 km/h). Wheels spin and steer (screenshots checked); the selector
shows six cars; `scripts/check-cars.mjs` now switches through every car in the built game.
`scripts/car-thumbnails.mjs` renders menu thumbnails through the game's own `VehicleView`.

Changed from Codex: `VehicleView` now supports textured parts (Lambert copies keeping the map)
and computes missing normals; the Polo credit was missing from the Credits screen and is added.

Not yet: the new cars still share the common engine and suspension tune (task 5.5). The Duster's
body colour is baked into its texture, so it is always orange.

## Task 4: graphics plan (done)

Chose the hybrid (c), as the owner guessed: real heights and land cover, with detail generated
on the device from world-coordinate seeds. No imagery (it costs as much to host as the heights,
is blurry at 10 m and breaks the project rules). No generated sub-10 m displacement for now:
rocks and lava blocks give most of the gain with less risk to the one-surface rule. Measured:
moss heath (mostly moss on lava) is 47–49 % of both regions. The open server has ÍslandsDEM at
10 m at best; a 2 m version could not be confirmed (question for the owner).

## Task 5: graphics plan built (done)

What changed, in the plan's order:

- **5a Relief.** The terrain detail texture now also bends the lighting: a gradient texture is
  computed once from the clump and crag channels when the detail texture loads, and the fragment
  shader tilts the normal with it (both scales, same anti-tiling as the colour). Lava and rock
  look rough and lumpy, moss looks soft. No extra download, one extra texture sample pair.
  (A first try with screen-space derivatives sparkled like noise and was replaced.)
- **5b Rocks and lava blocks.** `src/terrain/scatter.ts` (pure, tested) places rocks per 64 m
  chunk from world-coordinate seeds, so every visit and every machine sees the same rocks.
  Density, size and moss depend on the land-cover class (lava densest and darkest, moss heath has
  mossy boulders), clustered with value noise, never on roads (2.5 m margin). Three shapes
  (boulder, slab, jagged), each drawn as its own convex hull so the Rapier convex collider is
  exactly what you see (checked: 0.000 m difference). Rocks taller than 20 cm get colliders
  within 30 m of the car; smaller ones are visual only.
- **5c Trees.** Birch and spruce (low-poly, merged, coloured), mostly in the woodland class,
  a few in heath, lupine, grass, farmland and towns, below 450 m and on gentle slopes. Trunks are
  cylinder colliders.
- **Quality.** Menu options "Rocks drawn to" and "Trees drawn to"; presets low 60 m / off,
  medium 250 m / 400 m, high 500 m / 800 m. Near and far meshes per kind.
- **Spawning and teleport** pick a spot clear of rocks and trees (waits until roads and the
  chunk are loaded).

Before/after (same viewpoints, left before, right after): `docs/screenshots/task5-*.jpg`;
route shots `docs/screenshots/route-after5-*.jpg`; figures `docs/perf/route-*5*.json`.

| Route (RX 580, vsync 60) | GPU ms | CPU ms | Draws max | Triangles max | Heap | Load / settled | Download |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Baseline, High | 1.85 | 1.30 | 63 | 1.32 M | 16 MB | 1.29 / 2.05 s | 5.72 / 9.08 MB |
| After 5, High | 2.33 | 1.77 | 75 | 1.46 M | 21 MB | 1.24 / 1.88 s | 5.73 / 9.09 MB |
| Before 5, Low | 1.51 | 1.03 | 45 | 0.98 M | – | 1.05 / 1.68 s | 5.12 / 7.74 MB |
| After 5, Low | 1.31 | 1.35 | 51 | 1.01 M | 19 MB | 1.30 / 1.78 s | 5.15 / 7.76 MB |

Within the plan's budget (+0.6 ms GPU, +12 draws). JS bundle 925 → 963 kB.

Checks: `npm test` (44, incl. new scatter tests), `npm run test:rocks` (collider = drawn,
roads clear, a boulder stops the car), `scripts/ground-test.mjs` (all six cars OK),
`scripts/views.mjs` for the before/after views.

Decisions:
- The chassis collider is now a rounded box (10 cm rounding, friction 0.25 instead of 0.4):
  a sharp box edge hitting a rock flipped the Tesla.
- Rock hulls are clipped 8 cm above the ground so a wheel ray never starts inside a rock.
- Off-road driving is now slower because rocks really block the car (ground-test rough-centre
  speeds dropped to 8–29 km/h). That is intended: lava fields should be hard going.
- `ground-test.mjs` now measures the visible tyre bottom with the car's roll (it reported false
  sinking for rolled cars).

Known issues:
- CPU +0.3–0.5 ms per frame on average from instance rebuilds when the camera moves; could be
  spread over frames if it matters on weak CPUs.
- Dense woodland near the car could create many tree colliders (not seen above ~150).
- 5d (finer displacement) is not done; the ground between rocks is still the 10 m surface.

## Task 5.5: driving character per car (done)

One file per car in `src/cars/` (same `CarSpec` fields: real figures, sources, estimates list,
handling model, model geometry, fun changes). The physics now drives each car from it.

Identification (guesses logged in each file): Polo = 6R GTI 1.4 TSI DSG (2010–14);
Grand Vitara = 3rd gen (JT) 2.0 petrol; Volvo = 850 Estate 2.5 20V; Duster = 2nd gen TCe 150 4x4;
Tesla = Model S Plaid 2023 on 19" wheels; Pajero = 4th gen LWB 3.2 DI-D automatic.

| Car | kW / Nm | kg | Drive | Clear. | 0–100 real / sim | Top real / sim | 100–0 | Asphalt 1 km | Gravel 500 m | Sand 200 m | Rough lava (3 fields) | Moss heath |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Polo GTI | 132 / 250 | 1194 | FWD | 120 | 6.9 / 6.9 | 229 / 226 | 38 m | 27.3 s | 21.5 s | 41.9 s | stuck (≈63 m) | 2/3 |
| Grand Vitara | 103 / 183 | 1550 | 4x4 + low | 200 | 11.4 / 11.4 | 175 / 172 | 46 m | 33.0 s | 22.8 s | 16.5 s | 3/3, 27.8 s | 3/3 |
| Volvo 850 | 125 / 220 | 1420 | FWD | 135 | 9.5 / 9.5 | 210 / 207 | 42 m | 30.5 s | 23.1 s | 38.5 s | stuck (≈66 m) | 3/3 |
| Duster 4x4 | 110 / 250 | 1320 | AWD | 210 | 10.5 / 10.4 | 198 / 195 | 44 m | 31.6 s | 22.0 s | 16.3 s | 3/3, 29.0 s | 3/3 |
| Model S Plaid | 760 / 1420 | 2180 | AWD | 130 | 2.1 / 2.5 | 262 / 261 | 37 m | **17.9 s** | 14.1 s | 18.2 s | stuck (≈50 m) | 2/3 |
| Pajero | 147 / 441 | 2240 | 4x4 + low | 235 | 11.1 / 11.2 | 180 / 177 | 48 m | 32.4 s | 22.3 s | 15.7 s | **3/3, 25.2 s** (low range) | 3/3 |

(From `tests/cars.test.ts`, which asserts these relations. Kerb weights without the 75 kg driver
the physics adds. Selector ratings speed/accel/handling/off-road: Polo 7/6/8/2, Grand Vitara
3/2/4/9, Volvo 6/4/6/2, Duster 5/3/6/7, Tesla 9/10/10/4, Pajero 3/3/1/10.)

How it works: drive force = min(torque × first gear × low range / r, available power / v) on the
driven wheels, with traction control (grip × wheel load); air drag from each car's CdA; rolling
resistance; brakes in g; mass with driver; suspension stiffness and travel per car; tyre grip on
asphalt vs loose ground and soft-ground resistance per car; the chassis collider's underside sits at
the real ground clearance, so low cars catch on rocks that the 4x4s clear. Also: B = back to the
nearest road (and a pause-menu button), L = low range (Pajero, Grand Vitara), an electric motor
whine for the Tesla instead of the petrol engine sound.

Decisions (and changes for fun):
- **Top speeds are the real ones**, so the Tesla does 262 km/h and the Polo 229, above the earlier
  220 km/h limit the owner set when the Polo was the only car. `?vmax=` still caps all cars.
- `accelPower` (average share of peak power through the gears) is tuned per car so the
  simulated 0–100 matches the real figure: the physics has no gearbox.
- Centre-of-gravity heights are halved (order kept): Rapier's ray-cast vehicle has no roll
  influence setting, and real heights rolled the cars over in normal bends.
- The Tesla's 0–100 is 2.5 s, not 2.1 s (traction-limited at 1.15 g; the real figure needs a
  prepared surface and a 1-foot rollout).
- Sand rolling resistance lowered from 0.15 to 0.11 so a front-drive car can still get through sand
  slowly (it stopped dead).
- Duster's drag area chosen to give its real top speed; its on-demand 4x4 is permanent AWD.
- Low cars (Polo, Volvo, Tesla) get stuck on rough lava; that is what the brief asked for. They
  cross the moss-heath field (half the land) at least 2 times out of 3. B gets you out.

Known issues:
- Approach/departure angles are recorded but only partly modelled (the chassis is one rounded box).
- In the browser, a straight run across real lava/moss is slow for low cars (4–22 km/h on the
  ground-test spots against 35 km/h for the Duster and Pajero). Intended, but worth a feel test.
- Engine sound still uses one shared gearbox model for all petrol/diesel cars.

## Task 6: buildings (done)

Source decision: **OpenStreetMap** (ODbL, which the owner accepted earlier). Checked Icelandic
open data first: HMS's address register (Staðfangaskrá) has points, IS 50V has structure points;
neither has footprints for this area. OSM coverage is good: 2,124 buildings in Hengill
(Hveragerði, Hellisheiði and Nesjavellir power plants, farms, summer houses) and 1,768 in Reykjanes.

- `pipeline/build_buildings.py` (+ `pipeline/buildings/osm.json`): one Overpass query per region,
  cached in `data/cache/`; footprints projected to the region CRS, simplified (0.4 m), classified
  (house, cabin, farm, industrial, greenhouse, apartments, church), heights from `height` /
  `building:levels`, else per-kind estimates; rectangular houses get a gable roof. Output
  `public/terrain/<region>/buildings.json` (180 kB / 156 kB) and a `buildings` entry with
  attribution in the manifest. The game never calls OSM.
- In game: 512 m cells, one merged mesh per cell (white/pastel walls, red/green/grey/blue roofs);
  walls go 0.3 m below the lowest corner, the floor sits at the mean ground height (slopes bury
  the uphill side); trimesh colliders from the same triangles within 250 m of the car; rocks and
  trees keep out of footprints; spawn/teleport avoids buildings. "Buildings drawn to" setting
  (presets 1.5 / 3 / 5 km). Attribution in the HUD line and Credits.
- Checks: `tests/buildings.test.ts` (point-in-polygon incl. concave, wall/eave/ridge heights on a
  slope, triangle winding, the real file); `npm run test:buildings` in the browser: roofs from
  physics = drawn (max 0.000 m), every building within 120 m has its collider, a car driven at a
  wall stops outside it, 0 of 5,450 rocks/trees inside buildings. Screenshots
  `test-results/buildings-*.png`. Cost in Hveragerði at 5 km: +11 draw calls, about +6 k triangles.

Decisions: flat floor at the mean corner height (not terraced); heights are estimates for most
buildings (OSM rarely has them here); gable only on four-cornered footprints.

Known issues: town streets in Hveragerði are missing (Vegagerðin's data has state roads only;
OSM streets could fill this later); windows and doors were added after the report (see Task 9);
some OSM footprints of complex buildings are approximate.

## Task 7: car health (done)

- Damage only from impact force: Rapier contact-force events on the chassis collider (the wheels
  are rays, so bumps, potholes and landings on the wheels never count). Force × dt / mass per step,
  steps above 0.4 m/s summed into one impact, capped at the speed just before it (pitching after a
  hit otherwise inflated tall cars' impacts). No damage below 14 km/h.
- Weight: damage × 1500 kg / mass (the Pajero takes about half the Polo's damage). Clearance: low
  cars hit rocks with the chassis more often (the chassis sits at the real clearance, task 5.5).
- Stages (all thresholds in `config.damage`): light smoke ≤ 65, heavy smoke ≤ 40, fire ≤ 15, explosion
  7 s after the fire starts (burst, boom, impulse, charred paint), new car on the nearest road
  4 s later with full health. HUD condition bar; notices at each stage; crash thud by strength.
- Node test (`tests/damage.test.ts`, real Rapier contacts): wall impacts at 10 / 20 / 35 / 50 / 70 km/h
  cost the Polo 0 / 1 / 13 / 40 / 100 and the Pajero 0 / 1 / 7 / 23 / 55; rolling bumps at 70 km/h and a
  0.6 m drop cost nothing; the stage timing. Browser: Tesla into a Hveragerði building (24 %
  damage, glancing), forced fire → explosion → respawn on a road at 100 %, no console errors
  (`test-results/crash-*.png`).

Decision: a Polo hitting a wall at 70 km/h is wrecked outright (fire, explosion). Realistic, maybe
harsh; `config.damage.scale` is the knob.

## Task 8: Icelandic radio (done)

- Seven live stations after the built-in "Hringurinn FM": RÚV Rás 1, Rás 2 and Rondó (HLS,
  `ruv-radio-live.akamaized.net`), Bylgjan, Létt Bylgjan, FM957 and X977 (Icecast AAC,
  `icecast.visir.is`). All checked on 2026-12-23 to answer over HTTPS with CORS headers (needed
  because the audio goes through Web Audio for the volume and mix).
- hls.js 1.7.5 (Apache-2.0) for HLS outside Safari; loaded lazily on the first RÚV tune (own chunk).
- R cycles stations (on, next, … off), Shift+R turns it off, the radio volume slider in Settings.
  Audio starts only after a key press or click.
- Offline or broken station: one "Radio: X is not available right now" notice (error event, HLS
  fatal error or no start within 12 s), no exception; the next R press moves on.
- Verified in Edge (`node scripts/radio-check.mjs`): every station plays (currentTime advancing;
  an analyser showed real levels, Rás 1 peak 0.27, Bylgjan 0.53), console clean.
  `--offline` (streams blocked): exactly one notice per station; the console shows only the
  browser's own failed-load lines and one warning per station.
- Credits: a "Radio" section (RÚV, Sýn / Vísir) and hls.js under Software.
- Rejected: `netradio.ruv.is` (no HTTPS answer), Útvarp Saga (no CORS), K100 (unsure which
  stream is official).
- Terms: the streams are played from the broadcasters' own public servers, exactly as their own
  web players do; nothing is proxied, recorded or re-hosted. The owner allowed RÚV and other
  Icelandic stations. Neither broadcaster publishes terms for embedding the raw stream URL, so
  for a public launch it is worth a short email to RÚV and Sýn. **For the owner.**
- Also fixed: the HUD attribution said "Buildings: Buildings © OpenStreetMap".

## Task 8b: exploration features (done)

Already there before tonight and kept as they were: a chase camera that never goes underground
(`ChaseCamera` clamps to the terrain, also along the line to the car), hood and drone views (V),
engine / tyre / wind sound, keyboard and gamepad. New tonight: the items below and `docs/IDEAS.md`
(location links, touch, time trials, F-roads, live weather, photo mode, multiplayer and more, with
effort and value).

### Water and the map edge (done)

- `src/vehicle/Water.ts`: sea depth from the DEM; lake and river depth estimated from the distance
  to the shore in the land-cover map, because the DEM gives water surfaces, not beds (6 cm per
  metre from the shore, max 4 m). Each car got a wading depth (`wadingMm`, all estimates: Polo,
  Volvo, Tesla 25 cm, Duster 35, Suzuki 45, Pajero 70).
- Water drag grows with depth and speed² (bow wave), grip drops; a warning at 75 % of the wading
  depth; deeper than it for 1.2 s drowns the engine (the Tesla: "water reached the battery"); 3 s
  later the car is put on the nearest road. The old land-cover "water" surface resistance (0.25)
  dropped to 0.04 since the depth model now does that job.
- Map edge: within 300 m of the edge the outward velocity is damped up to a stop line 40 m inside;
  notice "The edge of the map".
- Wheel spray in water and dust on gravel / tracks / sand (dark grit on lava), two more pooled
  point clouds. Also fixed: `CarEffects.setViewport` is now called (sprite sizes follow the
  viewport and lens).
- `node scripts/water-check.mjs` near Úlfljótsvatn: deep water (3 m) drowns the Polo and the
  Pajero and both are put back on Grafningsvegur efri, dry; a 48 cm crossing drowns the Polo but
  the Pajero wades through at a steady 13 km/h; at the west edge a Pajero launched at 90 km/h
  stops 135 m inside. Console clean. Screenshots `test-results/water-*.png`, `dust-gravel.png`; `docs/screenshots/task8b-{wading,dust}.jpg`.
- Limitation: on a lake the car still rides on the water surface (no bed to sink into); the spray
  and the drag sell it, a sinking car would need lakebed data.

### Finding your way, discovery, saving (done)

- `pipeline/build_places.py` + `pipeline/places/osm.json`: named places from OSM (Overpass,
  cached): towns, villages, peaks, craters, waterfalls, hot springs, lakes, viewpoints, sights,
  huts (discoverable) and farms and localities (names only). Hengill 77 places (55 discoverable),
  Reykjanes 108. 3.5–4.7 kB each. Attribution merged with buildings: "Buildings and place names ©
  OpenStreetMap contributors, ODbL" in the HUD and credits. OSM rather than Landmælingar's
  Örnefnagrunnur because it was a ten-minute job; the official database is richer (decision).
- Place card: name, kind, elevation (tag or DEM), "discovered n of N" with a chime; shows again
  only after 3 min away.
- Minimap (M, setting "Show map"): north-up, 2.4 km, land cover + hill shading, roads, landmarks
  (hollow / filled), car arrow. Hidden under the dev overlay and on small screens shrinks to 112 px.
- Saving: position every 5 s when dry and intact; next visit starts there (`?resume=0` disables).
  Car, settings and discoveries were already saved / are saved on change.
- Browser check (Edge): Hveragerði shows "Hveragerði · town · discovered 1 of 55"; Hengill summit
  "Hengill · peak · 805 m · discovered 2 of 55"; after a reload the car starts on Hengill with 2
  found; M hides the map; the menu's Places screen lists what was found per kind (the rest only
  counted). Console clean. Screenshots `docs/screenshots/task8b-{place,map,places-menu}.jpg`.

### Time of day and weather (done)

- `src/render/SkyController.ts`: real sun path (latitude/longitude from the manifest, midsummer),
  day / golden hour / twilight colours, weather (clear, cloudy, fog, rain, snow) with GPU rain and
  snow (one draw call), grip ×0.85 wet and ×0.6 snow. Settings "Time of day" and "Weather"
  (section World), keys T and Y; `?time=` / `?weather=` for scripts.
- Decision: the default is **real time** at the region, so an evening player gets evening light.
  The baseline, perf and smoke scripts pin `time=16` (close to the old fixed sun) for comparable
  screenshots. If the owner prefers a fixed bright default, change `timeOfDay` in settings.ts.
- The palette was tuned for a 25° sun; at noon (48°) flat ground went pale, so a high sun is
  dimmed (to ≥ 66 %).
- Northern lights skipped: midsummer has no dark night; they belong with a winter season.
- Browser: 13:00, 21:00, 23:30 clear, rain, fog, snow all at 60 FPS (vsync) with a clean console.
  Unit test for the sun path (noon 49° south, midnight −2.6° north, 18:00 in the west).
  Screenshot grid `docs/screenshots/task8b-sky.jpg`. Wet-road look added after the report (see
  Task 9). Not done: wind affecting the car.

## Task 9: testing the whole game (done)

**Baseline route again** (production build, High, 1280×720, headless Edge on the RX 580; `?time=16`):

| Metric | Task 1 | After task 5 | Final |
| --- | --- | --- | --- |
| Load to driving / settled | 1.3 / 2.1 s | 1.2 / 1.9 s | 1.3 / 1.9 s |
| Download at start / after route | 5.7 / 9.1 MB | 5.7 / 9.1 MB | 5.8 / 9.2 MB |
| FPS (vsync) / worst p99 frame | 59.9 / 16.8 ms | 59.9 / 16.9 ms | 59.9 / 16.8 ms |
| CPU per frame | 1.30 ms | 1.77 ms | 1.52–1.55 ms |
| GPU per frame | 1.85 ms | 2.33 ms | 2.0–3.2 ms (two runs; the GPU timer is noisy) |
| Draw calls (max) / triangles | 63 / 1.32 M | 75 / 1.46 M | 102–116 / 1.48–1.61 M |
| JS heap | ≤ 16 MB | ≤ 21 MB | ≤ 22 MB |

The draw calls come mostly from buildings (one mesh per 512 m cell; 116 → 87 with buildings
limited to 500 m) plus rocks and trees. The spawn's one-frame hitch (67–84 ms) was there in
task 1 too. Images: `docs/screenshots/final-before-after.jpg`; figures `docs/perf/route-final.json`.
Fix found here: the four effect point clouds drew even when empty; now they skip their draw call.
Tried after the report: 1024 m building cells cut only 7 calls in Hveragerði (78 → 71) and 1 at
the spawn (89 → 88). Each cell would hold four times as many buildings, so its collider rebuilds
would be bigger, and culling would be coarser. Kept 512 m. The remaining calls are mostly terrain
tiles, and about 100 calls is well within an integrated GPU's budget.

**Spawn stall fixed after the report** (`App.warmShaders`). A frame trace showed the first second
of driving stalled three times:
- 184–200 ms compiling the car's shaders (the car was hidden while loading);
- 80 ms in the first Rapier step (WebAssembly compiled on demand);
- 100 ms compiling the road ribbon's shader 0.7 s later.

These now happen while the loading status still shows: parallel compile, one draw into one pixel,
then one physics step. A 3 s timeout keeps a driver quirk from blocking the start. The route's
spawn maximum fell from 67–84 ms to 50 ms; the first second of driving had been 184 + 100 + 83 ms.
Time to driving is still 1.3 s. Checks pass: test, smoke, ground test, check-cars, the route, and
a clean console.

**Windows on buildings, after the report.** Windows are a shader pattern on the walls, with no
texture and no extra triangles:
- framed rows per storey, centred on each wall;
- a style per building kind: houses, apartment blocks, a sparse row on farm and industrial
  buildings, tall narrow windows on churches, none on greenhouses;
- the pattern fades to its average tone with distance, so it doesn't shimmer.

Each building also gets a door in the middle of its longest wall: dark wood on houses and churches,
grey on apartment blocks, and a wide grey door on farm and industrial buildings. Each wall vertex
carries a small `facade` attribute (4 floats), and a unit test checks it. GPU time
in Hveragerði is unchanged within the timer's noise (2.3–2.7 ms with and without windows).
The route and buildings-check pass, and the console is clean.
Image: `docs/screenshots/windows-before-after.jpg`.

**Wet roads, after the report.** Rain makes the ground wet over about 10 s, and it dries over
about 90 s after the rain stops (`config.sky.wet`; fog and snow make it slightly damp):
- asphalt and gravel turn darker and slightly blue, while the markings stay bright;
- a sheen of the sky colour shows at grazing angles, so the road ahead looks wet;
- the ground darkens by 16 %.

It works at Low quality as well (that patch does not depend on ground detail). One shared uniform,
no extra pass. Image: `docs/screenshots/wet-roads.jpg`. Checks pass: test, smoke, and a clean
console at High and Low.

**Route at Low and Medium (after the report)**, production build, RX 580:

| Preset | GPU ms | CPU ms | Max draw calls | Max triangles | Download at start / total |
| --- | --- | --- | --- | --- | --- |
| Low | 1.5 | 1.06 | 57 | 0.97 M | 5.0 / 7.6 MB |
| Medium | 2.5 | 1.14 | 69 | 1.27 M | 5.5 / 8.9 MB |
| High | 2.3–2.4 | 1.47 | 116 | 1.57 M | 5.9 / 9.2 MB |

The GPU timer is noisy, which is why Medium comes out above High here. An integrated GPU 5–10×
slower than the RX 580 would need about 8–15 ms at Low and 12–25 ms at High. Auto quality steps
down above 12 ms. This is an estimate, not a measurement. Figures:
`docs/perf/route-{low,medium,windows}.json`.

**Settled snow, after the report.** Snow weather used to show falling flakes over green ground.
Now snow settles over about a minute and melts over about two. It covers ground and roofs that
face up, leaves steep slopes bare, and turns roads a packed grey-white. Rocks and the tops of trees get
some too, through one shared helper (`patchSnow` in `Atmosphere.ts`). It uses the same mechanism
as the wet look: one shared uniform and no texture. It works at High and Low with a clean console.
Image: `docs/screenshots/snow.jpg`.

**Enter starts the game, after the report.** The title menu never focused its first button (this
was already so in the original). Only W or ↑ started the drive, and Enter did nothing. The Drive
button now has focus when the menu is built and keeps it when the Places list re-renders the menu.

**Town ground, after the report (a judgement call).** Vistgerðakort's L14.1 ("urban and other
man-made land") was flat grey, so Hveragerði stood on what looked like one large car park. The
real town is mostly lawns and gardens between streets, and those streets are not in the road data.
The urban colour pair now runs from grey-green lawn to grey, with a little of the grass detail.
Revert: `config.materialColours.urban` and `config.detail.materials.urban`. Image:
`docs/screenshots/urban-ground.jpg`.

**Regression checks** (all pass, console clean): `npm test` (59), typecheck, smoke,
`radio-check` (7 live stations), `radio-check --offline`, `water-check`; earlier tonight
`ground-test`, `rocks-check`, `buildings-check`, `check-cars` per task.

**Long drive for leaks** (`node scripts/soak.mjs`, 12 min, production build): full throttle,
a jump to a new spot of the region every 20 s and a car switch every minute. The JS heap rose from
80 to ~110 MB in the first 5 minutes while the six car models were loaded and cached (textures
3 → 6), then stayed flat at 101–131 MB (first half 106, second half 118 average, no trend after
minute 5); geometries 96–243 with no trend; 60 FPS throughout; console clean. No leak found.
(The heap here is the precise figure, `--enable-precise-memory-info`; the route script's
≤ 22 MB is Chrome's coarse bucketed value, so the two do not compare.)

**Slow device** (`node scripts/slow-device.mjs`, 1366×768, production build):

| Condition | Driving after | FPS | Frame p99 | Main-thread CPU per frame |
| --- | --- | --- | --- | --- |
| Normal | 1.1 s | 59.9 | 16.8 ms | 1.7 ms |
| CPU 4× slower | 2.4 s | 57.5 | 33.4 ms | 7.2 ms |
| CPU 4× + 10 Mbit/s, 60 ms | 5.9 s | 59.0 | 33.4 ms | 7.1 ms |

Auto quality stays on High because it measures the GPU, which DevTools cannot throttle.

**Ground test** changed with the new spawn: its legs now use fixed points (the old off-road spawn
and the trunk road near it), so they compare with task 2; all cars pass. On the new route the
Tesla at 195–231 km/h dipped 2–3 cm into the drawn road for a moment when crossing road edges
(the 3 cm road lift eases in): a known trade-off from task 2, invisible at normal speeds.

**Could not be tested here:** a real integrated laptop GPU (only the RX 580; GPU time leaves
~5× headroom at High), Firefox and Safari (only Edge/Chromium), a real phone or touch (no touch
controls exist), a physical gamepad, hearing the sound (levels checked with an analyser only),
sessions longer than 12 minutes, and losing the network in the middle of a drive.

**First-time player review** (fresh browser, 1280×720, 800×450, 390×844 phone portrait):
- *Most serious, fixed:* at 800×450 the long attribution lay over the menu's **Back button**,
  so a new player could not leave Cars, Settings or Controls. The menu now stacks above the
  footer, and short or narrow screens hide the attribution while the menu is open (it stays in
  Credits and the HUD).
- *Fixed:* the first drive started 600 m off-road on moss, where the Polo stalls on hummocks
  within seconds. The Hengill spawn is now on Hringvegur over Hellisheiði, heading to Hveragerði,
  in the right-hand lane. Road resets use the right lane too.
- Fine: loads in 1.2–1.7 s, a clear Drive button, the key hint bar, readable cards and settings.
- Not fixed, noted: no touch controls on phones (see IDEAS); on a phone the HUD, map, hint and
  attribution take a lot of the screen; the Polo off-road is hard (by design: B gets you back).


- Initialised git myself (the owner asked for a branch and commits; there was no repository).
  Original Sketchfab downloads in the project root stay out of git (`.gitignore`).

## Known issues

(see each task)
