# Research: when the DEM is wrong (better ground, roads and looks in towns)

Status: analysis, December 2026. Figures marked **measured** were computed for this note from the
live data; *(estimate)* and *(verify)* still need confirming. Effort: **S** ≤ 1 session, **M** 1–2,
**L** 3+.

## The problem in one paragraph

ÍslandsDEM v1.0 is a **surface model, not bare ground**. It was made from ArcticDEM satellite stereo
strips (WorldView and GeoEye, mostly from 2012) at 2 m, then resampled to the 10 m we use. Lidar
went into it only on glaciers. **Measured:** the lidar-dates raster has no lidar sample anywhere in
the capital area. So, in town, the DEM holds:

- roofs, smeared over 10–20 m: the "windswept" ramps up to buildings;
- tree crowns (Öskjuhlíð, Fossvogur, Heiðmörk);
- the ground of 2012, not of today, wherever interchanges or streets have been built since;
- 10 m blur over kerbs, retaining walls and cuttings: the Kópavogsgjá steps, Skeljabrekka.

Our road code then fits roads to a surface that is often not the ground. Each fix we add,
such as corridors, ceilings, deck lengthening and trims, works around the data case by case. The
problems below are in the data, so they need a fix in the data stage.

## 1. How wrong is it? (measured)

Reykjavík publishes contour lines derived from a **2023 airborne lidar survey** (Loftmyndir ehf):

- 91 532 lines at 0.5, 1 and 5 m, with stated accuracy 0.25 m;
- the 2023 survey covers x 354.7–370.1 km, y 400.2–409.9 km (ISN93): Vesturbær to Grafarvogur
  and Árbær;
- service `OpinGognGrunngogn/Haedarlinur` on lukrgatt.reykjavik.is.

The contours run under buildings: around Kringlan they top out at 42.5 m, below the roof. So they
are bare ground, and they make a ground truth for the city. Heights below use their `Z_HIS06`
field (ISH2004; the city's own `Z` is 0.42 m higher).

ÍslandsDEM (10 m, sampled bilinearly as the pipeline does) minus lidar ground, on contour points
in 1 km boxes:

| Area | Median | 90th pct | > 1 m too high | > 3 m too high | > 1 m too low |
| --- | --- | --- | --- | --- | --- |
| Miðborg (centre) | +3.0 | +6.8 | 77% | 50% | 2% |
| Kringlan / Miklabraut | +1.1 | +4.8 | 52% | 24% | 1% |
| Öskjuhlíð (forest) | +1.1 | +5.8 | 52% | 27% | 1% |
| Höfðabakki / Ártúnsbrekka | +0.4 | +2.8 | 32% | 9% | 10% |
| **All seven boxes** | **+0.9** | **+4.7** | **48%** | **21%** | **3%** |

RMSE over all boxes: 2.84 m. Half the ground the player sees in town is more than a metre too
high, and a fifth is more than 3 m too high. The "too low" share at Höfðabakki is ground
built up since 2012: ramps and embankments that are missing from the DEM.

**Vegagerðin's road lines don't help in town.**

- **Measured:** about half of the national road vertices carry a height.
- In the Reykjavík box only 2 517 of 36 334 do.
- In root tile (5, 13), all 1 626 vertices with a height are on road 41 (Reykjanesbraut). There
  they look surveyed: the DEM is 0.65 m below them on median, p10–p90 −1.2…0.0 m.

These heights are useful for rural profiles, not for city streets.

## 2. Ways to get the ground right

### 2a. Better elevation data

| Source | What | Res. / accuracy | Licence | Verdict |
| --- | --- | --- | --- | --- |
| **Reykjavík LUKR contours** (2023 lidar) | Bare ground, Reykjavík only | 0.5–1 m contours, 0.25 m | Free download, but LUKR terms forbid passing data or **derived products** to third parties without an agreement *(verify for the OpinGogn services)* | **Best source for Reykjavík; needs written permission** |
| Loftmyndir ehf lidar (the source of the above) | Probably the whole capital area *(verify)* | Point cloud / DTM | Commercial | Ask for a licence or quote, if the cities can't grant it |
| Kópavogur, Garðabær, Hafnarfjörður, Mosfellsbær | Unknown; their map viewers show contours | – | – | Ask each town |
| ÍslandsDEM 2 m | Same surface model, finer | 2 m | CC BY 4.0 | Sharper roofs and trees: makes the town problem worse; the 2 m strips are not on the public FTP |
| FABDEM / FathomDEM | Copernicus 30 m with buildings and forests removed by ML | 30 m | CC BY-NC-SA / commercial | No: too coarse, and non-commercial |
| National aerial survey 2024–2026 (Náttúrufræðistofnun) | 25 cm photos, about 20% of the country a year | – | State-owned, free *(verify the licence)* | Imagery, not heights (see 3b) |

**Measured, how good a contour grid is:** a 10 m grid interpolated linearly from the 2 m-interval
contours only, scored on the contours between them that it never saw:

- RMSE **0.65 m**, median +0.01 m;
- 0.1% of points more than 3 m off, against 21% for ÍslandsDEM;
- all contours (0.5 and 1 m) will do better.

This is the fix for Reykjavík, if the licence allows it.

### 2b. Turning the surface model into bare ground where no truth exists

A prototype filtered ÍslandsDEM and was scored against the lidar contours (**measured**, all
boxes):

| Step | > 3 m too high | > 1 m too low | RMSE |
| --- | --- | --- | --- |
| ÍslandsDEM as is | 20.6% | 2.6% | 2.84 |
| + OSM building footprints (+10 m) masked, filled from the ground around them | 9.1% | 15.1% | 2.98 |
| + progressive morphological filter (Zhang et al. 2003) for leftovers | 8.6% | 15.7% | 3.08 |
| + OSM woods: morphological opening inside them (90 m window) | **6.3%** | 16.6% | 2.95 |

Locally:

- Miðborg: 50% → 11% of points more than 3 m too high;
- Kringlan: 24% → 2%;
- Öskjuhlíð: 27% → 18%. A closed canopy leaves no ground to see; only a canopy-height guess or
  real data helps there.

**The catch:** the fill now comes out too low in dense blocks (Miðborg: 41% of points more than 1 m
too low). It borrows from streets, which sit lower than the house plots. So filtering removes the
roofs and trees that hurt most, but it cannot rebuild ground it never saw. It needs tuning
before it ships: fill from a higher quantile of the ring around each building, and keep the
streets' own heights. Reykjavík's lidar is a perfect test set for this tuning, which then applies
to every other town (Kópavogur, Hafnarfjörður, Selfoss, Hveragerði) without truth of its own.

### 2c. What the built environment needs, whatever the source

- **Building pads.** Every footprint gets a level platform at its perimeter ground (a low
  quantile), and the land around it falls away at 1:3 or less. Then nothing is "swept up" to a
  wall, and buildings no longer need their 0.3 m sunken plinth. The pipeline already knows the
  footprints.
- **Designed road profiles, not fitted ones.** Each road class gets a maximum grade (motorway 5–6%,
  street 10–12%) and minimum vertical-curve radii. Profiles are pinned at bridges (known
  clearance), junctions and ends; the DEM is a soft hint only.

  The current Whittaker fit treats the DEM as truth with smoothing. Where the DEM is a 2012 roof,
  a vanished hill or a missing ramp, the road follows it. That is where the "completely
  unnatural" roads come from.
- **Retaining walls instead of impossible slopes.** Where a corridor's cut or fill would need a
  slope steeper than about 1:1 within the space available (Kópavogsgjá, ramps beside walls), emit
  a wall: a vertical drop in the heightfield plus a concrete wall mesh. Today the grid smears it
  into a jump ramp (Skeljabrekka).
- **A confidence layer.** Each sample is lidar, filtered or raw DSM. Roads and pads may move
  low-confidence ground freely and must respect lidar ground. Writing it to the debug overlay
  shows players' bug reports where the data is guesswork.

## 3. Street-level and aerial imagery for the look

### 3a. Street-level imagery

| Source | Licence | Coverage here | Use |
| --- | --- | --- | --- |
| Google Street View / Photorealistic 3D Tiles | Visualisation only; no offline caching, **no geodata extraction**, no tracing; paid per session | Full | **Not usable**: we could neither derive anything from it nor host it |
| Já.is 360 | Proprietary | Most of Iceland | Ask Já for a licence only if the open sources fall short |
| Mapillary | Images CC BY-SA 4.0; detected map features under the terms of use, partly unclear | Good in town *(verify)* | Source for attributes (below) |
| **Panoramax** | CC BY-SA 4.0; OSM France also grants **non-photographic derivatives under CC BY / ODbL** | **Measured:** 18 collections in Reykjavík, about 36 000 images (2013–2025) | **Best licence for extracting attributes** |

Streaming street photos as textures would break our budgets and our hosting, and would look worse
than it sounds. Photos carry baked light, parked cars and blur, and they cover facades only where a
camera passed.

The way to use them is **offline extraction into a few bytes per object**. A vision model looks
at the images facing each building and records:

- facade colour and material (bárujárn, render, timber, concrete);
- window rows and storeys;
- roof colour and shape;
- shop fronts.

The renderer already draws all of these procedurally (`buildings.ts`: tagged colours, claddings,
windows). Runtime cost: **zero**. The same pass can place street furniture where we see it
(lamp types, bus shelters, signs) and check kerbs and lane counts. Mapillary already publishes
detected signs and poles, under its terms. Where no image covers a building, the current defaults
by kind remain.

### 3b. Aerial imagery

| Source | Licence | Use |
| --- | --- | --- |
| Reykjavík `Loftmynd_2025` (map service) | LUKR terms *(verify)* | Roof colours, tree crowns, paved areas, road paint: extracted offline |
| National 25 cm survey 2024–2026 | Free *(verify licence)*; capital-area coverage *(verify)* | The same, everywhere it has flown |
| Sentinel-2 (10 m) | Free, open | Land cover and seasonal colour only |

Draping orthophotos on the terrain is possible, but it is the "per-tile imagery" that
[AGENTS.md](../../AGENTS.md) rules out:

- Size *(estimate)*: 25–45 MB for the capital area at 1 m/pixel, and 16 × that at 25 cm.
- Look: blurry at eye level, with baked shadows and cars.

Use aerials, like street images, as a source of attributes and masks, not as textures.

### 3c. Reykjavík's own vector data: a shortcut for roads

The same city server publishes, as open data *(licence as in 2a)*:

| Layer | Count | What it gives the game |
| --- | --- | --- |
| `Samgonguflakar` | 22 677 polygons | Real carriageways, parking, pavements and paths, with surface (asphalt, concrete, pavers…) and street class |
| `Yfirbordsmerkingar_linur` / `_flakar` | 42 261 / 8 595 | **Actual road markings**: lane lines, arrows, crossings, stop lines |
| `Gotulysing`, `Gotuvitar` | – | Street lamps and traffic lights where they stand |
| `Undirgong`, `Troppur_i_borgarlandi` | 61 / – | Underpasses and steps |
| `Husflakar` | 28 493 | Building outlines (no heights) |
| `Midlinur_gatna` | – | Street centrelines |

With real carriageway polygons and markings, junctions, merges, islands and slip roads come
from survey instead of from our inference over centrelines. That is the root of most "strange
connections". It covers Reykjavík only; elsewhere OSM `area:highway` is sparse.

## 4. Performance: what each option costs at run time

| Change | Download | CPU / GPU per frame |
| --- | --- | --- |
| Bare-earth conditioning, pads, designed profiles, walls (2b, 2c) | none (same tiles) | none; wall meshes are a few hundred triangles a tile |
| Lidar ground for Reykjavík (2a) | none | none |
| Attributes from imagery (3a, 3b) | a few kB a tile | none |
| Roads and markings from city polygons (3c) | about 1–2 MB for Reykjavík *(estimate)* | like today's ribbons |
| 5 m terrain in towns (only if needed; see 5) | +4–5 MB for about 150 km² *(estimate; an L0 tile is 16 kB today)* | about +0.4–0.9 M triangles near the car *(estimate)*; measure on integrated GPUs |
| Orthophoto textures | 25–45 MB+ | one texture fetch: cheap on the GPU, but heavy to download and against the style rules |
| Google 3D Tiles | streamed per session, paid | heavy, with no colliders: not an option |

Everything recommended here is pipeline work: the game keeps its budgets.

## 5. Recommendation

1. **Ground-truth harness (S).** Write a pipeline check that scores any built region against the
   Reykjavík lidar contours (the table in §1) and Vegagerðin's 3D road vertices. Every later step
   is measured by it, like `npm run perf`.
2. **Ask for the data (S, in parallel).**
   - Reykjavík Landupplýsingar (LUKR): permission to publish 10 m heights derived from the
     contours and the `Samgongur` layers, under attribution.
   - Kópavogur, Garðabær, Hafnarfjörður and Mosfellsbær: the same question.
   - Loftmyndir ehf: a quote for a capital-area DTM, if the towns cannot grant it.
   - Náttúrufræðistofnun: the 2024–2026 aerial survey's licence and capital-area coverage.
3. **Bare-earth stage in the pipeline (M).** One new step between the source read and the road
   corridors:
   1. lidar ground where licensed;
   2. elsewhere, building masks, woods and the morphological filter, tuned on Reykjavík;
   3. building pads;
   4. the confidence layer.

   Target: under 5% of points more than 3 m too high, and under 5% more than 1 m too low, outside
   forests. The second is measured only where the 2012 model itself is not already more than 1 m
   low: there the ground has changed since (fill, new streets), which no filter can undo; survey
   data (lidar, municipal DTMs) fixes those areas instead.

   *Status (2026-12-27):* the harness (`pipeline/check_ground.py`, lidar only so far) and part 2
   (`pipeline/demtiles/bareground.py`) are built and on in `sw`. Over 3 m too high: 6.9% → 2.3%
   (near buildings 20.4% → 4.9%). Over 1 m too low: 5.1% → 7.7% (open ground 9.2%), so the second
   target is not met yet. Parts 1, 3 and 4 are still to come.
4. **Road-first profiles and retaining walls (M–L).** Grade-limited designed profiles, pinned at
   structures and junctions. Walls where slopes cannot fit. This is also what removes the
   Skeljabrekka jump, and what lets the bridge code drop many of its special cases.

   *Status (2026-12-27):* profiles are solved under a per-class `max_grade`. Measured along the
   centrelines against the lidar, national roads were already within about 0.3 m and 1% grade.
   Town streets were 3–5 m high in dense blocks, so they are now filtered by the bare-ground
   step, opened near buildings and fitted low: street 95th-percentile error 2.4 → 1.6 m, road
   corridors' RMSE 1.12 → 0.97 m. Retaining walls are in the pipeline and the game (visual only,
   within 60 m of buildings) but not yet checked on a real build.

   *Status, later the same day:* with the city's permission, lidar ground (`lidarground.py`, off
   until the next build is checked) takes Reykjavík's error on held-out contours from 1.66 to
   0.78 m RMSE. Most remaining "too low" ground outside Reykjavík is already low in the 2012
   model (likely real change since), so a filter cannot meet that target; building pads made
   scores worse and were dropped. check_ground gained road profiles (lidar and Vegagerðin's
   surveyed Z), holdout scoring and run comparison. Steps 5 and 6 have groundwork:
   [city-road-polygons.md](city-road-polygons.md), [imagery-attributes.md](imagery-attributes.md).
5. **Reykjavík roads from city polygons and markings (L, licence-gated).** Real junction and
   merge shapes, and the existing ribbon renderer fed survey geometry.
6. **Looks from imagery (M).** An offline pass over Panoramax (then Mapillary) for building colours,
   materials and storeys, and street furniture; aerials for roofs and trees.
7. **Only then, a 5 m urban level (M),** if steps 3–4 still leave visible grid faults: kerbs, walls,
   narrow streets beside cuttings.

**If the stylised direction appeals more,** steps 3–4 are still the base, and they make it
cheaper. Towns could become slightly simplified, terraced dioramas: generous building pads, smooth
street grades, walls as clean blocks. They would be consistent and readable, and need not be
metre-exact. The data problems behind roads running into each other are the same in both looks.

## How the figures were measured

- **ÍslandsDEM:** the pipeline's cached source window for root tile (5, 13)
  (`data/cache/grid-c00e78eb93ef697b.npy`, 10 m, EPSG:8088). It matched the contours to a median of
  0.77 m; no other cached window came closer than 3.9 m.
- **Truth:** every vertex of the 2023-lidar contours (`AR_UPPL = 2023`) in seven 1 km boxes, about
  150 000 points.
- **Filtering prototype:**
  - footprints: our processed `buildings/*.json`, rasterised and dilated by one cell;
  - fill: normalised Gaussian convolution;
  - morphological filter: windows of 3, 5, 9 and 17 cells, slope 0.1, dh0 0.3 m;
  - woods: OSM `natural=wood` / `landuse=forest` from the Geofabrik extract.
- **Contour-grid test:** linear interpolation on contours every 2 m, tested on the odd-metre
  contours.

## Sources

- ÍslandsDEM metadata: <https://gatt.lmi.is/geonetwork/srv/metadata/e6712430-a63c-4ae5-9158-c89d16da6361>;
  description and licence: <https://gee-community-catalog.org/projects/iceland_dem/>; surface model
  with buildings: <https://scalgo.com/en-US/scalgo-live-documentation/country-specific/iceland>;
  lidar dates raster: <https://ftp.lmi.is/public/michaela/IslandsDEMv1/>
- Reykjavík open GIS services: <https://lukrgatt.reykjavik.is/server/rest/services>; contours:
  <https://lukrgatt.reykjavik.is/server/rest/services/OpinGognGrunngogn/Haedarlinur/FeatureServer>;
  LUKR terms: <https://reykjavik.is/upplysingar-um-gagnauttekt-lukr>,
  <https://reykjavik.is/en/information-on-data-extraction>
- National aerial survey: <https://www.althingi.is/altext/157/s/1042.html>,
  <https://www.natt.is/is/frettir/2026/01/nyjar-loftmyndir-af-austfjordum>
- Google Map Tiles API policies: <https://developers.google.com/maps/documentation/tile/policies>
- Mapillary terms: <https://mapillary.com/legal>; API: <https://www.mapillary.com/developer/api-documentation>
- Panoramax: <https://wiki.openstreetmap.org/wiki/Panoramax>; API used: <https://api.panoramax.xyz/api>
- FABDEM: <https://www.fathom.global/product/global-terrain-data-fabdem/>; bare-earth DEM
  benchmark (Guth et al. 2025): <https://www.mdpi.com/2072-4292/17/23/3919>
- Progressive morphological filter: Zhang et al. 2003, IEEE TGRS 41(4), doi:10.1109/TGRS.2003.810682
