# Graphics plan: rugged ground without heavy downloads

Status: 5a–5c implemented 2026-12-23 (see PROGRESS.md, task 5); 5d not done. Decided 2026-12-23 (overnight session). Approach (c), the hybrid, with the order and
budget below. Owner of the vision: the project owner; "performance wins" over realism.

## The problem, measured

- The elevation model is ÍslandsDEM v1.0 at **10 m** (the finest grid on the public download
  server, `ftp.lmi.is/gisdata/raster/`, which lists 10, 20 and 50 m). Anything smaller than about
  20 m, such as lava ridges, collapsed lava tubes, pressure ridges, boulders, hummocks and
  roadside ditches, is averaged away. That is why lava fields look like smooth green hills.
- The land is mostly lava. Share of each land-cover class in the base tiles
  (Vistgerðakort, 18 classes in our mapping):

  | Region | moss (moss heath, mostly on lava) | heath | gravel | rock | lava (bare) | grass/farmland | woodland |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | Hengill | 47 % | 18 % | 9 % | 6 % | 0.5 % | 7 % | 4 % |
  | Reykjanes | 49 % | 20 % | 10 % | 4 % | 6 % | 1 % | 0.4 % |

- The look today: one colour per 10 m sample from the land-cover class, blended by slope and
  altitude, plus one 245 kB detail texture whose four greyscale patterns change only the
  *brightness* near the camera. There is no lighting detail (normals come from the 10 m mesh)
  and no geometry below 10 m, so ground reads as flat paint at driving height.

## Options compared

(a) **Downloaded map tiles.** Either what we have now (land-cover colour per sample) or aerial
or satellite imagery draped on the terrain. The open imagery that covers all of Iceland is
Sentinel-2, with 10 m pixels. The sharper Icelandic orthophotos are commercial (Loftmyndir) and
need a licence. One 10 m pixel is one blurry colour per car length, with baked-in shadows,
snow, clouds and season.

(b) **Fully generated.** Colours and detail are invented from height, slope and noise only,
ignoring the land-cover map.

(c) **Hybrid.** Real heights and the real land-cover class (both already downloaded, about
3 bytes per 10 m sample) say *what* is where. The device generates the small detail (surface
texture and lighting, rocks, lava blocks, trees) deterministically from world coordinates, so
the same place always looks the same.

| Criterion | (a) land cover only (now) | (a) imagery | (b) generated | (c) hybrid |
| --- | --- | --- | --- | --- |
| Realism near the car | low (flat paint) | low: blurry at 10 m, baked shadows | medium: rich, but the *wrong* vegetation in the wrong places | **high**: right class everywhere, detail where you look |
| Realism at a distance | medium | **high** (true colour) | low | medium to high |
| Download, Iceland | ~same as heights | +0.5–1 GB (Sentinel RGB, ~5–10 kB/km²) | none | **+≤ 0.3 MB once** (shared textures, meshes in code) |
| GPU cost | lowest | one texture fetch, high memory traffic | medium | medium; every part has a cheaper tier |
| Memory | low | +4 bytes/px per tile (≈ 50–100 MB in view) | low | low (+≤ 20 MB) |
| Hosting cost | baseline | 2–3× baseline bytes per player | baseline | **baseline** |
| Mobile | good | poor (memory) | good | good on Low |
| Effort | done | medium (pipeline, licence, colour matching) | medium | medium to high |
| Fits project rules | yes | **no** (AGENTS.md: no per-tile imagery) | **no** (no fictional terrain) | yes |

**Verdict: the owner's guess (c) is right.** The evidence also argues against two variants:

- **Do not add imagery for colour at a distance.** It costs about as much to host as the heights
  and is illegible where the player looks. The land-cover palette with haze gives better
  distance colour at no cost.
- **Do not refine the mesh with generated sub-10 m displacement (yet).** It would be the most
  convincing way to make lava rugged. But it needs a finer mesh *and* a finer physics
  heightfield near the car, in step (one surface; see AGENTS.md). Ditches and road edges
  must stay where the pipeline flattened them. Rocks and lava blocks get most of the visual
  gain at a fraction of the risk, so displacement is step 5d, only if the budget allows.
- If a 2 m ÍslandsDEM can be obtained (not on the open server; to confirm with
  Náttúrufræðistofnun), *real* near-field detail would beat generated displacement. It is
  not part of this plan.

## Choosing the surface type

The land-cover class is the base and is never replaced, only refined. These rules are applied
per vertex in the tile worker; they already exist in part as slope and elevation blends.

| Input | Rule |
| --- | --- |
| Class | moss, lava, rock, gravel, sand, heath, grass, farmland, wetland, woodland, glacier, water and others select the material, its colour pair and detail weights (`config.ts`). |
| Slope | > 30° makes the ground rocky (scree), whatever the class; 20–30° blends. Steep slopes get no trees and fewer rocks, and those they get are on the downhill side. |
| Altitude | Above the snowline (region JSON; summer ~1000 m in the south-west), snow patches on north-facing slopes, then full snow. Moss thins with height. |
| Aspect | North faces slightly darker and wetter. |
| Roads | Roads and their verges are kept clear of scatter (distance to the road segment > half width + margin). The verge is gravel, as today. |
| Water | Shore and riverbed classes get rounded stones, not lava blocks. |

Lava in the "moss" class (moss heath on lava) gets moss-covered lava blocks. Bare "lava" and
"rock" get dark, sharp blocks and denser scatter.

## Seeded generation

- All randomness comes from an integer hash (PCG-style) of **projected world coordinates** on a
  fixed grid (for example one candidate per 6 m cell). It never comes from scene coordinates
  (the floating origin moves them), tile keys, load order or `Math.random`.
- The same place therefore always gets the same rocks, at every level of detail and on every
  visit, and physics and visuals agree, because both ask the same function.
- Density per class and slope comes from `config.ts`. The worker generates candidates per base
  tile, rejects those on roads, water or steep slopes, and returns instance matrices. Instances
  are placed on the *sampled surface* (`sampleGrid`, the same triangles as physics), half
  buried, and tilted to the local slope.

## What gets built, in order (task 5)

1. **5a Ground materials and small roughness.** Per-material *normal* detail from the existing
   detail texture (derivatives of its patterns), not only brightness. Lava and rock get crisp
   crags, moss soft clumps, gravel grain. This is the cheapest large win: two texture reads,
   which already happen, and no download.
2. **5b Rocks and lava formations.** A handful of rock meshes generated in code (seeded,
   noise-deformed icosahedra, 20–80 triangles each, flat-shaded) drawn with `InstancedMesh`.
   That is one draw call per mesh type and LOD band. Big blocks (≥ 0.5 m high) near the car get
   Rapier colliders, so solid-looking rocks are solid. Small stones get none; they are low
   enough for the suspension to roll over, and the physics bumps them visually only.
3. **5c Sparse trees.** Birch and willow scrub only in the woodland class (and a little in
   heath at low altitude), never on lava or above about 400 m. Low-poly instanced, with a
   cross-quad billboard far away, clamped density.
4. **5d (optional) Near-field displacement** with a matching finer collider, if 5a–5c leave
   budget.

## Performance budget

Target: 60 FPS on integrated laptop GPUs (Intel Iris Xe class) at 1080p on Medium. Measured
proxy: the RX 580 desktop used for the baseline is ~3–4× faster than the target, so **the
additions may cost at most ~0.6 ms GPU per frame there** (≈ 2 ms on the target), with the
baseline at 1.85 ms.

| Resource | Baseline | Budget for all of task 5 (High) | Medium | Low |
| --- | --- | --- | --- | --- |
| GPU per frame (RX 580) | 1.85 ms | +0.6 ms | +0.4 ms | +0.1 ms |
| Draw calls | 63 | +12 | +8 | +3 |
| Triangles | 1.32 M | +400 k | +200 k | +50 k |
| Download | 9.1 MB route | +0.3 MB (shared detail textures ≤ 1 MB total) | same | same |
| JS heap / GPU memory | 16 / 46 MB | +10 / +20 MB | | |
| Worker time per base tile | n/a | ≤ 3 ms | | |
| Extra colliders near car | 0 | ≤ 150 static | ≤ 100 | ≤ 50 |

Quality settings (menu, saved): **Low** has brightness detail only, rocks only within 60 m and
no trees. **Medium** has normal detail, rocks to 250 m, trees to 400 m. **High** has rocks to
500 m, trees to 900 m and denser small stones. Auto quality steps down as it does now.

## How it is checked

- Before and after screenshots from the fixed viewpoints in `scripts/baseline.mjs` (same route,
  same spots, Low and High), compared with `docs/screenshots/route-baseline-*`.
- `npm run route` figures against the baseline table (GPU ms, draw calls, triangles, heap).
- Tests: scatter is deterministic (same output for the same world cell, independent of tile
  load order and origin), roads are clear, and colliders match the instance transforms.
