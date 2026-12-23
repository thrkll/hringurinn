# Morning report: night of 22–23 December 2026

**Run:** `npm install && npm run dev`, then open http://localhost:5173/. Everything is on branch
`overnight-2026-12-23`, with one or more commits per task; `main` is the tree as I found it.
Nothing is pushed or deployed. Details, figures and every decision are in
[PROGRESS.md](PROGRESS.md). **Checks:** `npm run typecheck && npm test` (60 pass). With the dev
server running: `npm run smoke`, `npm run test:ground` / `test:rocks` / `test:buildings`, and
`node scripts/{radio,water,check-cars}.mjs`.

## Task status (all done)

| # | Task | Result |
| --- | --- | --- |
| 1 | Baseline | Route script with figures and screenshots; partial SW build moved out of git |
| 2 | Sinking cars | Fixed: on roads the tyres sat 11 cm low; now 0 mm at p50. Browser and Node tests |
| 3 | Duster, Tesla, Pajero | Real models, rated in the menu |
| 4 | Graphics plan | `docs/GRAPHICS_PLAN.md` |
| 5 | Graphics | Ground relief, seeded rocks and lava blocks, sparse trees (5d, finer displacement, not done) |
| 5.5 | Driving character | Real power, torque, mass, drive and clearance per car; Node tests for 0–100, top speed, gravel, sand, lava and moss |
| 6 | Buildings | OSM footprints (2,124 in Hengill), solid, drawn to 3–5 km by quality |
| 7 | Car health | Impact damage → smoke → fire → explosion → respawn on the nearest road |
| 8 | Radio | RÚV Rás 1, Rás 2, Rondó; Bylgjan, Létt Bylgjan, FM957, X977: all verified playing; offline handled |
| 8b | Exploration | Water depth and wading (the Pajero fords 70 cm), soft map edge, spray and dust, minimap, place names and discoveries, saved position, time of day and weather, `docs/IDEAS.md` |
| 9 | Testing | Route repeated, every car, a 12-minute soak (no leak), CPU 4× slower, small and phone screens, first-player review: 2 serious issues fixed |
| 10 | Scaling plan | `docs/ICELAND_SCALING_PLAN.md`: ~2–2.5 GB for the country, about $0–15 a month up to 10 k players on R2 |

**Added this morning, once the tasks were done** (separate commits; each one checked in the browser):
- no more stalls in the first second of driving;
- windows and doors on buildings;
- wet roads in rain, and snow that settles;
- Enter starts the game;
- town ground that is lawn instead of grey.

## Performance (fixed route, production build, High, 1280×720, RX 580)

| | Before (task 1) | After |
| --- | --- | --- |
| FPS / worst p99 frame | 59.9 / 16.8 ms | 59.9 / 16.9 ms |
| CPU / GPU per frame | 1.30 / 1.85 ms | 1.5 / 2.3–2.5 ms (the GPU timer is noisy: 2.0–3.2 across runs; `docs/perf/route-final-morning.json`) |
| Draw calls / triangles | 63 / 1.32 M | 91–116 / 1.5–1.6 M (mostly terrain tiles; buildings, rocks and trees add 30–40) |
| Load / download at start | 1.3 s / 5.7 MB | 1.3 s / 5.9 MB (hls.js loads only when the radio is turned on) |
| Worst frame after the start | 67–84 ms (first second of driving: 184 + 100 + 83 ms) | 50 ms (shaders and first physics step done while loading) |
| CPU 4× slower | – | 57.5 FPS, driving after 2.4 s |
| Low / Medium preset | – | GPU 1.5 / 2.5 ms, 57 / 69 draw calls. An integrated GPU 5–10× slower than this card would need about 8–15 ms at Low (an estimate, not measured) |

Screenshots: [before/after](docs/screenshots/final-before-after.jpg),
[time and weather](docs/screenshots/task8b-sky.jpg), [wading](docs/screenshots/task8b-wading.jpg),
[minimap](docs/screenshots/task8b-map.jpg), [windows](docs/screenshots/windows-before-after.jpg),
[wet roads](docs/screenshots/wet-roads.jpg), [snow](docs/screenshots/snow.jpg),
[doors](docs/screenshots/doors.jpg), [town ground](docs/screenshots/urban-ground.jpg).

## Decisions you may disagree with

- **I rewrote this branch's history** (not pushed). My Windows edits had turned dozens of files
  into CRLF, so their diffs showed whole files. Each commit is now LF and the diffs are clean, and
  `.gitattributes` prevents a repeat. The original commits are on `overnight-2026-12-23-before-lf`.
- **The spawn is on the Ring Road** (Hellisheiði, right-hand lane, facing Hveragerði). I edited the
  region JSON and the manifest by hand. The old spawn was 600 m out on moss.
- **The default time of day is real solar time.** The scripts pin `?time=16`.
- **The Tesla does 262 km/h:** each car has its real top speed. The 220 cap dates from when the
  Polo was the only car.
- **Damage is harsh:** a Polo that hits a wall at 70 km/h burns out (`config.damage.scale`).
- **OSM for buildings and place names**, under ODbL share-alike. There are no official footprints.
  The official place-name database is richer and should come next.
- **Town ground is lawn-green.** The same land-cover class also covers industrial yards, which may
  now look too green. Reverting it is one config line.
- **Lake depth is estimated** from the distance to the shore, and wading depths are estimates.

## Known bugs and open questions

- Low cars stall on moss hummocks and rough lava (B returns you to the road).
- Hveragerði's streets are missing: Vegagerðin's data has state roads only.
- All combustion cars share one gearbox sound. There are no touch controls.
- Not tested: an integrated laptop GPU, Firefox and Safari, a phone, a gamepad, the sound by ear.
- **For you (permissions, accounts or money; not done):**
  - the Volvo model's Sketchfab licence (may it ship in a public game?);
  - the Polo's VW badge and German plate;
  - permission from RÚV and Sýn to stream before a public launch;
  - whether 2 m ÍslandsDEM and a national Vistgerðakort file exist;
  - a hosting account for the scaling experiment.
