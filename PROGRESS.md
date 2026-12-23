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
| 5.5 Real driving character per car | next |
| 6 Buildings | not started |
| 7 Car health | not started |
| 8 Icelandic radio | not started |
| 8b Exploration features | not started |
| 9 Whole-game test | not started |
| 10 Iceland scaling plan | not started |

**Exact next step:** task 5.5: one config file per car (`src/cars/`), real figures with sources,
drivetrain, drag, per-surface grip, low range, reset-to-road.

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

## Decisions

- Initialised git myself (the owner asked for a branch and commits; there was no repository).
  Original Sketchfab downloads in the project root stay out of git (`.gitignore`).

## Known issues

(see each task)
