# Research: a richer look on a light budget

Status: analysis and plan, 23 December 2026. Nothing here is built yet. It follows
[land-cover-roads-and-look.md](land-cover-roads-and-look.md) and [../GRAPHICS_PLAN.md](../GRAPHICS_PLAN.md),
whose rules still hold: no post-processing passes, no per-tile imagery, no real-time shadow maps,
shared textures ≤ 1 MB in total.

The question: how do we make the game look more sophisticated (textures, generated features,
roads, bridges, atmosphere) while staying at 60 FPS on integrated laptop GPUs?

## 1. Where we stand

| Downtown, day | Downtown, night | Breiðholt |
| --- | --- | --- |
| ![downtown](../screenshots/look-before-downtown.jpg) | ![night](../screenshots/look-before-night.jpg) | ![breidholt](../screenshots/look-before-breidholt.jpg) |

What reads as cheap, in order of how much it hurts:

1. **Night is empty.** No lit windows, street lamps or headlights: Reykjavík at night is a dark-blue
   void. Iceland is dark for much of the year, and the game now starts in the city.
2. **Surfaces are flat paint.** Buildings are one colour per wall with dark window squares. The town
   ground is one drab grey-beige (lawns, car parks and yards look alike). Asphalt is one even grey.
3. **Roads look like CAD ribbons.** Their width never varies; there is no wear, no patching, no
   camber, and no junction geometry (sidewalks and centre lines run straight through crossings).
   Edges cut hard into the verge. There is no roadside furniture.
4. **No bridges.** The DEM is bare earth, so a road over a river or an interchange dips into it.
5. **Nothing moves and nothing is lit.** No clouds in a clear sky, no steam at geothermal areas, no
   animals, no birds.

Measured cost today (RX 580, 1280 × 720, High; `npm run perf` and the city checks):
GPU 0.7–2.1 ms in the countryside, about 2.5 ms in the city; CPU about 2 ms.

## 2. Syndarvík (syndarvik.is), for comparison

A GTA-style model of the capital area in Three.js, played on 23 December 2026:

- **Heavy.** 113 s to load on a fast connection and about 55 MB downloaded: KTX2 diffuse and
  normal maps per material (plaster, corrugated iron, timber, concrete, metal and flat roofs,
  asphalt), 0.3–1.3 MB each.
- **What works:** hand-placed street furniture (benches, lamps), shop fronts with signs, lit
  windows at night, paving textures on sidewalks, pedestrians. Downtown is recognisable.
- **What does not:** away from the lit centre it is dark and muddy, and at night the walls look
  flat despite the normal maps. It covers the capital area only.

Lesson: material variety, lights and street furniture carry the look. We can get most of it
**without downloading textures**, because our facades, roads and ground are shaded procedurally
and our data already places the objects.

## 3. What GTA San Andreas did

San Andreas (2004) ran a whole state on a PlayStation 2 (32 MB RAM, 4 MB VRAM). Its atmosphere
came from cheap tricks, most of which map directly onto our constraints:

| San Andreas | What it does | Our equivalent |
| --- | --- | --- |
| **Time cycle** (`timecyc.dat`) | A few keyframes per day for each weather type: ambient and sun colour, sky gradient, fog distance and colour, a colour filter. Interpolated every frame. | We have a physically based sun and sky (`SkyController`). Add an artistic **grade per hour and weather** (tint, saturation, contrast), applied in the shared haze chunk every material already gets. No extra pass. |
| **Night vertex colours** | Each building has day and night vertex colours (lit windows, glow), blended by time. | Our windows are already a shader pattern: give each window a hashed "lit tonight" state and a warm colour, faded in at dusk. |
| **Coronas** | Additive glow sprites at every lamp, traffic light and car light, visible far away. They stand in for bloom. | One instanced billboard mesh with additive blending, faded by distance and daylight. |
| **Procedural objects** (`procobj.dat`) | Small objects scattered by surface type near the camera. | Our `GroundScatter` (rocks, trees). Extend it to more kinds. |
| **Blob and static shadows** | Projected shadow textures under cars, poles and trees; no shadow maps. | Dark soft quads under trees and poles; contact darkening at building bases. |
| **Fog hides the draw distance** | Strong, coloured distance fog, LOD silhouettes behind it. | Our haze already does this. |
| **Life** | Pedestrians, traffic, birds, weather. | Traffic and pedestrians are out of scope. Cheaper Icelandic life: sheep, horses, birds, steam. |

The main lesson: **light and colour change over the day, and lights are everywhere at night.**
That is mostly shader work on surfaces we already draw.

## 4. Budget and method ("the edge of good performance")

**Budget.** An Intel Iris Xe has roughly a third of the RX 580's raw throughput. To keep 60 FPS there with room for
the CPU and the browser, the **High preset gets at most 4 ms of GPU time on the RX 580 at
1280 × 720** (we use about 2.5 ms in the city today, so about 1.5 ms is left to spend). Medium
gets ≤ 3 ms and Low ≤ 1.5 ms. Draw calls stay under about 250 and the CPU under 4 ms per frame.

**Method, for every change:**

1. Before/after shots from fixed spots (`scripts/views.mjs`, extended with city spots and a
   night time) and `npm run perf`, plus a city route. Record the numbers in the commit message.
2. Each feature has a config switch and a quality tier, so Low can drop it. Detail is near-only
   where it can be (fade with distance, as the rocks do).
3. Prefer, in this order: shader math on surfaces we already draw → instanced meshes from data
   we already have → new data in the pipeline → small shared textures. Never per-tile imagery.
4. If a feature pushes past the budget, make it cheaper or put it on a higher tier before moving on.

## 5. Proposals

Costs are estimates for the RX 580 at 1280 × 720, to be measured. "Data" says where placement
comes from.

### 5.1 Night and light (highest value)

| Feature | How | Data | Cost |
| --- | --- | --- | --- |
| Lit windows | In the building shader: each window gets a hash; a share are lit (more in the evening, fewer after midnight), in warm white to orange, some with a curtain gradient. Faded in by the sky's darkness. | existing | ~0 (a few ALU ops on building pixels) |
| Street lamps | Instanced poles and heads at the **real lamp positions**: 36,494 `highway=street_lamp` nodes in OSM for our region. Where none are mapped, generate them along streets every ~35 m. | OSM (ODbL, already credited) | 1–2 draw calls; ~0.1 ms |
| Coronas | One additive billboard per lamp, traffic light (615 mapped) and lit window cluster, faded by distance and daylight. | as above | ~0.2 ms at night, 0 by day |
| Light on the road | Pools of light under lamps in the road and terrain shaders. Lamps are sorted into a small texture per area; each fragment reads the few nearest, or uses distance along the road ribbon to lamps spaced along it. | as above | ~0.2 ms (night only) |
| Headlights | A fake spotlight (position, direction, cone) as a uniform in the terrain, road, building and scatter shaders; tail-light glow on the car. | none | ~0.1 ms |

### 5.2 Surfaces and textures (city first)

| Feature | How | Cost |
| --- | --- | --- |
| Facade materials | Procedural in the building shader, chosen per building (kind, size, a hash): **corrugated iron** (bárujárn; a sine-wave normal across the wall, the most Icelandic material there is), rendered plaster with fine noise, concrete with panel joints, timber cladding. White window frames and sills; a darker plinth. | ~0.1 ms |
| Roofs | Corrugated iron roofs in the classic palette (red, green, dark blue, grey), ridges down the slope; flat roofs with gravel noise and parapets. | ~0 |
| Ground floors | Shop fronts (big glass, lit at night) on commercial and mixed buildings along main streets. | ~0 |
| Contact shading | Walls darken near the ground (vertex attribute), and a soft dark skirt around each footprint, merged into the building cell. | 1 draw per cell |
| Town ground | Split the urban class into lawn (green), paved yards and car parks (asphalt grey) and gravel, from OSM land-use polygons rasterised in the pipeline at 5 m. Gardens near houses become green. | pipeline only |
| Terrain micro-relief | Light the existing detail texture as a height map (normal from screen-space derivatives), so the ground shows relief that responds to the sun. Near the camera only. | ~0.2 ms; the terrain covers most pixels, so measure first |
| Sky visibility (AO) | Darken gullies, valleys and the foot of slopes from horizon angles computed in the tile worker (the sun-shadow code already sweeps horizons). | worker CPU only |

When the architectural drawings arrive, they can feed the same facade parameters (storeys,
window layout, cladding, roof type and colour, heights) per building, so this work is not wasted.

### 5.3 Roads that feel built

| Feature | How | Cost |
| --- | --- | --- |
| Wear and age | In the road shader: darker wheel tracks, lighter centre, crack and patch noise, tar lines, faded markings; asphalt colour varies per road (new black vs old grey). | ~0.05 ms |
| Edge variation | Break the ribbon edge with noise (crumbled asphalt edge, gravel spill), and a softer verge. | ~0 |
| Sheen | A low specular lobe on asphalt, strong at low sun and when wet (the "evening glare" look). | ~0 |
| Junctions | The pipeline finds junction nodes; ribbons end their markings and sidewalks there; a junction patch (convex asphalt polygon with corner radii) fills the crossing. Real crossings, give-way lines and pedestrian crossings come later (Vegagerðin publishes marking lines, `yfirbordsmerki_linur`). | pipeline + 1 draw per tile |
| Road furniture | Instanced along rural roads: **yellow-black edge posts** (vegstikur) every 50 m, with reflectors that catch the headlights; **guard rails** from Vegagerðin's guard-rail register (`vegrid_2024_1`: 538 segments in our region, with side and type); speed and place-name signs at town entries (we have the place names); snow poles in winter. | 2–4 draw calls |

### 5.4 Bridges

Vegagerðin publishes a **bridge register** (`bru_bryr_2024_1`, on the same service as the road data):
246 bridges in our region, each with road number, chainage (`STOD`), length, deck and total
width, year, and construction type (concrete or steel, girder, arch). OSM tags about 300 more
road bridge ways (streets, interchanges, ramps) with `bridge=yes` and `layer`.

1. **Pipeline:** find each bridge's span on its road line (road number + chainage, or the OSM
   way). Do not flatten the corridor across the span; instead give the road a straight or gently
   curved deck profile between the two abutments (from the Vegagerðin 3D line, which is surveyed
   on the deck). Write spans per tile.
2. **Game:** build deck, railings and piers from the span (box deck, parapets, piers down to the
   DEM every ~20–30 m; concrete or steel styles), merged per tile. The road ribbon on a span uses
   the deck profile instead of the terrain. A Rapier collider for the deck.
3. **Keep in step:** water depth (a car on a bridge is not in the river), surfaces, the HUD
   height, scatter (nothing on the deck), the minimap and placement.

Grade-separated interchanges in Reykjavík need the OSM layer order. The lower road keeps the DEM
and the upper one becomes a span. Tunnels (Vegagerðin `jardgong_2024_1`) come later.

### 5.5 Landscape features and life

| Feature | Data | Notes |
| --- | --- | --- |
| Power lines and pylons | OSM: 51 lines, 2,048 towers | Instanced pylons and sagging wires. They give the Hellisheiði skyline structure. |
| Geothermal pipelines | OSM: 519 `man_made=pipeline` | Instanced pipe segments with expansion bends: the Hellisheiði plant. |
| Steam | Geothermal land cover; plants | Soft billboards rising and fading (Hengill, Reykjadalur, Geysir later). Limited count. |
| Fences | Farmland edges near roads | Instanced posts with thin wire. |
| Hay bales | Farmland near farms, summer to autumn | White wrapped bales: very Icelandic, a few hundred instances. |
| Sheep and horses | Grass, heath and farmland near farms | Tiny instanced low-poly animals with a vertex-shader idle (grazing, tail). Sheep roam the hills in summer, horses stay in paddocks. |
| Lupine and grass tufts | Lupine and grass classes, near the camera | Low-poly opaque tufts (no alpha overdraw), within ~60 m. |
| Birds | Coast and lakes | A few flapping gulls and terns; a vertex-shader wing beat. |
| Lighthouses, churches | OSM `man_made=lighthouse` (15 in and around the region), church tags | Styled by tag in the buildings pipeline. |

### 5.6 Sky and air

- **Clouds:** a noise cloud layer in the sky shader (a few octaves, moving with the wind), shaded
  by the sun colour. Iceland's skies are half its look. ~0.1 ms (sky pixels only).
- **Grade per hour and weather** (section 3): tint, saturation and contrast keyframes on top of
  the physical light, for golden evenings, blue winter noons and grey drizzle.
- **Sun glare:** a sun corona and a faint flare when looking into a low sun (billboards).
- **Water:** sun glint and a Fresnel sky tint on the sea and lakes.

## 6. Recommended order

| Step | Content | Why first |
| --- | --- | --- |
| 1. Night city | Lit windows, street lamps at OSM positions, coronas, light pools, headlights | Biggest change for little cost, and the game starts in Reykjavík. |
| 2. Facades and town ground | Procedural cladding and roofs, shop fronts, contact shading, lawns and car parks | Fixes the "grey boxes on grey ground" daytime look. |
| 3. Roads | Wear and edges, sheen, junction cleanup, edge posts and guard rails | The thing you look at most. |
| 4. Bridges | Pipeline spans, decks, colliders, water and placement in step | Larger engineering task, with its own tests. |
| 5. Sky and life | Clouds, grade per hour, steam, power lines, pipelines, animals, hay bales | Atmosphere and identity. |
| 6. Terrain shading | Micro-relief, sky visibility | Must be measured carefully (most pixels). |

Each step: before/after shots and perf numbers in the commit, and a Low-preset fallback.

## 7. Data sources

| Source | Content | Licence | Status |
| --- | --- | --- | --- |
| Vegagerðin `bru_bryr_2024_1` | Bridges (points on road + chainage, length, width, type, year) | Same service as the road data; confirm the licence in its metadata | checked: 246 in region |
| Vegagerðin `vegrid_2024_1` | Guard rails (lines, side, type) | as above | checked: 538 in region |
| Vegagerðin `jardgong_2024_1` | Tunnels | as above | checked |
| Vegagerðin `yfirbordsmerki_linur_2024_1` | Road surface markings (lines) | as above | exists; large, not yet examined |
| OpenStreetMap (Geofabrik extract) | Street lamps (36,494), traffic signals (615), bus stops (1,081), benches (1,268), power towers (2,048) and lines, pipelines (519), road bridges (~300), land use | ODbL (already credited) | counted in the sw region |

## 8. Open questions for the owner

1. **Parked cars** along streets and in car parks would make the city feel lived in (instanced,
   a few shapes and colours). Traffic is out of scope; are static parked cars welcome?
2. **Lamp colour:** Reykjavík has both orange sodium and white LED lamps. Mix by street class,
   or follow OSM `lamp_type` tags where present?
3. **Animals** (sheep, horses): in scope as scenery?
4. Is the **4 ms High-preset GPU budget** (RX 580, 720p) the right edge, or should High be
   allowed to go further for strong machines (an Ultra preset)?
