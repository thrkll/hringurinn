# Research: Reykjavík road surfaces from the city's polygons (step 5 groundwork)

*2026-12-27.* Follows §3c and §5 (step 5) of [terrain-truth-and-imagery.md](terrain-truth-and-imagery.md).
Reykjavík (LUKR) has given permission to use its contours and `Samgongur` layers, with the
attribution "© Reykjavíkurborg, Landupplýsingar LUKR".

## 1. The layers

All on `https://lukrgatt.reykjavik.is/server/rest/services/OpinGognSamgongur/<service>/FeatureServer/<id>`,
EPSG:3057 (ISN93), 2000 features a page, no Z (except `Undirgong`). Every layer covers Reykjavík only
(`SVF` = 0000), although the domains list the neighbouring towns.

| Service / id | Geometry | Count | Fields that matter |
| --- | --- | --- | --- |
| `Samgonguflakar` / 0 | polygon | 22 677 | `TEG` (11–15 carriageway, 21–23 parking, 31–35 pavements and paths, 41–42 other, 50–51 quays, 60 airfield), `GOTUFLOKKUR` (1 stofnbraut, 2 tengibraut, 3 other, 4 gravel, 8 parking, 9 paths), `VEG_FL_TH`, `SLIT_GERD` (4 asphalt, 6 concrete, 8 pavers…), `DAGS_UPPR` (updated; median 2012, latest 2026-12) |
| `Samgongulinur` / 0 | polyline | 85 370 | `FLOKKUR` (2141 asphalt edge, 21410 street edge, 2145 pavement kerb, 2161 parking edge, 2162 speed hump…), `GATALIN`, `VINNSLA_F` (design, survey, digitised…) |
| `Midlinur_gatna` / 0 | polyline | 4 731 | `NAFN`, `GOTUFLOKKUR`, `STEFNA` (one-way), `HRADI` (speed), `EIGANDI`, `UMFERDARTAKMARKANIR` |
| `Yfirbordsmerkingar_linur` / 0 | polyline | 42 261 | `TEGUND` (regulation code, e.g. 1000, 1002, 1028…), `LINUGERD`, `BREIDD` (width), `LITUR` |
| `Yfirbordsmerkingar_flakar` / 0 | polygon | 8 595 | `TEGUND` (crossings, arrows, hatched areas…), `LITUR` |
| `Undirgong` / 0 | point Z | 61 | `HEITI`, `LAGPUNKTUR` (low point) |
| `Troppur_i_borgarlandi` / 1 | point | 675 | `YFIRBORDSGERD`, `AR_LAGT` |
| `Umferdarstyringar` / 1 | point | 4 171 | traffic signals: `GERD`, `NUMER` |
| `Nyjasta_malbiksslitlag` / 1 | polygon | 20 549 | latest resurfacing (date, material): could age the asphalt colour |

Not open: `Umferd`, `Yfirbordsmerkingar_Saga` (token required). The marking `TEGUND` codes follow
the road-marking regulation; their mapping to looks (dashed, solid, give-way…) is still to be written.

## 2. Fetcher

`pipeline/fetch_cityroads.py` with `pipeline/cityroads/reykjavik.json` (layers, fields, attribution,
licence note, named test boxes). Envelope queries, paged, 0.5 s pause, cached per layer and box in
`data/cache/cityroads/reykjavik/<layer>-<key>.json` (service CRS, GeoJSON-like):

```bash
.venv/Scripts/python pipeline/fetch_cityroads.py pipeline/cityroads/reykjavik.json --area midborg
.venv/Scripts/python pipeline/fetch_cityroads.py pipeline/cityroads/reykjavik.json --region pipeline/regions/sw.json --layers surfaces
```

Miðborg (3.4 × 1.9 km): 6 MB polygons, 4.8 MB edges, 2.3 + 10 MB markings, under a minute.

## 3. How our roads compare (measured)

Carriageway polygons (`TEG` 11–15) rasterised at 1 m (even-odd scanline), against the built `sw`
road files: centrelines sampled every 2 m with their class width. Cross-sections perpendicular to
each sample give the polygon's width and the offset of our centreline from its middle. "Junctions"
are within 25 m of a node where three or more road ends meet.

| | Miðborg + Hringbraut/Snorrabraut | Miklabraut × Kringlumýrarbraut |
| --- | --- | --- |
| Area IoU, ribbons vs polygons (all / junctions) | 0.63 / 0.69 | 0.52 / 0.59 |
| Polygon not covered by ribbons | 25 % | 36 % |
| Ribbon outside polygons | 20 % | 27 % |
| Samples on a carriageway polygon | 83 % | 68 % (82 % counting parking) |
| Centreline offset from polygon middle, median / p90 | 0.8 / 2.5 m | 0.8 / 4.2 m |
| \|our width − polygon width\|, median / p90 | 1.5 / 5.0 m | 2.0 / 8.5 m |

Per class (links, median polygon width vs our width): `street` 7.5–8 m vs 6 m (too narrow, the bulk
of the network); `street_main` 7–8 vs 8 (right); `oneway_2` 7–9 vs 8.5; `oneway_3` 11–13 vs 12;
`roundabout` 10.5 vs 6.5 (too narrow); `ramp` 8.5–14 vs 5 (ramps widen into merges);
`street_service` 7–9.5 vs 4.5, with p90 offsets of 11 m (car parks: most service samples without a
carriageway polygon sit on parking, `TEG` 21). The `motorway` class (15 m) meets 8 m polygons: each
carriageway of Hringbraut is a polygon of its own.

So: centrelines are mostly within a metre of the surveyed middle, but widths are off by 1.5–2 m
typically and much more at ramps, roundabouts, merges and car parks, and the junction areas are
only 60–70 % shared. That is the "strange connections" in numbers.

## 4. Proposed integration (pipeline only; renderer unchanged in kind)

1. **Per-vertex widths and centreline snapping** (new step after the OSM/Vegagerðin merge, before
   corridors). For each road vertex in a polygon area: cross-section → width and offset. Where the
   section is clean (one run, not in a junction zone, width within 0.6–2× the class width), store a
   width per vertex (`w`, decimetres, delta coded like `p`) and move the vertex onto the polygon
   middle if the offset is over 0.5 m. Smooth along the road (±10 m median). The ribbon builder
   (`roads.ts`) reads `w` when present, else the class width. Format version bump.
2. **Corridors from the polygons.** In Reykjavík the flattened corridor and the bare-ground road mask
   come from the rasterised carriageway (plus kerbs, `Samgongulinur` 2145), not from buffered lines.
   Physics, mesh and ribbons then share the real outline, as now.
3. **Junction outlines.** For each junction node, the carriageway union clipped to the junction
   disc (out to where each arm's width settles) becomes the patch outline, simplified to 0.3 m,
   triangulated offline (ear clipping), stored with the junction; `junctions.ts` keeps clipping it
   to the tile's grid triangles and the arms end on its mouths, as now. Traffic islands come for free
   (holes in the even-odd fill). Ramps and merges become one surveyed outline instead of inferred
   tapers.
4. **Markings.** Lines → thin ribbons (`BREIDD`, colour from `LITUR`, dashing from `TEGUND`), areas →
   small triangulated polygons, both with heights from the tile like the ribbons, merged into the
   tile's road geometry (no extra draw calls; a vertex colour or a second small atlas). Kerbs could
   follow later as low strips.
5. **Attribution.** A `roads.sources` entry in the manifest and the HUD line for LUKR.

**Cost.** Download: widths ~1 byte a vertex; junction outlines a few kB a tile; markings are the big
part, estimated 1–2 MB for all Reykjavík after delta-dm encoding (42 k lines, 8.6 k areas). Per frame:
a few more triangles in the same road meshes, no new passes or draw calls. Pipeline: rasterising
Reykjavík at 1 m is ~280 M pixels: do it per tile, not in one array.

**Elsewhere** (towns without polygons) nothing changes; the class widths could be recalibrated from
these numbers (`street` 6 → 7 m, `roundabout` 6.5 → 9 m) since the same classes are used everywhere.

## 5. Data survey: other towns and newer national heights

| Source | What is open | Notes |
| --- | --- | --- |
| Reykjavík LUKR | contours 0.5/1/5 m (`OpinGognGrunngogn/Haedarlinur`), all of §1 | Reykjavík only; permission granted |
| Kópavogur | no open REST/WFS found; `kort.kopavogur.is/arcgis` redirects to a login; public map on Loftmyndir's `map.is/kopavogur` (has a height WMS layer, Loftmyndir data) | ask the town (landupplýsingar) |
| Hafnarfjörður | public map on `map.is/hafnarfjordur` (Loftmyndir); no open service found | ask; in 2010 the town offered street centrelines and contours to OSM in CAD form |
| Garðabær | `map.is/gardabaer` → `k4.map.is` (Loftmyndir); nothing open found | ask |
| Mosfellsbær | nothing found (`map.is/mos` 404) | ask |
| Náttúrufræðistofnun (`gis.natt.is` WCS) | `Íslandsdem 10m` = ÍslandsDEM v1.0, derivatives (TRI, TPI, hillshade); no newer national or urban DTM | a 2025 national orthophoto (CC BY 4.0, report NÁTT-26002), photogrammetric DEMs of the Reykjanes eruptions; no capital-area lidar found |
| Landmælingar (`gis.lmi.is` WFS) | IS 50V contours/spot heights, local contour sets (`hvoll`, `lonsheidi`, `vesturland`), `islandcontours_5m` | nothing finer than ÍslandsDEM for the capital area |

So the neighbouring towns' data sit behind Loftmyndir ehf (commercial); §5 step 2 of the earlier
plan (ask each town, then a Loftmyndir quote) still stands.

Sources: <https://lukrgatt.reykjavik.is/server/rest/services/OpinGognSamgongur>,
<https://gis.natt.is/geoserver/ows?service=WCS&request=GetCapabilities>,
<https://gis.lmi.is/geoserver/wfs?service=WFS&request=GetCapabilities>,
<https://utgafa.natt.is/skyrslur/2026/NATT-26002.pdf>,
<https://lists.openstreetmap.org/pipermail/talk-is/2010-November/000497.html>, <https://www.map.is/kopavogur/>.

## Width calibration (measured 2026-12-27)

Six districts (Miðborg, Miklabraut × Kringlumýrarbraut, Breiðholt, Grafarvogur, Árbær,
Vesturbær), carriageway polygons rasterised at 1 m, widths across our centrelines away from
junctions. Medians per class (10th–90th percentile in brackets, Breiðholt as example):

| Class | Was | Measured median | Now |
|---|---|---|---|
| street | 6.0 | 6.5–8.0 (5.5–10) | 7.0 |
| street_main | 8.0 | 7.0–8.5 | 7.5 |
| oneway_2 | 8.5 | 7.0–9.0 | 7.5 |
| roundabout / _2 | 6.5 / 9.0 | 7.2–10.5 / 10.0–10.8 | 8.5 / 10.5 |
| ramp | 5.0 | 5.0–14 (widens into merges) | 5.5 |
| street_service | 4.5 | 7.0–9.5 (often parking aisles) | 6.0 |
| street_gravel | 4.5 | 3.0–5.5 | 5.0 |

The spread inside each class is as large as the gaps between classes, so class defaults are
only the fallback for towns without a carriageway survey. Every municipality has given
permission; where its survey can be had, per-road widths from it replace the defaults (next
step, needs a road file field `w`). OSM tags cannot fill the gap: `width` is on about 1% of
streets nationally, `lanes` on 20% of residential streets.

## Retaining walls in the data

OSM maps 229 `barrier=retaining_wall` ways in all of Iceland, too few to rely on. LUKR's
`OpinGognGrunngogn/Grunnmynd` lines (fences, ditches, garden paths, …) and `Samgongulinur`
carry numeric `FLOKKUR` codes (2141, 2145, 2151–2154, 2161, 446, 448, 4472, 509, …) whose code
list is not published with the service: ask LUKR which code is a retaining wall (stoðveggur).
Until then the wall detector (`wall_height`) stays the source, everywhere.
