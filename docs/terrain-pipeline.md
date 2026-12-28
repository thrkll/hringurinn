# Terrain pipeline

`pipeline/build_terrain.py` converts a DEM raster, and optionally a land-cover raster, into the
tile pyramid and manifest that the game loads. It runs offline, does not depend on the browser
code, and takes one JSON file per region.

## 1. Source data: ÍslandsDEM

| | |
| --- | --- |
| Dataset | **ÍslandsDEM v1.0**, the national digital elevation model of Iceland |
| Publisher | Náttúrufræðistofnun Íslands (Natural Science Institute of Iceland; formerly Landmælingar Íslands, the National Land Survey) |
| Viewer | <https://dem.gis.is/> |
| Files | <https://ftp.lmi.is/gisdata/raster/> (HTTPS, supports HTTP range requests) |
| File used | `IslandsDEMv1.0_10x10m_isn2016_zmasl.tif`, about 2.7 GB |
| Format | GeoTIFF, float32, internally tiled 512×512, zstd-compressed, 52000 × 37000 px |
| Resolution | 10 m (2 m, 20 m and 50 m versions also exist) |
| Horizontal CRS | ISN2016 / Lambert 2016, **EPSG:8088** (an ISN93 / EPSG:3057 version also exists) |
| Heights | Metres above mean sea level (`zmasl`), Icelandic height system. Sea areas are nodata (`-3.4028235e38`). |
| Licence | **CC BY 4.0**: attribution required (see below) |

The file embeds its CRS as an unnamed Lambert Conformal Conic definition with the same
parameters as EPSG:8088. The region files therefore set `"source": {"crs": "EPSG:8088"}`, so the
pipeline recognises that the source is already on the target grid. The base level is then an
**exact copy** of the official samples, with no resampling.

**Attribution:** the open-data policy of Náttúrufræðistofnun publishes its data under CC BY 4.0,
which requires crediting the author, naming the dataset and stating the licence, for example:

> ÍslandsDEM v1.0 © Náttúrufræðistofnun Íslands (formerly Landmælingar Íslands), CC BY 4.0

The manifest carries this text (`source.attribution`, `license`, `licenseUrl`) and the game
displays it.

**It is a surface model, not bare ground.** It was made from satellite stereo images (mostly
2012); lidar went into it only on glaciers. In towns it holds roofs, smeared over 10–20 m around
each building, and tree crowns, and it misses ground built since. Measured against Reykjavík's
2023 lidar, half the ground near buildings was over 1 m too high. The bare-ground step (step 4)
takes most of that out; see
[research/terrain-truth-and-imagery.md](research/terrain-truth-and-imagery.md).

### Measuring the ground: `check_ground.py`

```bash
.venv/Scripts/python pipeline/check_ground.py pipeline/regions/sw.json [--roads] [--json new.json] [--compare old.json]
```

It scores a built region's finest tiles (over the game's triangles) against Reykjavík's contour
lines from its 2023 lidar survey (LUKR open data, `truth` in `pipeline/bareground/bareground.json`,
fetched once and cached). It prints, per group (road corridors, near buildings, woodland, open),
the median and 90th percentile of terrain − truth, the shares over 1 m and 3 m too high and over
1 m too low, and the RMSE. Where lidar ground is on, the same contours are in the tiles: score
those areas with a holdout build (see Lidar ground). Run it after
any change to the terrain steps; `--json` writes every statistic and `--compare` prints the
differences from an earlier `--json`.

When the tiles hold lidar ground (manifest `bareGround.lidar`), scoring against the same contours
is circular. A holdout build (`holdout_every` N in the `lidar` section) is scored only against the
held-out contours; otherwise points within the lidar's reach are reported apart, marked not
independent. Both are split into lidar-covered and DEM-only points.

`--roads` adds road profiles per class: height error (median, mean and 95th percentile of the
absolute error), grade error over 20 m, |grade| and bumps over 10 m along the built centrelines,
against the lidar contours (bridge decks left out) and against Vegagerðin's 3D centreline
vertices. About a fifth of the public road network carries surveyed heights (the rest has Z = 0),
mostly outside Reykjavík, so this truth covers the whole region; none of it overlaps the lidar, so
it is unchecked, and it is a road surface, not ground.

| sw, 3.07 M points | Over 3 m too high | Over 1 m too low | RMSE |
| --- | --- | --- | --- |
| Before bare ground: near buildings | 20.4% | 3.6% | 2.79 m |
| Before bare ground: all | 6.9% | 5.1% | 1.76 m |
| With bare ground: near buildings | 4.9% | 6.5% | 1.52 m |
| With bare ground: all | 2.3% | 7.7% | 1.22 m |
| And town streets opened, fitted low: road corridors | 1.1% | 5.9% | 0.97 m |
| And town streets opened, fitted low: all | 1.7% | 8.4% | 1.17 m |

The share over 1 m too low rose slightly: the filter takes some real mounds and banks for objects.

### Remote reads (default)

The region files point at `/vsicurl/https://ftp.lmi.is/gisdata/raster/IslandsDEMv1.0_10x10m_isn2016_zmasl.tif`.
Because the GeoTIFF is internally tiled, GDAL fetches only the blocks that intersect the region.
A 20 km region needs a few MB and about 10 seconds. The window that was read is cached in
`data/cache/` (ignored by Git), so reruns work offline.

### Manual download (if remote access is blocked)

1. Download `IslandsDEMv1.0_10x10m_isn2016_zmasl.tif` from <https://ftp.lmi.is/gisdata/raster/>.
   If that server has moved, look for "ÍslandsDEM" on <https://dem.gis.is/> or in the metadata
   catalogue <https://gatt.lmi.is/geonetwork/>.
2. Store it outside Git, for example in `data/IslandsDEMv1.0_10x10m_isn2016_zmasl.tif`. The
   `data/` folder and `*.tif` files are ignored.
3. Run the pipeline with `--source data/IslandsDEMv1.0_10x10m_isn2016_zmasl.tif`.

Never commit original DEM files. Only the processed tiles in `public/terrain/` are part of the
repository.

## 1b. Land cover: Vistgerðakort Íslands

| | |
| --- | --- |
| Dataset | **Vistgerðakort Íslands, 3rd edition** (habitat types of Iceland), 73 classes |
| Publisher | Náttúrufræðistofnun Íslands |
| Access | WCS 2.0 at `https://gis.natt.is/geoserver/wcs`, coverage `vistgerdir__ni_vg25r_3utg_lzw` |
| Format | 5 m raster, uint8 class values (0 = no data, e.g. open sea), ISN93 / Lambert 1993 (EPSG:3057) |
| Licence | **CC BY 4.0** |
| Metadata | [Habitat types of Iceland: terrestrial 1:25,000](https://gatt.gis.is/geonetwork/srv/ice/catalog.search#/metadata/5c5138ae-b21c-4288-832f-e1c1d0733f3e) |

`pipeline/landcover/vistgerdir.json` holds the service details, the attribution and the full
legend: each class value with its official code, name and colour, and the **material** we group
it into. The 17 materials (`water`, `glacier`, `gravel`, `sand`, `riverbed`, `rock`, `lava`,
`moss`, `heath`, `grass`, `farmland`, `wetland`, `woodland`, `lupine`, `geothermal`, `urban`,
`shore`, plus `none`) are visual groups for the game; edit the `material` column to regroup.
The game colours each material from `materialColours` in `src/config.ts`.

The pipeline fetches the raster in blocks of at most 4096 × 4096 pixels and caches them in
`data/cache/lc-*.tif`. Background research on this and the other candidate sources is in
[research/land-cover-roads-and-look.md](research/land-cover-roads-and-look.md).

> Land cover: **Vistgerðakort Íslands © Náttúrufræðistofnun Íslands**, CC BY 4.0

### Ground detail texture

`pipeline/build_detail_textures.py` generates the ground's detail texture: four tileable greyscale
patterns (clumps, grain, crags, streaks) in one 256×256 RGBA image, written gzip-compressed to
`public/textures/detail.bin` (240 kB). It is procedural and deterministic (NumPy only), so it
needs no external assets or licences. Rerun it after changing the patterns.

`pipeline/build_road_textures.py` writes the road surface, `public/textures/road.bin` (512² RG,
gzip, 470 kB): asphalt and chip seal from Poly Haven's CC0 photo textures `asphalt_01` and
`tarred_gravel` (downloaded once to `data/cache/textures`), as luminance with the shading over
0.2 m divided out. The two textures together stay under the 1 MB budget.

## 1c. Roads: Vegagerðin

| | |
| --- | --- |
| Datasets | **Vegakerfi** (the public road network, ÍST 120 data standard), WFS layer `gis:vegakerfi_ist120_2024_1`, about 13,000 km; **Vegir í náttúru Íslands** (the register of roads in nature, from the municipalities), `gis:vegirinatturuislands_2022_1` |
| Publisher | Vegagerðin (Icelandic Road and Coastal Administration) |
| Access | WFS 2.0 at `https://gagnaveita.vegagerdin.is/geoserver/gis/ows`, GeoJSON in ISN93 (EPSG:3057) |
| Licence | **CC BY 4.0** ([terms](https://www.vegagerdin.is/vegagerdin/gagnasafn/vefthjonustur/terms-and-conditions)); the attribution names the datasets and the download date |

`pipeline/roads/vegagerdin.json` holds:
- the service details and the attribution;
- the road **classes**: surface, width and corridor settings (`shoulder`, `cover`, `blend`,
  `slope`, `wavelength`, `max_change`, `max_grade`, `fit_below`, `fit_above`, `roadside`, `wall_height`; see
  step 4);
- the verge material (`roadside`);
- where retaining walls may stand (`walls`: `urban_only`, `building_m`);
- ordered **rules** that map attributes to a class. The attributes used (confirmed against Vegagerðin's road register and design rules):

- `VEGFLOKKUN`: 1 stofnvegur (main road), 2 tengivegur, 3 héraðsvegur, 4 landsvegur, 8 highland main road.
- `VEGTEGUND`: the cross-section standard. A = divided, four or more lanes; B = 2+1 with a median;
  C = two lanes (C7 and C8, 7–8 m); D = one lane (4 m); F0–F3 = tracks, from easy to very rough
  (Regulation 260/2018).
- `SLITLAG`: 10 bound (sealed), 13 chip seal, 14 asphalt, 15 concrete, 20 unbound, 21 gravel, 22 earth.
- Widths (`BREIDD`) and speed limits are empty in the data, so the classes use design-standard
  widths.

The data's Z values are not usable as road heights: they are off by road-specific constants of
up to hundreds of metres. Road heights therefore come from the DEM (step 4 below). Features are
cached in `data/cache/roads-*.json`; delete these files to download fresh data.

> Roads: **Road data © Vegagerðin (Icelandic Road and Coastal Administration)**, CC BY 4.0

**Guard rails** come from Vegagerðin's register of road restraint systems, WFS layer
`gis:vegrid_2024_1` (same service, CRS and licence), by `pipeline/build_rails.py` with
`pipeline/rails/vegagerdin.json` (run it after `build_terrain.py` and `build_markings.py`). The
register's type (`TEGUND`) maps to a kind: W-beam (the default), wire rope, pipe or concrete
barrier; dry-stone walls are skipped. `HLIDFAERSLA` M marks a rail on the median. The lines are
simplified to 15 cm and cached like the roads. The register lags rebuilt junctions, and road
lines converge where a road splits into carriageways, so median rails are checked every 2 m: a
point with an edge line within 2.5 m on either side stands beside a barrier line and stays;
otherwise it is cut out where every road line within 15 m is one-way (`one_way_classes`) and on
one side, the nearest's class width reaching over it, or where a road line within 4 m lies on
one side only between the nearest edge lines (within 15 m, road lines counted up to 1.5 m
beyond them). In sw that cuts 0.3 km of 33 km. The game keeps median rails where they are surveyed.

> Guard rails: **Guard rails © Vegagerðin (Icelandic Road and Coastal Administration)**, CC BY 4.0

**Road markings** come from Vegagerðin's register of surface markings, WFS layer
`gis:yfirbordsmerki_linur_2024_1` (same service, CRS and licence; the national roads, edited
2025), by `pipeline/build_markings.py` with `pipeline/markings/vegagerdin.json`. `TEGUND` is the
marking of regulation 250/2024 (centre lines L11–L24, lane lines L31/L32, edge lines L41–L44,
the solid outlines of hatched areas N11, drawn as lane lines);
for broken lines `LINAGERD` gives the dash (93 = 9 m line, 3 m gap). The service fails on a
handful of curved geometries, mid-page: such pages are split until only those features are left
out (24 in sw). The painted shapes come from `gis:yfirbordsmerki_flakar_2024_1` (stop lines M11,
give-way triangles M12, crossings M13, hatching N11, arrows N21/N24, text N3X, speed humps,
cycle symbols): one polygon per stripe or symbol, kept as outlines with holes in centimetres.

> Road markings: **Road markings © Vegagerðin (Icelandic Road and Coastal Administration)**, CC BY 4.0

**Road surfaces** (`pipeline/build_surfaces.py`, `pipeline/demtiles/surfaces.py`, after
`build_markings.py`) turn the road lines into the carriageways' real outlines, per base tile:
- *Widths*: on national roads each side follows Vegagerðin's surveyed edge line, tracked along the
  road (a Viterbi pass over the candidate lines every 2 m; the asphalt reaches 0.35 m beyond the
  line; lines nearer the road line than 45% of the class half width are not edges: they are the
  solid lines either side of a 2+1 road's barrier); gaps up to 60 m are bridged, longer ones ease
  to the class width. Where a further edge line of the road's own runs a lane (2.6–4.8 m) beyond
  the tracked one for 30 m or more (a parallel lane past a hatched strip), the asphalt reaches it,
  following it in as it tapers; where another road's edge line runs within 4.5 m (a narrow median,
  as on 2+1 roads), each road paves up to the middle. Other roads use their class width.
- *City surveys*: where Reykjavík's LUKR maps the carriageways and car parks (Samgönguflákar,
  `TEG` 11–15 and 21–23, fetched by `pipeline/fetch_cityroads.py` with
  `pipeline/cityroads/reykjavik.json`), those polygons replace the lines' own outline. Its
  painted lines (`marking_lines`, `LINUGERD` gives the dash) and kerbs (edges, `FLOKKUR` 2145)
  are drawn as they were surveyed. A road line's short stretch (under 60 m) going on from the
  survey and lying amid it (within 8 m all along) is not drawn: it lies on a verge between
  surveyed carriageways.
- *Shape*: signed distance fields at 0.5 m (ribbons of the lines, the city polygons as one
  union so that adjacent survey pieces leave no seam), unioned with round fillets where roads
  meet (on the joining road's side only; faded out 22–44 m from the meeting point) and where
  they cross. A road leaving or joining another at under 30° starts at the other's edges and
  widens to its own width over 40 m (a lane opening or closing); holes under 8 m² in the paved
  surface are paved over. Contoured by marching squares and simplified to 4 cm: paved and
  gravel polygons, and an outer band 2.6 m wide for shoulders and sidewalks. Each vertex keeps its distance to the edge, which the road shader
  uses to fade and fray it. Bridge decks and tracks stay ribbons.
- *Heights*: the drawn surfaces get their own heights, because the 10 m terrain grid cannot
  follow two carriageways at different heights a few metres apart (ramps, roundabouts, divided
  roads: a fifth of their edges lay over 10 cm off level). Each road line's level-0 profile
  (sampled every 2 m, Gaussian σ 4 m; on its bridge decks the deck's heights) is carried level
  across the road. A road passing within 3 m of a deck's end at about its height (the deck's own
  road, the one going on from it) eases to the deck's height there over 10 m, the drawn surface
  ends exactly at the deck's end, and no shoulder wraps round onto the deck;
  on a 2.5 m lattice per base tile, every node within 4 m of a ribbon takes a soft minimum
  (τ 1 m) of the roads' heights weighted by how far beyond each ribbon it lies, with the terrain
  as a candidate 5 m out. The terrain samples under the surfaces are then lowered (never
  raised): per grid triangle near a surface, the least-squares plane through its lattice nodes,
  moved down until no node lies under it, bounds its corners. Physics, mesh and sampler take the
  lowered terrain; the game fills the step at an exposed edge with a slope of terrain.
- *Lines*: Vegagerðin's surveyed lines and LUKR's, plus lines generated from the class marking
  scheme on other paved roads where they fit inside the surface. A line lying on a longer one of
  the same kind (a carriageway drawn twice) is dropped.
- `--tiles TX0 TZ0 TX1 TZ1` rebuilds some base tiles; `--jobs` sets the worker processes. The
  whole sw region takes about 30 min (12 processes).

> Road surfaces in Reykjavík: **© Reykjavíkurborg, Landupplýsingar LUKR**, used with permission

**Bridges** (`bridges` in the region config, `pipeline/bridges/vegagerdin.json`, built by
`build_terrain.py` with the roads; `pipeline/demtiles/bridges.py`):
- *Spans* (abutment to abutment) are OpenStreetMap ways tagged `bridge` on a motor highway, from
  the regional extract (cached in `data/cache/osm-bridges-*.json`). A street line takes the
  bridge ways it was made of (by OSM id); other lines take a way where at least 80 % of its
  points lie within the road's half width + 3 m and run along the line (`match_angle_deg`)
  at a steady offset (`match_drift_m`, `match_drift`), so a short bridge crossing over a road, or a
  slip road's bridge drifting off over it, is never taken for a piece of it. Each span keeps its
  OSM `layer`.
- *Underpasses* mapped as the lower road's short tunnel (`tunnel=yes`, layer < 0, up to
  `tunnel_max_m`; the streets keep such ways as roads) give each road crossing over them a deck
  (layer 0, drawn as a slab), merged across a median. Any deck with a road passing under it is
  lengthened to reach `under_reach_m` (25 m) beyond that road's edges, on along the line
  running straight on where its own line ends: on the 10 m terrain grid the lower road's flat dip
  (a cell beyond its shoulders) and the ground seated at the abutments (up to a cell and a half
  inside each, as the road beyond the end lies on triangles reaching that far back) must lie on
  different samples.
  A deck end near a junction, where a side road joins or the line ends on a road running through
  (a roundabout's ring), is pulled back until that road clears the deck, so the junction lies on
  the held ground beyond the abutment, not under or against the deck; a piece left shorter than
  `min_length_m` goes. A node on the bridge as mapped (where other bridge ways start or end, as
  OSM splits an interchange on a bridge at every node) is never such a junction, nor is a road
  passing under it.
  A slip road whose line starts or ends on a deck (OSM often draws its bridge into the main
  road's way) gets a deck as far as the main deck runs on in its direction; one merging where a
  deck ends gets one while it lies within that deck's footprint.
- *Tunnels* up to `tunnel_max_m` that a road line runs through (matched by geometry) keep its
  profile under the line between the portals; its corridor applies in full there, so the road
  does not ride over the tunnel's roof in the DEM.
- *Structures*: decks on one layer that touch (an interchange whose ramps join on the bridge,
  split by OSM at every node) are solved together. An end is an *abutment* unless the road runs
  on onto another deck of the structure (1.5 m and 5.5 m beyond it lie on one, so carriageway decks
  side by side that end together both have abutments); edge stretches lying on
  another deck are *open* (no kerb, railing or parapet).
- Vegagerðin's **bridge register**, WFS layer `gis:bru_bryr_2024_1` (points; same service, CRS
  and licence), gives each span its name, structure type (`GERD_VIRKIS`: girder, slab, frame,
  arch, suspension, truss), material (`EFNI_VIRKIS`) and deck width (`HEILDARBREIDD`, at most
  4 m more than the road's own). A register bridge of 10 m or more with no OSM way gets a span
  of its length centred on its point. Footbridges, culverts and underpasses, and old bridges
  beside the road (`SERLYSING` G, R, X) are skipped.
- ÍslandsDEM mostly holds the deck itself (a river meets an earth dam under the road), but sags
  on some long spans and overpasses. Deck heights are fixed at the abutments (the ground 1–8 m
  beyond each, carried on straight past the end of its line) and interpolated harmonically over
  the structure's decks (on a single deck: a straight line), raised towards the DEM where it
  holds the deck higher (at most 4 % of the distance to the nearest abutment).
- *Headroom*: a terrain model often fills the gap under an overpass. A road passing under a deck
  keeps its profile `underpass_clearance_m` (5 m) below it, ramping at `underpass_grade` (8 %);
  where the dip still reaches a road end, the roads meeting it there dip too.

> Bridges: **Bridges © Vegagerðin (Icelandic Road and Coastal Administration)**, CC BY 4.0;
> **Bridge spans © OpenStreetMap contributors**, ODbL

## 2. Running the pipeline

```bash
python -m venv .venv
.venv/Scripts/pip install -r pipeline/requirements.txt      # rasterio (bundles GDAL), numpy, pyproj, scipy
.venv/Scripts/python pipeline/build_terrain.py pipeline/regions/hengill.json [--source PATH] [--cache DIR]
```

(On Linux and macOS, use `.venv/bin/...`.) The run replaces the region's output folder, prints
the encoding and the tile counts, and checks that all neighbouring tiles share identical edge
samples. Then run `npm test`, which checks that the mesh, the height sampler and the Rapier
collider agree on the Hengill tiles.

## 3. Region configuration

```jsonc
{
  "name": "hengill",                       // output folder name, used by ?region=
  "title": "Hengill & Hellisheiði",       // shown in the game
  "source": {
    "path": "/vsicurl/https://ftp.lmi.is/gisdata/raster/IslandsDEMv1.0_10x10m_isn2016_zmasl.tif",
    "crs": "EPSG:8088",                    // optional override of the file's embedded CRS
    "dataset": "...", "attribution": "...", "license": "CC BY 4.0",
    "license_url": "https://creativecommons.org/licenses/by/4.0/", "url": "https://dem.gis.is/"
  },
  "target_crs": "EPSG:8088",               // metric projected CRS used by the game
  "center_lonlat": [-21.27, 64.055],       // or "bounds_lonlat": [west, south, east, north]
  "size_m": [20480, 20480],                // rounded up to whole root tiles
  "resolution_m": 10,                      // base-level sample spacing
  "tile_cells": 128,                       // cells per tile edge (power of two)
  "levels": 5,                             // pyramid levels: 10, 20, 40, 80, 160 m
  "spawn_lonlat": [-21.42, 64.035],
  "spawn_heading_deg": 40,                 // clockwise from north
  "landcover": "landcover/vistgerdir.json", // optional, relative to pipeline/
  "roads": "roads/vegagerdin.json",       // optional, relative to pipeline/
  "bareground": "bareground/bareground.json", // optional: buildings and trees out of the DEM first
  "flatten_roads": true,                  // default: rebuild road corridors (step 4)
  "nodata": { "max_search_px": 4, "fallback_elevation_m": -20.0 },
  "output": "public/terrain/hengill"
}
```

**Adding a region:** copy a region file and change `name`, `title`, `center_lonlat` (or
`bounds_lonlat`), `spawn_lonlat` and `output`. Run the pipeline and open
`/?region=<name>`. No game code changes are needed. Choose a spawn point on gentle ground: a
quick slope check with NumPy on the cached grid works well. A region of `tile_cells × 2^(levels-1)
× resolution` metres (20.48 km by default) has exactly one root tile. Larger or non-square
regions have several root tiles, which the game handles as a quadtree forest.

## 4. Processing steps

1. **Grid.** The region centre (or the bounds) is projected to `target_crs` and snapped to the
   source pixel-centre lattice when the source is already in that CRS and resolution. The extent
   is rounded up to whole root tiles. Samples are *points*: sample (i, j) lies at
   `X = originX + i·res`, `Y = originY − j·res`.
2. **Read and reproject** with `rasterio.warp.reproject` onto the base grid, plus a padding of
   2^levels samples so that every pyramid level has an apron. The resampling is nearest when the
   source and target lattices match exactly, otherwise bilinear (or average when coarsening).
   Remote sources go through GDAL `/vsicurl/`.
3. **Missing data.** Small gaps (≤ `max_search_px`) are interpolated with
   `rasterio.fill.fillnodata` (where its compiled module cannot be loaded, for example when an
   application control policy blocks it, a NumPy fallback does the same search: the inverse-distance-squared
   mean of the nearest valid sample in each quadrant; the build prints a note). Anything larger (open sea in ÍslandsDEM) is set to
   `fallback_elevation_m`, which is −20 m by default: below the sea plane at 0 m, and deep enough
   to avoid depth-buffer fighting with the water at long distances (the water step below gives
   it a sloping shelf). Each tile records its filled fraction in the manifest.
4. **Roads** (if configured). The lines are fetched for the region, classified by the rules,
   reprojected, joined where two sections of one class and name meet end to end (not where the
   line would turn back on itself), and simplified (0.3 m). With `bareground` configured (`bareground/bareground.json`, `demtiles/bareground.py`),
   buildings and trees are then taken out of the surface model, before anything is fitted to
   it:
   - OpenStreetMap building footprints are filled from the ground around them (normalised
     Gaussian convolution, finest scale first);
   - within 150 m of a building, a progressive morphological filter (Zhang et al. 2003) takes
     out what is left, such as unmapped buildings, garden trees and the smear beside houses.
     Its slope term is the terrain's own slope where that is steeper than 5%, so hillsides
     near cabins are left alone, and nothing comes down more than 10 m below the
     footprints-only fill. What it takes out is filled relative to a smooth trend of the
     footprints-only fill (`fill_trend_sigma`, 80 m), so convex ground does not sag;
   - inside OSM woods, the ground is a morphological opening over 90 m, lowered by at most 8 m;
   - ground is only lowered, and natural terrain away from buildings and woods is not touched;
   - road corridors (half width + 5 m) are left to the footprint fill only, because to the
     filter a bridge deck or an embankment looks like an object; town streets
     (`unprotected_classes`) have no embankments, so they are filtered like any ground, and near
     buildings their ground is at most an opening over 50 m (`street_opening_cells`): between
     houses the 10 m model rarely sees the street.

   **Lidar ground** (`lidar` in `bareground.json`, `demtiles/lidarground.py`; `enabled`, on in `sw`).
   Where a licence allows, surveyed contour lines then replace the bare ground, still
   before roads are fitted: Reykjavík's 2023 lidar contours (LUKR, 0.5 m interval, `interval_m`),
   used with the city's permission. They are fetched once (cached in `data/cache/`), resampled
   every `step_m` and triangulated once for the whole region, so overlapping root windows get the
   same heights. A sample is covered inside a triangle whose longest edge is at most `max_edge_m`
   and within `max_distance_m` of a contour point (no bridging over the sea or past the survey's
   edge); the lidar's weight rises from 0 at the edge of the coverage to 1 at `feather_m` inside
   it. `holdout_every` N > 0 leaves out the contours whose level index
   `round(Z / interval_m) % N == 0`, so that `check_ground.py` can score the result on contours
   the build never saw: such a build is for measuring only, never ship it. The manifest's
   `bareGround.lidar` carries the attribution (shown in the HUD and the menu) and the holdout.
   Root (5, 13), held-out contours (N = 10): RMSE 1.66 → 0.78 m, over 3 m off 5.9% → 1.0%.

   The manifest's `bareGround` credits OpenStreetMap for the shapes. With bridges configured, the spans are found and their deck profiles taken from
   the DEM (see 1c), and the **ground under each deck is lowered** first: every sample within
   the deck's half width + `side_margin_m` (4 m), inside the span, goes down to the line between
   the ground beside the deck on either side (the lowest of three samples 0, 4 and 8 m out),
   and at least `clearance_m` (1.5 m) below the deck mid-span, fading in from the abutments.
   Samples within one grid cell of a span end only come down to the deck height (an abutment):
   lowered further they would drag the surface just beyond the end below the deck.
   Rivers then run on under the bridge and a lower road passes beneath at its own level. Samples
   are only lowered, and never by another deck beyond an abutment. The ground from half a cell
   inside each abutment to a cell beyond it is held against the corridors (a lower road's side
   slopes would sink the approach). After the corridors, the ground along each road dipping under
   a deck is lowered to its dip once more, with walls a cell wide; each structure is then tilted
   so its abutments meet the road surface just beyond them (where a corridor fades back to the
   DEM in a gully, the ends would otherwise be steps), the ground under it is kept `clearance_m`
   below once more (a road beside the bridge may have raised it; beside the deck only at most at
   its height, or a carriageway running alongside would get a ditch in its edge), and roads under a deck that
   came down are lowered again. Last, the samples within half a cell of each abutment are set to
   its height, blending back over two cells beyond and a cell beside the deck, and those up to a
   cell and a half inside are raised to just under the deck, except on a lower road's flat zone:
   the game interpolates the grid in triangles, and the road leaving the deck lies on triangles
   reaching that far back. Seated samples are held, so a lake bed under the bridge is not lowered
   there. The log reports the largest end corrections and the headroom. The DEM is often off around roads: embankments, ditches and cuttings are
   blurred into the 10 m samples. So the **road corridors are rebuilt** in the base grid, one
   class at a time, major roads first (on a span the profile follows the deck heights, and no
   corridor or verge is applied; the game draws the deck and makes it solid):
   - **Profile.** Heights are sampled every 2.5 m along the centreline from the current grid,
     which already holds the more major roads, so minor roads meet them at junctions. They are
     fitted with a robust **Whittaker smoother**: least squares with a penalty on the second
     difference.
     - The class's `wavelength` sets the strength: bumps shorter than about 500 m are removed on
       motorways, 300 m on paved roads and 70–100 m on tracks.
     - The fit is reweighted iteratively. DEM points below the profile (ditches, gullies) count
       less than points above it; for town streets the other way round (`fit_below`,
       `fit_above`): there what sticks up is roofs and trees.
     - It is solved under the class's `max_grade` (6% on motorways and roundabouts, 8% on trunk
       roads, ramps and arterials, 10–16% on streets, 20–25% on tracks): a step in the DEM
       becomes a ramp no steeper than the road could be (ADMM, one banded solve per iteration).
     - Line ends are pinned to the grid.
   - **Flat zone.** Every sample within half the width + `shoulder` + `cover` × sample spacing
     takes the profile height. With cover = 1, every 10 m grid triangle the car can touch is
     level across the road and follows the smooth profile.
   - **Transition.** The corridor then blends back to the DEM over `blend` metres. For deep cuts
     and high fills the blend widens to `slope` × the height change (an embankment slope of
     1:2).
   - **Overlaps.**
     - Where corridors of one class overlap (switchbacks, parallel carriageways), the nearest
       road decides.
     - Samples in the flat zone of a more major road keep that road's surface.
   - **Limit.** Where the profile is more than `max_change` (8 m; 2–2.5 m for tracks) from the
     DEM at the centreline (bridges, gorges), the correction fades out, so the surface never
     moves far from the official data.

   On Hengill this changes about 68,000 samples, by 0.7 m on average.

   Smoothness of the drivable level-0 surface along the roads, before and after, as the 95th
   percentile of vertical curvature in 1/km (1000 ÷ vertical curve radius in m):

   | Class | Before | After |
   | --- | --- | --- |
   | Trunk roads | 5.0 | 0.9 |
   | 2+1 road | 5.3 | 1.3 |
   | Paved roads | 13.7 | 2.0 |
   | Tracks | 16–20 | 4–8 |

   The cross slope is under 0.3 % on paved roads. Measure a region with `python pipeline/check_roads.py <region>`.

   **Retaining walls.** For classes with `wall_height` (urban-scale main roads, town streets),
   where the ground beside the corridor lies at least that far above (cut) or below (fill) the
   road, that side ends in a one-cell step instead of a slope (`set_walls`, before the class's
   corridors; `wall_lines` after all of them keeps the walls that still hold ¾ of the height).
   The ground is probed just beyond the step and one cell further out, taking the higher, so a
   cut wall's cap is not below the ground behind it. With `walls.urban_only` (the default) walls
   stand only within `walls.building_m` (60 m) of a bare-ground building footprint, so rural
   cuttings and embankments stay slopes; without footprints there are no walls.

   **Verges.** The step also returns a "roadside" field: negative within each class's `roadside`
   width beyond the road edge (1.5–4 m) and on cut and fill slopes that changed by more than
   1.5 m. In the land-cover step it turns those 5 m pixels into the `roadside.material`
   (`gravel`), except for water, sea and urban areas, so main roads get gravel verges.

   Every pyramid level is built from the rebuilt grid.

   **4b. Water** (`demtiles/water.py`, settings in `pipeline/water/water.json`, after the land
   cover is known and before the pyramid). ÍslandsDEM gives lake and river surfaces, not beds,
   and the sea has no data. The sea is the low (≤ sea level + `sea_margin_m`) area that is missing
   or has a sea material; inland water is the rest of the `water` material. The inland surface
   is the DEM within the water, median-filtered (the 10 m DEM holds whole metres, so rivers come
   in 1 m terraces) and smoothed over 9×9 cells (at least `min_above_sea_m` above the sea), and
   the bed goes down by `shore_slope` (6 cm) per metre from the shore, at most `max_depth_m`
   (4 m), except in road corridors (fords; not under bridge decks). **Falls** keep their drop:
   within `fall_radius_m` of an OpenStreetMap waterfall node, where neighbouring water samples
   differ by `fall_drop_m` (3 m), and on bridged gaps, the surface is smoothed over 3×3 cells only
   (feathered into the wide smoothing), and the ground under it goes down just 0.3–0.8 m, so the
   drop shows as water over the rock. The 10 m DEM spreads a fall over a ramp of a few cells:
   where the water drops 3 m within `fall_cells` (2), each sample takes the nearer of the levels
   above and below, which gathers the drop into a step (on drops taller than `fall_full_m`, 10 m,
   only samples within `fall_snap_m`, 2 m, of a level move, so a tall cascade is not lifted far
   above its gorge); the ground is carved under the lowered samples. The land cover often calls a fall or a gorge rock, which
   would cut the river there: OSM river and stream lines **bridge** gaps of up to `bridge_cells`
   (8) samples whose ends both touch water (or one end, at a fall). The OSM ways come from the
   country extract (cached as `data/cache/osm-water-*.json`) and are credited in the manifest's
   `water.sources`. Missing sea
   gets a shelf falling `sea_slope` (5 cm) per metre from the coast to the fallback depth. The
   sea surface is sea level; one ring of cells beyond the shore takes the neighbours' surface (never above its own ground), so
   the water mesh meets the bank. The surface is filtered down the pyramid with a masked tent.
   The beds are estimates (Þingvallavatn is 114 m deep, not 4 m), until real bathymetry exists.

   Regions built before format 4 can be reworked without rasterio or pyproj:
   `python pipeline/rework_water.py pipeline/regions/<region>.json --source <copy of the v3 tiles>`
   stitches the level-0 heights back together, finds the road corridors from the road files, runs
   the water step and rewrites the pyramid, keeping each level's land cover.
5. **LOD pyramid.** Each level is the previous one filtered with a separable [1 2 1]/4 tent
   filter and decimated by two. Level-L samples sit exactly on base-lattice points, so tile
   corners line up across levels.
6. **Encoding.** All levels share one encoding: `height = offset + value × scale`, where `offset`
   is just below the minimum elevation and `scale` is the smallest of 0.01, 0.02, 0.05, 0.1 … 1 m
   that fits the range in 0…65534. 65535 is reserved for nodata (the pipeline currently always
   fills, so it is not used). Hengill gets 0.02 m steps; Reykjanes gets 0.01 m.
7. **Land cover** (if configured; road verges from step 4 become gravel). The class raster is reprojected with nearest-neighbour onto a
   lattice at half the base spacing (5 m) whose pixel centres include every base sample, and
   mapped to material ids. Each level-*L* sample takes the **most common material in its
   footprint** (a window of 2^(L+1)+1 fine pixels), so coarse levels show the dominant cover
   instead of an aliased point sample. Boundary blending is left to the game.
8. **Tiles.** See the format below. Edge samples are duplicated in both neighbours. The apron is
   the neighbour's next sample (or edge-replicated at the region boundary).
9. **Manifest and verification.** `manifest.json` is written, every tile is decoded again, and
   the shared edges and aprons of all neighbouring tiles are compared for every layer.

Negative elevations are supported throughout (in the encoding offset, the sea plane and the game
logic). A future bathymetry raster, or a merged land and sea DEM, goes through the same steps.

## 5. Output format (`public/terrain/<region>/`)

```
manifest.json
roots/0_0.json              finer tile index for root (0, 0)
0/0_0.bin … 0/15_15.bin     level 0 (10 m), 16 × 16 tiles
1/…                         level 1 (20 m),  8 × 8
…
4/0_0.bin                   level 4 (160 m), 1 tile
roads/0_0.bin               road lines of root tile (0, 0), if the region has roads
rails/0_0.json              guard rails of root tile (0, 0), if build_rails.py has run
markings/0_0.json           road marking lines and painted shapes of root tile (0, 0), if build_markings.py has run
surfaces/92_215.bin         road surface polygons and lines of base tile (92, 215), if build_surfaces.py has run
trees/44_104.bin            surveyed trees of 2.56 km block (44, 104), if build_trees.py has run
```

Tile files are `<level>/<x>_<y>.bin`. Here x counts tiles eastwards and y southwards from the
region's north-west corner. A tile covers `n = tile_cells + 3` samples per edge (131 by default:
the tile samples plus a one-sample apron on every side), row-major from north to south.

**Tile file, format version 4:** a gzip stream (decoded in the browser with
`DecompressionStream`; served as plain binary, so no server configuration is needed) containing:

1. `n²` bytes: the low bytes of the predicted heights;
2. `n²` bytes: their high bytes;
3. `n²` bytes: material ids, only if `tiling.layers` includes `"material"`;
4. `2n²` bytes: the water surface, low then high byte planes in the height encoding, not
   predicted; 65535 where there is no water. Only if `tiling.layers` includes `"water"`.

The heights are `uint16` values passed through a 2D predictor before splitting into byte planes:
each value is stored as `value − (left + up − upleft)` modulo 2^16 (row 0 uses its left
neighbour, column 0 its upper neighbour). Splitting the bytes and predicting halves the
compressed size. Decoding: `decodeTile()` in `src/terrain/heightGrid.ts`; encoding:
`encode_tile()` in `pipeline/demtiles/writer.py`.

A 20 km region is 341 tiles, about 6–7 MB with land cover (20 kB per tile; the format-1 tiles
were 34 kB each without land cover).

**Road files** (`roads/<x>_<y>.bin`, one per root tile with roads; 13–24 kB for the current
regions): gzip of compact JSON:

```json
{"names": ["Hringvegur", …], "roads": [{"id": 3, "c": 1, "n": 0, "p": [x0, z0, dx1, dz1, …]}],
 "bridges": [{"r": 3, "k": 0, "m": 0, "w": 95, "n": 4, "p": [x0, z0, y0, dx1, dz1, dy1, …]}]}
```

`c` is the class index in `manifest.roads.classes` and `n` an index into `names` (−1 for none).
`p` holds integer decimetres relative to the grid origin (x east, z south), delta coded. A road
is stored whole in every root tile its bounding box overlaps; the game clips it per tile.
`bridges` (if configured) are the spans of those roads: `r` the road id, `k` and `m` indices into
`manifest.roads.bridges.kinds` and `materials`, `w` the deck width in decimetres, `n` the name,
and `p` deck centreline points every 4 m (decimetres, and the deck height in centimetres), delta
coded. Optional: `g` the structure (decks with the same `g` touch), `o` open edge stretches
(`side, from, to`…: side +1 left / −1 right of the road's direction, from and to in decimetres
from the deck's start) and `e` inner ends (bit 1 the start, bit 2 the end: no abutment). Parsing: `parseRoadFile()` in `src/terrain/roads.ts`.
Optional `walls` (retaining walls, classes with `wall_height`): `{"r": road id, "k": +1 cut / −1
fill, "p": [x, z, top, bx, bz, …]}`: the wall face's line (decimetres), its top (centimetres) and
the far edge of the level cap over the corridor's one-cell step on that side (`set_walls`,
`wall_lines` in `roads.py`), delta coded. Drawn in `src/terrain/walls.ts` (visual only), whether or not the region has bridges.

**Rail files** (`rails/<x>_<y>.json`, plain JSON, a few kB per root tile):
`{"version": 1, "units": "dm", "kinds": ["beam", …], "rails": [[id, kind, median, x0, z0, x1, z1, …]]}`
with absolute decimetres from the grid origin (not delta coded). Like roads, a rail is stored
whole in every root tile its bounding box (± 5 m) touches. Parsing: `parseRailFile()` in
`src/terrain/furniture.ts`.

`manifest.json` (fields used by the game):

| Field | Meaning |
| --- | --- |
| `format`, `version` | `"hringurinn-terrain"`, `4` (the game also reads 3, without water) |
| `name`, `title` | Region identifiers |
| `crs.code`, `crs.proj4` | Projected CRS (EPSG code and PROJ string, used by proj4 in the browser) |
| `source.*` | Dataset, attribution, licence, URL, file |
| `grid.originX/Y` | Projected coordinates of the north-west sample |
| `grid.resolution`, `cellsX/Y` | Base spacing (m) and region size in cells |
| `grid.bounds`, `boundsLonLat` | Projected and geographic extent |
| `tiling.tileCells`, `apron`, `levels`, `rootTilesX/Y`, `path` | Tile layout and URL template |
| `tiling.layers` | `"height"`, then optionally `"material"` and `"water"` |
| `encoding.scale`, `offset`, `noData` | `uint16` → metres |
| `encoding.compression`, `predictor` | `"gzip"`, `"2d"` |
| `landcover` | `null`, or the land-cover dataset, attribution, licence and `materials` (names indexed by material id) |
| `roads` | `null`/absent, or the road dataset, attribution, licence, `downloaded` date, `path`, `classes` (`name`, `surface`: paved/gravel/track, `width` in m) |
| `roads.bridges` | absent, or the bridge register's dataset, attribution, licence and `downloaded`, `sources` (the register and OSM), `kinds`, `materials` and `count` |
| `rails` | absent, or the guard-rail dataset, attribution, licence, `downloaded`, `path`, `kinds`, `roots` (`[x, y, count]`) and `count` |
| `elevation.min/max` | Range over all levels |
| `seaLevel`, `fallbackElevation` | Sea plane height and the value used for missing data |
| `water` | absent, or how the beds were estimated: `beds` note, `shoreSlope`, `maxDepth`, `seaSlope`, and `sources` (OSM's rivers and waterfalls: dataset, attribution, licence, `downloaded`) |
| `spawn.x/y/elevation/headingDeg` | Spawn point in projected coordinates |
| `roots` | `[x, y, minHeight, maxHeight, filledFraction, roads]` per available root. The last field indicates a road file. |
| `tiling.rootPath` | Template for fetching each root index on demand |
| Root index `tiles["<level>"]` | `[x, y, minHeight, maxHeight, filledFraction]` per tile (missing entries = no tile) |

To change the format in an incompatible way, bump `FORMAT_VERSION` in
`pipeline/demtiles/__init__.py` and the version check in `src/terrain/manifest.ts`.
