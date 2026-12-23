# Morning report: night of 22–23 December 2026

**Run:** `npm install && npm run dev`, then open http://localhost:5173/. Everything is on branch
`overnight-2026-12-23`, with one or more commits per task; `main` is the tree as I found it.
Nothing is pushed or deployed. Details, figures and every decision are in
[PROGRESS.md](PROGRESS.md). Before finishing: `npm run typecheck && npm test` (59 pass), then
with the dev server running: `npm run smoke`, `npm run test:ground` / `test:rocks` /
`test:buildings`, `node scripts/{radio,water}-check.mjs`.

## Task status (all done)

| # | Task | Result |
| --- | --- | --- |
| 1 | Baseline | Route script with figures and screenshots; partial SW build moved out of git |
| 2 | Sinking cars | Fixed: on roads the tyres sat 11 cm low; now 0 mm at p50. Browser and Node tests |
| 3 | Duster, Tesla, Pajero | Real models, rated in the menu |
| 4 | Graphics plan | `docs/GRAPHICS_PLAN.md` |
| 5 | Graphics | Ground relief, seeded rocks and lava blocks, sparse trees (5d, finer displacement, not done) |
| 5.5 | Driving character | Each car is driven by its real power, torque, mass, drive and clearance; Node tests for 0–100, top speed, gravel, sand, lava and moss |
| 6 | Buildings | OSM footprints (2,124 in Hengill), solid, drawn to 3 km; windows from a shader pattern (added this morning) |
| 7 | Car health | Impact damage → smoke → fire → explosion → respawn on the nearest road |
| 8 | Radio | RÚV Rás 1, Rás 2, Rondó; Bylgjan, Létt Bylgjan, FM957, X977: all verified playing; offline handled |
| 8b | Exploration | Water depth and wading (the Pajero fords 70 cm), soft map edge, spray and dust, minimap, place names and discoveries, saved position, time of day and weather (wet roads added this morning), `docs/IDEAS.md` |
| 9 | Testing | Route repeated, every car, a 12-minute soak (no leak), CPU 4× slower, small and phone screens, first-player review: 2 serious issues fixed |
| 10 | Scaling plan | `docs/ICELAND_SCALING_PLAN.md`: ~2–2.5 GB for the country, about $0–15 a month up to 10 k players on R2 |

## Performance (fixed route, production build, High, 1280×720, RX 580)

| | Before (task 1) | After |
| --- | --- | --- |
| FPS / worst p99 frame | 59.9 / 16.8 ms | 59.9 / 16.8 ms |
| CPU / GPU per frame | 1.30 / 1.85 ms | 1.55 / 2.0–3.2 ms (the GPU timer is noisy) |
| Draw calls / triangles | 63 / 1.32 M | 102–116 / 1.5–1.6 M (mostly buildings near towns) |
| Load / download at start | 1.3 s / 5.7 MB | 1.3 s / 5.8 MB (hls.js loads only when RÚV is tuned) |
| Worst frame after the start | 184 + 100 + 83 ms stalls | 50 ms (shaders and physics warmed while loading) |
| CPU 4× slower | – | 57.5 FPS, driving after 2.4 s |

Screenshots: [before/after](docs/screenshots/final-before-after.jpg),
[time and weather](docs/screenshots/task8b-sky.jpg), [wading](docs/screenshots/task8b-wading.jpg),
[place name](docs/screenshots/task8b-place.jpg), [minimap](docs/screenshots/task8b-map.jpg),
[windows](docs/screenshots/windows-before-after.jpg), [wet roads](docs/screenshots/wet-roads.jpg).

## Decisions you may disagree with

- **I rewrote this branch's history** (not pushed). My Windows edits had turned dozens of files into
  CRLF, so their diffs showed whole files. Each commit is now LF and the diffs are clean, and
  `.gitattributes` prevents a repeat. The original commits are on `overnight-2026-12-23-before-lf`.
- **Spawn moved onto the Ring Road** (Hellisheiði, right-hand lane, facing Hveragerði). I edited
  the region JSON and the manifest's spawn by hand. The old spawn was 600 m out on moss.
- **The default time of day is real solar time**, so an evening player gets evening light; the
  scripts pin `?time=16`.
- **The Tesla does 262 km/h:** every car now has its real top speed. The 220 cap dates from when
  the Polo was the only car.
- **Damage is realistic and harsh:** a Polo into a wall at 70 km/h burns out
  (`config.damage.scale`).
- **OSM for buildings and place names** (ODbL share-alike applies to `buildings.json` and
  `places.json`). There are no official footprints; the official place-name database is richer
  and the next step.
- **Town ground is now lawn-green** instead of car-park grey (Hveragerði is mostly gardens). The
  same land-cover class also covers industrial yards, which may now look too green. One config
  line to revert.
- **Lake depth is estimated** from the distance to the shore (the DEM gives the water surface),
  and cars ride on the surface. Wading depths are estimates.

## Known bugs and open questions

- Low cars stall on moss hummocks and rough lava (partly by design; B returns you to the road).
  Hveragerði's town streets are missing because Vegagerðin has state roads only.
- Buildings have windows (added this morning) but no doors. All petrol and diesel cars share one gearbox sound. Approach and
  departure angles are only partly modelled. Detail level 5d is not done. There are no touch
  controls.
- Not tested: a real integrated laptop GPU, Firefox and Safari, a phone, a gamepad, actually
  hearing the sound.
- **For you (accounts, permissions or money; not done):**
  - the Volvo model's Sketchfab Standard licence: may it ship in a public web game?
  - the Polo's VW badge and German plate;
  - permission from RÚV and Sýn to play their streams before a public launch;
  - whether ÍslandsDEM at 2 m and a national Vistgerðakort file are available;
  - a hosting account (R2 or Pages) for the scaling experiment.
