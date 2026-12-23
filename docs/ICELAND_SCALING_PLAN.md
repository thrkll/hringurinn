# Scaling to the whole of Iceland: analysis

Status: analysis (task 10, 2026-12-23), updated the same day after the Reykjavík and Golden
Circle world (`sw`, 18 root tiles) was built. Phase 1's multi-root manifest now exists, and
overlay data is dropped when far away. Figures measured on this repository are marked
*measured*. Estimates are marked *est.*, and prices are list prices from memory that need
checking before any decision.

## 0. How the world is organised (summary)

- **One national grid.** Everything sits on the ÍslandsDEM lattice in ISN2016 / Lambert 2016:
  26 × 19 root tiles of 20.48 km cover the country (532 × 389 km). A world's manifest lists the
  roots it has; `sw` lists 18 of them. The country is the same manifest with ~250 roots
  (roots that are entirely sea are not written).
- **Per root:** a pyramid of terrain tiles (10–160 m samples, 341 files) and one file each for
  roads, buildings, town ground and street lamps. Everything is addressed by root position.
- **In the game only what is near exists:** the quadtree picks tiles within the view distance,
  heights are cached up to a fixed count, colliders exist around the car, overlays load within
  their load radius and are dropped beyond it + `config.overlays.keep` (3 km). The floating
  origin keeps coordinates small. The cost per frame does not depend on the world's size.
- **The game code knows no region:** CRS, roots and attributions come from the manifest.

## 1. Data sources and licences

| Layer | Source | Licence | National size (est.) | Notes |
| --- | --- | --- | --- | --- |
| Elevation | ÍslandsDEM v1.0 (Náttúrufræðistofnun Íslands), 10 m used today | CC BY 4.0 | ~3 GB source GeoTIFF; read by windows over HTTP | A finer (2 m) product may exist: worth asking. 10 m is enough for driving if the roads are flattened as now. |
| Land cover | Vistgerðakort Íslands, 5 m, WCS | CC BY 4.0 | several GB raster | 470 WCS calls for the country is heavy on their server: ask for the national file. |
| Roads | Vegagerðin WFS (state network + roads in nature) | CC BY 4.0 | ~20–40 MB GeoJSON | One national download. Town streets are missing: OSM fills that (ODbL). |
| Buildings | OpenStreetMap (Overpass) | ODbL 1.0 | ~150 k footprints, ~15 MB processed | Use a Geofabrik Iceland extract, not Overpass, for the whole country. The derived files stay ODbL. |
| Place names | OSM today; Örnefnagrunnur (Landmælingar) next | ODbL / CC BY 4.0 | a few MB | The official database is far richer. |
| Bathymetry (optional) | Hafrannsóknastofnun / EMODnet | check | – | Only for the sea and lakes, later. |

Every source is free and open. The obligation is attribution, which is already in the HUD,
manifest and credits, plus ODbL share-alike for files derived from OSM.

## 2. Total size

- *Measured (`sw`, 18 roots, 2026-12-23):* 117 MB in 5,835 files: terrain levels 0–4 106 MB
  (76 MB of it the 10 m level), buildings 8.3 MB (the capital area), town ground 2 MB, roads
  0.9 MB, street lamps 0.6 MB. *Est. for the country:* 1.5–2 GB in about 80,000 files.

- *Measured:* Hengill (20.5 × 20.5 km, five levels from 10 m to 160 m, heights and materials)
  is 7.4 MB on disk; 70 % of that is the 10 m level. Reykjanes, which is part sea, is 6.3 MB.
  Roads 24 kB, buildings 180 kB, places 4 kB per region.
- Iceland's bounding grid is about 520 × 370 km, roughly 470 root tiles of 20.5 km, of which
  about 55 % is land. *Est.:* **2–2.5 GB in total, about 160,000 tile files** (341 per root).
  Roots that are entirely sea can be skipped; the manifest already records how full each root is.
- Per player: the app is 5.8 MB at first load (*measured*; Rapier is 1.7 MB of that, gzipped).
  The test route (the spawn plus four jumps across the region) streamed 3.4 MB more (*measured*).
  *Est.:* about 40–60 MB per hour
  of driving at 90 km/h, since a new corridor around 24 km wide streams in, coarse far away and
  fine near the car.

## 3. Streaming, LOD, precision, caching

- **Already generic:** the manifest has a root-tile grid (`rootColumns`, `roots`), tiles are
  addressed per level, the floating origin re-centres the scene, physics colliders exist only near
  the car, and nothing hard-codes the region. Many roots in one manifest work (`sw`).
- **Memory on long drives (done):** roads, buildings, town ground and lamps drop a root tile's data
  when the camera and car are more than its load radius + 3 km away; the tile workers keep the
  nine most recent road files. *Measured:* after garbage collection the heap is ~130 MB at
  Gullfoss and returns to the same ~260 MB in Reykjavík on every round trip.
- **Still missing:** 2–3 levels above the root (320–1280 m) for distant mountains beyond the
  16 km view, a pre-rendered country overview map (the minimap draws from loaded terrain), and
  per-root place files once the official place names (tens of thousands) replace OSM's.
- **Precision:** with the floating origin, coordinates stay within ~1 km of the camera, so float32
  meshes and Rapier are fine anywhere in the country. Depth precision (1 m near plane, 14 km far)
  is fine. Projected coordinates must stay in float64 (they already do, in GeoReference).
- **Caching:** tiles are immutable per format version. Serve them under a versioned path with
  `Cache-Control: immutable` and one year of max-age, and add a service worker cache, so that
  revisits and repeat drives cost nothing. A changed region gets a new version directory.
- **File count:** 160 k small files hit host limits (Cloudflare Pages: 20 k files per site;
  GitHub Pages: 1 GB per site). Pack each root into one archive read with HTTP range requests
  (a PMTiles-style index), so the country becomes about 470 files. Any static host or object
  store serves range requests.

## 4. Hosting cost per month (*est.*, at ~3 sessions of 30 min per player)

| Players / month | Transfer | Requests | Cloudflare R2 (free egress) | AWS S3 + CloudFront | Netlify / GitHub Pages |
| --- | --- | --- | --- | --- | --- |
| 100 | ~10 GB | ~0.5 M | **$0** (free tier) | ~$1 | free |
| 1,000 | ~100 GB | ~5 M | **$0–1** | ~$9 | at the free bandwidth limit (~100 GB) |
| 10,000 | ~1 TB | ~50 M | **~$15** (reads above 10 M, plus 2.5 GB of storage) | ~$85 | paid plan or not allowed |

With range-request archives the request count falls about tenfold. Browser caching of the app
and of revisited terrain lowers transfer further. Running cost stays negligible on a host with
free egress; egress pricing is the only thing that scales badly.

## 5. Generate on the device or download?

- **Download** what is measured and not derivable: heights, land-cover classes, road centrelines
  and classes, building footprints and heights, names. These compress well: 16-bit heights with a
  2D predictor and gzip, as now.
- **Generate** whatever is cheap and deterministic: meshes, normals, skirts, road ribbons and
  their flattening already applied to heights, rocks and trees seeded from land cover, building
  geometry from footprints, detail textures, sky and weather. This is what keeps downloads at
  kB per km² rather than MB.
- Don't: per-tile aerial imagery (hundreds of GB, licences, against the light look), or
  server-side rendering.

## 6. Phased approach

1. **South-west (done as `sw`, 18 roots):** multi-root streaming and dropping far data work.
   Still to do here: a packed archive per root and hosting outside git (GitHub Pages allows a
   1 GB site, and gigabytes of tiles do not belong in the repository), then the streaming test
   in section 7.
2. **The south and west,** about 100 roots: the national road and building downloads, and a
   pipeline that runs root by root, resumable, ideally in CI.
3. **The whole country,** about 470 roots: official place names, F-roads, a country minimap and
   seasons.
4. **Polish:** a service-worker cache, "download this area for offline use", and a lower preset
   for phones.

## 7. The riskiest assumption and the smallest experiment

**Assumption:** a multi-root world streams smoothly at driving speed, with no "Loading terrain…"
stops when crossing root edges at 120 km/h, from a cheap static host, at the estimated 40–60 MB
per hour.

**Experiment (about 1–2 days):** build a 3 × 1 root strip with the existing pipeline: Hellisheiði
→ Selfoss → Þjórsá, 60 × 20 km, crossing two root edges on the Ring Road. Teach the loader to
read three roots. Serve the result from a free R2 bucket or Pages with a 300 ms / 10 Mbit
throttled connection. Then let the baseline script drive the Ring Road end to end at 120 km/h and
record:
- pauses (time with `paused = true`);
- bytes per km;
- peak memory;
- frame-time spikes at root edges.

If the drive pauses, the fix is predictive loading along the road ahead, which is good to know
before building 470 roots.
