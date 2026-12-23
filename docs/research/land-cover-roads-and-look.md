# Research: land cover, roads and visual style

Status: research for the next development phase (December 2026). All figures marked
"Hengill" were measured on the live data services for the current 20 × 20 km Hengill region.

## Summary of recommendations

| Topic | Recommendation |
| --- | --- |
| Land cover | **Vistgerðakort Íslands** (Náttúrufræðistofnun's habitat-type map), 3rd edition 2024: a 5 m raster with 73 classes, CC BY 4.0. Group the classes into about 12 visual materials. |
| Water | Habitat classes V1 (lakes) and V2 (rivers), plus IS 50V hydrography outlines where sharper edges are needed. |
| Roads | **Vegagerðin's road network** (`vegakerfi_ist120_2024_1`) for public roads, plus Vegagerðin's **register of roads in nature** (`vegirinatturuislands_2022_1`) for tracks and F-roads. Both are official and free, and the road network is 3D. OpenStreetMap only as a later, optional layer for town streets. |
| Look | A stylised palette per material, blended per vertex, with a few small shared greyscale detail textures (hex-tiled to hide repetition). Roads as separate ribbon meshes with procedural markings. Better atmosphere with cheap shader changes, no post-processing. |
| Download budget | Land cover adds about 3–5 kB per tile. Textures total under 1 MB. The first view should be playable within about 3 seconds on a normal connection. |

## 1. Land cover

### Sources compared

| Dataset | Publisher | Form | Detail | Licence | Hengill |
| --- | --- | --- | --- | --- | --- |
| **Vistgerðakort, 3rd ed. (`ni_vg25r_3utg`)** | Náttúrufræðistofnun | Raster, 5 m, uint8, EPSG:3057, whole country (102 928 × 72 798 px) | 73 classes (habitats, glaciers, water, built-up land); accuracy equivalent to 1:25 000 | CC BY 4.0 (stated in its metadata) | **49 classes** present. A 10 m class grid compresses to 0.86 MB for the whole region. |
| Vistgerðir, vector (`vistgerdir:v_vg25v_fl_land`) | Náttúrufræðistofnun | Polygons | Only a subset (geothermal habitats in Hengill) | CC BY 4.0 | 56 polygons, not usable as the main source |
| IS 50V Yfirborð (`IS_50V:yfirbord_flakar`) | Náttúrufræðistofnun | Polygons, 1:50 000 | A few broad feature classes | CC BY 4.0 | 24 large polygons, 4 classes |
| IS 50V Vatnafar (`IS_50V:vatnafar_flakar`) | Náttúrufræðistofnun | Polygons | Lakes, rivers, glaciers | CC BY 4.0 | 31 polygons |
| Post-glacial lava (`ni:ni_n50v_..._hraun_nutima_fl`) | Náttúrufræðistofnun | Polygons | Named lava flows with age and source volcano | CC BY 4.0 (open-data policy) | 13 flows (e.g. Hellisheiðarhraun, Kristnitökuhraun) |
| CORINE 2018 (`CORINE:clc18_is`) | Náttúrufræðistofnun / EEA | Polygons, 1:100 000, minimum mapping unit 25 ha | 18 classes in Hengill | Open | 112 polygons, too coarse for a driving view |
| OpenStreetMap land use | OSM contributors | Polygons | Uneven coverage in rural Iceland | ODbL | Not needed |

**Choice: the habitat map.** It is the most detailed and best-maintained national dataset, it
describes exactly what you would see from a car, and it covers the whole country in one
consistent raster. Hengill's composition matches reality:

| Share | Class | What it looks like |
| --- | --- | --- |
| 34.5% | L5.3 Hraungambravist | Woolly fringe-moss on lava (grey-green Hellisheiði moss) |
| 11.3% | L6.3 Mosahraunavist | Moss-covered lava |
| 6.3% | L10.8 Lyngmóavist á láglendi | Lowland heather heath |
| 5.5% | L6.4 Lynghraunavist | Heather-covered lava |
| 5.1% | L1.1 Eyðimelavist | Barren gravel plains |
| 3.7% | L3.1 Urðarskriðuvist | Scree |
| 3.3% | L8.9 Starungsmýravist | Sedge bog |
| 2.8% | V1 Vötn | Lakes |
| 2.2% | L14.2 Tún og akurlendi | Hayfields |
| 2.1% | L11 Birkiskógur | Birch woodland |
| 1.0% | L14.1 Þéttbýli | Built-up land |

### Access

- Coverage service (WCS 2.0.1):
  `https://gis.natt.is/geoserver/wcs?service=WCS&version=2.0.1&request=GetCoverage&coverageId=vistgerdir__ni_vg25r_3utg_lzw&format=image/tiff&subset=X(x0,x1)&subset=Y(y0,y1)`
  The axis labels are `X`/`Y`, in EPSG:3057 (ISN93) metres. A 20 km window is a 33 MB GeoTIFF
  that downloads in seconds. For the whole country, request blocks, or ask Náttúrufræðistofnun
  for the GeoTIFF file.
- Legend (value → code, name, official colour): the WMS style,
  `https://gis.natt.is/geoserver/wms?service=WMS&version=1.1.1&request=GetStyles&layers=vistgerdir:ni_vg25r_3utg_lzw`
  (73 entries). Raster value 0 is nodata.
- Metadata: [Habitat types of Iceland: terrestrial 1:25,000](https://gatt.gis.is/geonetwork/srv/ice/catalog.search#/metadata/5c5138ae-b21c-4288-832f-e1c1d0733f3e).
  Class descriptions: [Fjölrit 54, *Vistgerðir á Íslandi*](http://utgafa.ni.is/fjolrit/Fjolrit_54.pdf).
- Attribution: "Vistgerðakort Íslands, 3. útgáfa © Náttúrufræðistofnun Íslands, CC BY 4.0".

The raster is in ISN93 (EPSG:3057) and our terrain is in ISN2016 (EPSG:8088). The pipeline
reprojects it with nearest-neighbour or mode resampling (classes must not be averaged). The
datum difference is well below the 5 m cell size.

### Proposed material groups

The 73 classes map to a handful of visual materials. The table below is a first draft, to be
checked against the class descriptions while building the Hengill slice. It drives both
rendering and, later, ground grip.

| Material | Habitat classes | Look | Grip |
| --- | --- | --- | --- |
| Gravel / barren | L1.1–L1.4, L2.1 | Pale grey-beige, fine grain | Loose |
| Sand / pumice | L1.5, L7.1, L4.2 | Light, smooth | Very loose |
| Moss on lava | L5.x, L6.3, L6.2 | Grey-green, soft lumps | Medium |
| Barren lava | L6.1 | Dark grey-brown, rough | Medium |
| Heath | L6.4, L10.x | Olive and brown, speckled | Good |
| Grassland | L9.x, L7.3–L7.4 | Fresh green | Good |
| Hayfield / farmland | L14.2, L14.5 | Bright green, mowing stripes | Good |
| Bog / wetland | L8.x, L7.5–L7.6 | Yellow-green and ochre, darker | Soft |
| Woodland | L11, L14.3, L10.10 | Dark green (later: instanced trees) | Good |
| Lupine | L14.4, L14.6 | Purple-green (seasonal accent) | Good |
| Scree / rock | L3.x, plus any steep slope | Dark grey | Medium |
| River plains | L4.1 | Grey braided gravel | Loose |
| Geothermal | L12.x | Ochre, red and white | Medium |
| Glacier / snow | L13.1 | White-blue | Icy |
| Built-up | L14.1 | Neutral grey | Good |
| Water | V1, V2, F, FX1.1 | Rendered as water surfaces (see below) | — |

**Lakes:** the class tells us where the water is. The pipeline can derive each lake's surface
height from the DEM (the lidar surface is flat on water) and emit simple water polygons, which
fixes the current flat-green-lake limitation.

## 2. Roads

### Sources compared

| Dataset | Content | Geometry | Key attributes | Licence | Hengill |
| --- | --- | --- | --- | --- | --- |
| **Vegagerðin `vegakerfi_ist120_2024_1`** | The public road network (national and other public roads) | 3D lines, stated accuracy 0.5 m, vertex every ~18 m | Road number (`VEGNR`), name, class (`VEGFLOKKUN`), road type (`VEGTEGUND`), surface (`SLITLAG`), one-way (`AKSTURSSTEFNA`). Width (`BREIDD`) and speed (`HRADI`) exist but are empty here. | Free WFS service; metadata says "No Conditions Apply", no fees | 72 sections, 147 km (Route 1, 39 Þrengslavegur, 435 Nesjavallaleið …) |
| **Vegagerðin `vegirinatturuislands_2022_1`** | The official register of roads in nature (tracks open to motor traffic, under the Nature Conservation Act) | Lines with Z = 0 (2D in practice); a vertex about every 13 m | Track type (`VEGTEGUND` F0/F1/F3), surface, opening dates, notes such as "permission required" | Same service | 45 tracks, 90 km |
| IS 50V Samgöngur (also on Vegagerðin's server as `samgongurisv50`) | 1:50 000 transport layer | 2D lines | Road type, surface | CC BY 4.0 | Older and less precise than `vegakerfi` |
| OpenStreetMap | Everything mapped by volunteers | 2D lines, varying accuracy | `highway`, `surface` (70% tagged in Hengill), names | **ODbL** (share-alike for derived data) | 800 km: 254 km tracks, 161 km paths, 74 km service roads, 26 km residential streets |

Endpoint: `https://gagnaveita.vegagerdin.is/geoserver/gis/ows` (WFS 1.1.0, GeoJSON output,
native CRS EPSG:3057; a bbox in EPSG:4326 must be given as lon,lat). There are 5 541 road
sections and 3 415 tracks nationally, a few MB in total.

The surface codes seen are 10 (Route 1, so presumably paved), 21 (presumably gravel) and 20
(tracks). Confirm them, and the A–D road types, in Vegagerðin's data description before relying
on them.

**Choice: official Vegagerðin data first.** It is authoritative and precise. The public road network is
already 3D, which helps when shaping the terrain to the road; tracks take their heights from
the DEM. Together the two layers cover all public roads plus the legal F-road and
track network, which is exactly the network an Iceland driving game needs. It also avoids
share-alike obligations.

**OpenStreetMap is better for town streets and private service roads.** It would mainly add
streets in Hveragerði and access roads. Add it later as a separate, optional layer: keep
official roads where both exist, and take OSM ways only where no official road lies within
about 15 m. If we do, the derived road data must be published under ODbL with "©
OpenStreetMap contributors". That obligation covers the data, not the game code.

### How roads fit the engine

- **Pipeline:** fetch per region, reproject to EPSG:8088, simplify, and assign a width per road
  class (where `BREIDD` is empty).
- **Terrain:** flatten and smooth a corridor along each road in the elevation grid, using the
  road's own 3D line to guide it. The rendered terrain, the sampler and the physics then stay one
  surface (our existing invariant). The car drives on the heightfield, so roads need no extra
  colliders.
- **Rendering:** ribbon meshes per tile, draped on the terrain at about 2–5 m intervals and
  slightly lifted (polygon offset). Lane markings and edges are drawn procedurally in the
  shader, so no road textures need downloading. Grip comes from the surface code.
- **Data per tile:** a small binary file of polylines with attributes, streamed with the height
  tiles for nearby levels only.

## 3. Visual style: beautiful but light

### What we can learn from Slow Roads

From the developer's [web.dev case study](https://web.dev/case-studies/slow-roads):

- Simple geometry, with detail from "custom shaders combining multiple textures", meaning a few
  small textures reused cleverly. The case study suggests stochastic texturing to get more
  detail out of small textures.
- Small downloads: most content is generated on the device, and converting images to WebP halved
  the bundle. The first scene appears in about 3 seconds on average, and over 97% of players load
  in under 10 seconds.
- Heavy work is spread over frames, memory in the game loop is pre-allocated, and geometry
  buffers are pooled.
- High detail only near the player, with low-resolution distant terrain, plus user-selectable
  view distance and detail settings.
- Only 52% of its players get above 55 FPS. Low-end hardware is common, so presets and an
  automatic quality hint matter.

These are things to learn from, not a look to copy. Our identity comes from the real Icelandic
landscape: its colours, lava, moss and light.

### Proposed approach

1. **Materials per vertex, not textures per tile.** The pipeline stores one byte per terrain
   sample: the dominant material group at that level (area-majority from the 5 m raster). The
   tile worker turns a 3×3 neighbourhood into smooth blend weights for up to four materials per
   vertex. Cost: about 17 kB per tile raw (about 3–5 kB compressed), no per-tile textures, and
   distant levels get correct area-averaged materials with no aliasing.
2. **A stylised palette.** Each material has two or three hand-tuned colours (base, variation and
   dry/wet tint), starting from the official legend colours but muted towards a cohesive look.
   Slope (rock), curvature (gullies and ridges) and macro noise stay as they are now.
3. **Small shared detail textures.** Four to six greyscale detail maps (moss clumps, gravel grain,
   lava roughness, grass streaks, sand ripples, rock) packed into one texture array, 512² each,
   compressed as KTX2/Basis or WebP. That is about 0.3–0.8 MB in total, loaded after the first
   frame. Repetition is hidden with **hex tiling** (Mikkelsen, "Practical Real-Time Hex-Tiling",
   JCGT 2022) or texture bombing, and the detail fades out with distance, where the palette and
   lighting carry the image. Sources: CC0 libraries such as [ambientCG](https://ambientcg.com) and
   [Poly Haven](https://polyhaven.com/license), converted to greyscale detail.
4. **Atmosphere without post-processing:**
   - height-based fog that is thicker in valleys;
   - fog tinted by the sun direction (warm towards the sun, cool away from it);
   - a sky gradient with a soft sun glow;
   - ACES or AgX tone mapping, which is a renderer setting applied in the material shader and
     costs nothing extra.
   - The low Icelandic sun is an asset: long, soft light across moss and lava.
5. **Water:**
   - lakes and rivers from the data at their real surface heights;
   - the sea as now;
   - a simple shader with a fresnel tint, sky reflection colour and gentle normal ripples.
   - No reflections or refraction.
6. **Vegetation, later and cheaply:** instanced low-poly birch and conifer clumps placed by the
   woodland classes, only near the camera.
7. **Quality presets:** low, medium and high, combining view distance, LOD factor, pixel ratio and
   detail textures on or off, with an automatic suggestion from the GPU timer we already have.

### Budgets

| Item | Target |
| --- | --- |
| Initial JS | ≤ 250 kB gzipped (now about 200 kB) |
| Textures | ≤ 1 MB total, after the first frame |
| Per-tile data | Heights about 20 kB compressed + land cover 3–5 kB + roads about 1–10 kB |
| First playable view | About 3 s on 20 Mbit/s, under 10 s on slow connections |
| GPU, mid-range discrete | ≤ 4 ms per frame at 1080p (now about 2 ms) |
| GPU, integrated | Keep 60 FPS on the medium preset (still to be measured) |

Rapier (1.7 MB gzipped) is now the largest download. It loads in parallel, but switching to the
non-compat build with a separate `.wasm` file is worth testing.

## 4. Suggested next implementation steps

1. Pipeline: add the land-cover layer for Hengill (WCS fetch, reproject, material grouping, one
   byte per sample per level), plus the legend and material table. *Done (December 2026): the
   material layer is packed into the same gzip tile file as the heights (format 2), see
   [terrain-pipeline.md](../terrain-pipeline.md).*
2. Renderer: material blending per vertex with the stylised palette (*done*); then the atmosphere and
   tone-mapping pass; then the detail texture array with hex tiling, measuring GPU cost at each
   step.
3. Roads: fetch both Vegagerðin layers for Hengill, flatten the corridors in the DEM, and add road
   ribbons, procedural markings and surface-dependent grip. *Done (December 2026), see
   [terrain-pipeline.md](../terrain-pipeline.md#1c-roads-vegagerðin) and
   [architecture.md](../architecture.md#rendering).*
4. Water polygons for lakes from the habitat classes.
5. Re-measure the load-time and GPU budgets, then decide on OSM streets and on the national
   rollout.

## Open questions

- ~~**OSM:** is ODbL share-alike acceptable?~~ Yes (decided December 2026).
- ~~**Vegagerðin codes and terms.**~~ Confirmed: see the code list in
  [terrain-pipeline.md](../terrain-pipeline.md#1c-roads-vegagerðin). The data is CC BY 4.0; the
  credit names Vegagerðin, the datasets and the download date.
- ~~**Season and mood.**~~ A summer palette for now; seasons may come later.
