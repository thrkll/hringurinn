# Research: building looks and trees from imagery, as offline attributes

Step 6 groundwork (see [terrain-truth-and-imagery.md](terrain-truth-and-imagery.md) §3, §5). The game
stays stylised: no photo is shipped. The pipeline reads aerial imagery once and stores a few small
attributes per building plus a tree layer. Measured 2026-12-27.

## Sources found

| Source | What | Resolution, date | Licence | Notes |
|---|---|---|---|---|
| Náttúrufræðistofnun national orthophoto | ~1 km GeoTIFF tiles, **RGB + NIR**, 4000×4000, LZW, one row per strip, EPSG:8088 (our CRS) | 25 cm; capture Aug 2025 (index field `dags`); 10 cm planned for the capital area | CC BY 4.0 under NÍ's open-data policy (not yet stated on the orthophoto itself) | Index: WFS `loftmyndir:grunnkort_loftmynd_nidurhal` on `https://gis.natt.is/geoserver/wfs` (path, date, size, quick-look). 17,211 tiles so far, regions **NE, SE, HI only**: **no Reykjavík or SW yet** |
| Same, WMTS `grunnkort-loftmynd` on `gis.natt.is/mapcache` | Tiled view | — | — | Empty, transparent tiles over Reykjavík. Rows count from the bottom |
| Panoramax (api.panoramax.xyz) | Street-level photos | 81 photos in central Reykjavík (2018–2025, one contributor), none in Egilsstaðir | etalab-2.0 (≈ CC BY) | Far too sparse for façades |
| Mapillary | Street-level photos | Good coverage on Reykjavík streets (from memory, not checked: the API needs a token) | CC BY-SA 4.0 | Share-alike, plus façade segmentation work. Not worth it for a stylised look |

The NATT-26002 report PDF could not be read as text. The licence and the attribution wording should
be confirmed with NÍ. Proposed attribution: "Loftmyndir © Náttúrufræðistofnun Íslands (CC BY 4.0)",
in the manifest and HUD wherever a derived attribute is used.

**Street level, short answer:** not practical. Panoramax is almost empty here. Mapillary is
share-alike, uneven and oblique, and it would need façade detection and occlusion handling. Wall
colours stay with OSM `building:colour` and the existing per-kind palette.

## Prototype (`pipeline/fetch_imagery.py`, analysis in a scratch script)

`fetch_imagery.py` finds the tiles for a lon/lat box in the WFS index. It range-reads the TIFF
header and only the strips it needs, and decodes LZW in pure Python. GDAL is not needed: rasterio's
DLL was blocked by Windows Application Control on this machine during the test. Everything is cached
in `data/cache/imagery`. Config: `pipeline/imagery/orthophoto.json`.

The test area is central Egilsstaðir (450 × 475 m, 0.25 m/px). Reykjavík was not possible because it
is not covered yet. The analysis:

- **Roofs:** rasterise each OSM footprint, shrink it by 1 m, drop the darkest 25 % of pixels (shadow)
  and clipped or very dark ones. Take the median in CIELAB and snap it to a curated palette of 12
  colours. A building counts as "confident" if ΔE to the palette entry is under 25 and the median
  spread is under 18.
- **Trees:** NDVI from the NIR band > 0.25, NIR texture (std over 3 m) > 11, then a morphological
  close and open. Buildings and 4 m road buffers are excluded. Patches under 4 m² are dropped. Tree
  points are the peaks of the distance transform, at least 4 m apart and at least 1 m inside the
  crown.

Results: 105 buildings, all sampled, **100 confident (95 %)**. None had an OSM `roof:colour` tag.
Palette counts: light grey 38, white 30, dark grey 9, light red 7, ochre 5, green 4, brown 4,
black 2, teal 1. Canopy covers 18 % of the crop, with 2,747 tree points (128/ha).

Seen in the preview: red, green, dark and white roofs come out right. Some pale blue roofs fall into
light grey, so the palette needs a light blue entry. Relief displacement shifts tall roofs by about
1 m from their footprints (the orthophoto is not a true ortho), which the 1 m shrink mostly absorbs.
Woods on lawns and in gardens are found well. Dense, uniform forest is patchy: low texture is the
weak cue, so use OSM woods polygons there, which the game already has. Run time is 40 s to fetch
(about 2 MB of strips) and 3 s to analyse.

## Proposal

1. **Roof colour: no format change.** Building files already carry `roof` (0xRRGGBB or -1), and
   `Buildings.ts` uses it when it is ≥ 0. Where OSM has no `roof:colour`, `build_buildings.py`
   writes the palette entry's sRGB and sets flag bit 5 ("roof colour from imagery"), so the renderer
   can tone it like the per-kind palette (not like a tagged colour) if needed. An optional `confidence`
   cut-off goes in the region JSON.
   Size: about 6 extra characters per building. For sw (72,739 buildings, 8.6 MB raw) that is about
   +0.45 MB raw and well under +0.1 MB gzipped, because the values repeat.
2. **Roof shape (later):** a gable shows as two halves with different brightness along the longer
   axis (sun and shade). That could confirm or override the current four-corner gable guess. It is
   not prototyped.
3. **Wall colour:** not from imagery (see above).
4. **Tree points layer:** `trees/{x}_{y}.bin` per root tile, gzip. Per tree: uint16 x and z
   in 0.4 m steps from the root tile's corner (sw roots are 20.48 km, which is 51,200 steps) and a
   uint8 crown radius in 0.1 m. That is 5 bytes before gzip. Rendered as instanced stylised trees by the existing scatter, within the GPU budget.
   Density: about 130/ha in leafy town areas. For the sw built-up area (about 100–150 km² of towns,
   mostly not leafy), estimate 0.3–1 M trees, which is 1.5–5 MB. Thin to crowns ≥ 2 m radius and
   apply a distance LOD in the scatter, or keep only trees outside OSM woods (woods already get
   procedural trees).
5. **Pipeline cost:** about 35 MB per 1 km tile if downloaded whole. Range reads over building rows
   cut that roughly in half in towns. Cache in `data/cache/imagery`, never commit, and run once per
   region release.
6. **Attribution:** a `imagery` source block in the manifest (from `pipeline/imagery/orthophoto.json`)
   and a HUD credit line.

## Decisions for the user

- Wait for NÍ's SW / capital-area capture (10 cm, 2026), or use other imagery for Reykjavík now
  (Reykjavík city's own orthophoto: licence unknown). Until then this works for NE/SE towns only.
- Ask NÍ to confirm the licence and the attribution wording for the orthophoto.
- Tree layer: all detected trees (a few MB per region) or only trees outside OSM woods (smaller).

## Reykjavík's own orthophoto (found 2026-12-27)

LUKR publishes a 2025 orthophoto of the whole city as an ArcGIS MapServer
(`https://lukrgatt.reykjavik.is/server/rest/services/Loftmynd_2025/Lotmynd_2025/MapServer`,
EPSG:3057, dynamic `export`, extent x 353 210–384 000, y 396 000–427 000). With the city's
permission it fills the gap until Náttúrufræðistofnun's capital-area capture arrives; the other
towns' imagery comes from Loftmyndir ehf (permission granted; delivery format still to agree).

## Status (2026-12-27): roof colours in the pipeline

`pipeline/demtiles/imagery.py` with `pipeline/imagery/roofs.json`, used by `build_buildings.py`.
The palette match above (nearest colour within ΔE 25) left most of Reykjavík's bright, orange-red
roofs unmatched on the city's photo, so each pixel now votes for a colour family (greys by
lightness, colours by hue band) and the roof takes the family at least 45% of its pixels share
(70% for green, against trees). Vesturbær test (2 401 footprints): 84% coloured at 1 m (87% at
0.5 m, for four times the download), mostly white and light grey, then red, light blue, teal.
The city's service returns PNG only (Paeth-filtered); it is decoded with NumPy, no imaging
library. 1 m keeps all of Reykjavík to about 140 tiles (1.2 GB, cached).
