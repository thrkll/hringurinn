# Roadmap and current limitations

## Current limitations

- **Region size.** Each region is a separate 20 × 20 km dataset, and the vehicle is kept inside
  it by invisible walls. There is no switching or blending between regions.
- **Manifest scaling.** The manifest lists every tile with its height range. At national scale
  (about 120 000 base tiles at 10 m) it would be several MB, so it should be split per root tile
  or the height ranges should move into the tile data.
- **Land-cover boundaries are soft.** Colours are blended per vertex (10 m apart at best), so
  boundaries between materials blur over about 10–20 m; the detail texture adds texture but not
  sharper edges. The detail mapping is planar, so patterns stretch on cliffs.
- **Not measured on integrated graphics.** The design targets them, and the GPU cost on a mid-range
  discrete card is about 2 ms per frame, but this needs measuring on real laptops (F3 overlay,
  `npm run perf`).
- **Rapier bundle.** The compat build embeds its WebAssembly as base64 (1.7 MB gzipped, loaded
  lazily). The plain build with a separate `.wasm` file would be smaller and compile while
  streaming.
- **No floating origin yet.** It is not needed within 20 km. The architecture is ready for it (see
  [architecture.md](architecture.md#coordinate-systems)).
- **The DEM is a 2012 surface model.** In towns it holds roofs and tree crowns and misses newer
  roads: measured against Reykjavík's 2023 lidar, half the ground is over 1 m too high. A
  bare-ground step now removes buildings and woods (over 3 m too high: 6.9% → 2.3% in `sw`); road
  profiles and licensed lidar ground are next. See
  [research/terrain-truth-and-imagery.md](research/terrain-truth-and-imagery.md).
- **Water beds are estimated** from the distance to the shore (at most 4 m deep; the sea shelf
  falls to −20 m). Falls are as steep as the 10 m DEM shows them (a 30 m drop spreads over two
  or three cells), and falls on streams the land cover does not map as water are not drawn.
- **No tunnels.** Bridges are drawn and solid, but tunnels (Hvalfjarðargöng is outside the
  current regions) are not handled yet. Bridge structures are generic by type: no individual
  models, and no footbridges.
- **Road gaps:**
  - OpenStreetMap streets skip tunnels, and a street that leaves a public road along
    a stretch it shared with it is cut there (so each road is drawn once).
  - Ribbons are drawn only up to about 3–5 km away (`?roadlod=`).
  - Junctions are overlapping ribbons: sidewalks open and markings stop there, but there is no
    junction geometry (no islands, turn lanes or stop lines).
  - Bends tighter than half the road width get a small gap on their inside.
- **Simple vehicle.** There is one arcade car with no damage, sound or gears. The chassis can still
  catch on very steep, rough slopes; press F to right it.
- **Nodata.** Large nodata areas (the sea) are filled with a shelf down to −20 m until bathymetry
  is added.
- **Headless test runs** report vsync-capped FPS, so judge headroom from the CPU and GPU ms
  figures.

## Next steps (roughly in order)

The current focus is a **Hengill vertical slice** of a good-looking, still light game with land
cover and roads, following [research/land-cover-roads-and-look.md](research/land-cover-roads-and-look.md):

- [x] Land-cover layer in the pipeline (habitat map → materials) and compressed format-2 tiles.
- [x] Material colouring in the tile worker (summer palette).
- [x] Atmosphere: height fog, sun-tinted fog, sky with a sun glow, tone mapping.
- [x] Detail textures: one small procedural texture with four patterns, two layers with
      anti-tiling, faded with distance.
- [x] Roads from Vegagerðin (public roads and the register of roads in nature): corridors
      flattened into the DEM, ribbon meshes with procedural markings, surface-dependent grip.
- [x] OpenStreetMap town streets as a supplement (ODbL accepted), with the capital area.
- [x] Lakes, rivers and the sea as water surfaces over carved beds, from the habitat classes.

The look beyond the slice (night lights, facades, road wear and furniture, bridges, sky and life,
within a measured GPU budget) is planned in [research/look-and-atmosphere.md](research/look-and-atmosphere.md).
Step 1, the night city (lit windows, sodium street lamps from OSM, headlights), step 2,
facades and town ground (cladding, shop fronts, greenhouses; OSM lawns, car parks and yards), and
step 3, road junctions, wear and furniture (edge posts with reflectors, Vegagerðin's guard rails
as solid barriers), and step 4, bridges (OSM spans and Vegagerðin's register; carved ground,
solid decks, structures by type), are done. Snow poles on highland roads and road signs can follow later.

After the slice (a detailed, researched plan with milestones and open questions is in
[research/next-steps-plan.md](research/next-steps-plan.md)):

1. **Measure on target hardware.** Profile on laptops with integrated GPUs, then tune the defaults
   (`lod`, `view`, `dpr`). Consider automatic quality scaling driven by the GPU timer.
2. **Seasons.** Further palettes alongside the summer one.
3. **Larger areas.** Run the pipeline over a block of regions, or over the whole country, with a
   manifest per root tile and lazy loading of root manifests. Then add a floating origin
   (re-centre every few km).
4. **Bathymetry.** Merge a seabed DEM (for example EMODnet or Icelandic survey data) with ÍslandsDEM
   in the pipeline, in place of the estimated beds and shelf. The tile format, the water surfaces
   and the underwater tint already handle any depth.
5. **Exploration features.** Place names (Náttúrufræðistofnun publishes open place-name data), a
   minimap, a compass, and teleporting by clicking on a map.
6. **Higher resolution near the player.** The 2 m ÍslandsDEM as an extra pyramid level, loaded only
   for the area around the vehicle.
7. **Gameplay polish.** Low-poly instanced trees in woodland areas, more vehicles, engine sound,
   tyre marks, and gamepad and touch input.

## Out of scope for now

Boats and submarines, traffic, multiplayer, accounts, missions, detailed vehicle models,
realistic vehicle physics, buildings, weather, mobile controls, satellite imagery, real-time
shadows, post-processing passes and national high-resolution processing.
