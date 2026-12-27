"""Building footprints for a built region: OpenStreetMap via Overpass (cached), projected to the
region's CRS, simplified, classified and given heights, written to <output>/buildings/{x}_{y}.json
(one file per root tile, by each building's first point) and recorded (with attribution and the
list of files) in the region's manifest.json. Run after build_terrain.py:

    .venv/Scripts/python pipeline/build_buildings.py pipeline/regions/hengill.json

Output format (each file): {"version": 3, "units": ..., "kinds": [...], "claddings": [...],
"buildings": [[kind, height_dm, roof_dm, flags, wall, roof, x0, z0, x1, z1, ...], ...]} with
coordinates in decimetres from the grid origin (x east, z south), outer ring without the closing
point, counter-clockwise seen from above. roof_dm > 0 means a gable roof of that height on a
four-cornered footprint (its ridge along the longer sides' direction), 0 a flat roof. Heights are
from the top of the ground under the footprint. flags: bit 0 a shop front on the first wall
(x0, z0 → x1, z1; the ring starts there), bit 1 shop fronts on every wall, bits 2–4 the wall
cladding from building:material (1-based index into "claddings", 0 = not tagged), bit 5 the roof
colour comes from aerial imagery. wall and roof are the tagged building:colour and roof:colour as
0xRRGGBB, or -1; where OSM has no roof colour, `roof_imagery` (pipeline/imagery/roofs.json,
demtiles/imagery.py) may give one from an orthophoto.
"""
from __future__ import annotations

import argparse
import gzip
import datetime
import json
import sys
import time
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree
from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles.imagery import load_roof_config, roof_colours  # noqa: E402
from demtiles import osmpbf  # noqa: E402
from demtiles.roads import overpass_tiled  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def fetch(cfg: dict, bbox: tuple[float, float, float, float], cache: Path) -> dict:
    """Buildings in a lon/lat bbox: from the local OSM extract if one is configured (see
    demtiles/osmpbf.py), else from Overpass (fetched in tiles and cached)."""
    if cfg.get("extract"):
        path = osmpbf.extract(cfg["extract"], cache)
        elements = osmpbf.query(path, lambda t: "building" in t, bbox, lambda t: "building" in t)
        return {"elements": elements, "osm3s": {"timestamp_osm_base": osmpbf.timestamp(path)}}
    template = ('[out:json][timeout:300];(way["building"]({bbox});'
                'relation["building"]["type"="multipolygon"]({bbox}););out geom;')
    return overpass_tiled([cfg["overpass"], *cfg.get("overpass_mirrors", [])], template, bbox, cache, "osm-buildings")


def rings(el: dict) -> list[tuple[list[tuple[float, float]], dict]]:
    """Outer rings (lon, lat) of a way or multipolygon relation, with its tags."""
    tags = el.get("tags", {})
    if el["type"] == "way":
        g = el.get("geometry") or []
        return [([(p["lon"], p["lat"]) for p in g], tags)] if len(g) >= 4 else []
    out = []
    for m in el.get("members", []):
        if m.get("role") == "outer" and m.get("geometry") and len(m["geometry"]) >= 4:
            out.append(([(p["lon"], p["lat"]) for p in m["geometry"]], tags))
    return out


def simplify(xy: np.ndarray, tol: float) -> np.ndarray:
    """Douglas–Peucker on a closed ring (without the closing point)."""
    n = len(xy)
    if n <= 4:
        return xy
    # Split at the point farthest from the first, then simplify both open chains.
    far = int(np.argmax(((xy - xy[0]) ** 2).sum(1)))

    def dp(pts: np.ndarray) -> list[int]:
        keep = [0, len(pts) - 1]
        stack = [(0, len(pts) - 1)]
        while stack:
            a, b = stack.pop()
            if b <= a + 1:
                continue
            d = pts[b] - pts[a]
            L = np.hypot(*d) or 1e-9
            seg = pts[a + 1:b] - pts[a]
            dist = np.abs(seg[:, 0] * d[1] - seg[:, 1] * d[0]) / L
            i = int(np.argmax(dist))
            if dist[i] > tol:
                keep.append(a + 1 + i)
                stack += [(a, a + 1 + i), (a + 1 + i, b)]
        return sorted(keep)

    first = xy[: far + 1]
    second = np.vstack([xy[far:], xy[:1]])
    k1 = dp(first)
    k2 = [far + i for i in dp(second)][1:-1]
    return xy[k1 + k2]


def area(xy: np.ndarray) -> float:
    x, y = xy[:, 0], xy[:, 1]
    return 0.5 * float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))


def min_rect(xy: np.ndarray) -> tuple[float, float, float]:
    """Area, long side and short side of the minimum-area rectangle around the points."""
    best = (np.inf, 0.0, 0.0)
    for i in range(len(xy)):
        d = xy[(i + 1) % len(xy)] - xy[i]
        L = np.hypot(*d)
        if L < 1e-6:
            continue
        u = d / L
        v = np.array([-u[1], u[0]])
        a = xy @ u
        b = xy @ v
        w, h = a.max() - a.min(), b.max() - b.min()
        if w * h < best[0]:
            best = (w * h, max(w, h), min(w, h))
    return best


CSS_COLOURS = {
    "white": 0xFFFFFF, "silver": 0xC0C0C0, "grey": 0x808080, "gray": 0x808080, "lightgrey": 0xD3D3D3, "lightgray": 0xD3D3D3,
    "darkgrey": 0xA9A9A9, "darkgray": 0xA9A9A9, "black": 0x000000, "red": 0xB03028, "darkred": 0x8B0000, "maroon": 0x800000,
    "green": 0x2E6B3A, "darkgreen": 0x006400, "blue": 0x2F4F8F, "navy": 0x000080, "yellow": 0xE8D36A, "orange": 0xE08A3C,
    "brown": 0x8B5A3C, "beige": 0xE6DCC0, "tan": 0xD2B48C, "cream": 0xF3EBD0, "teal": 0x008080, "turquoise": 0x40C0B0,
    "pink": 0xE8B0B8, "lightblue": 0xADD8E6, "lightyellow": 0xFFF6C0, "ivory": 0xFFFFF0, "olive": 0x808000,
}


def colour(value: str | None) -> int:
    """A tagged colour (#rgb, #rrggbb or a CSS name) as 0xRRGGBB, or -1."""
    if not value:
        return -1
    v = value.strip().lower().replace(" ", "")
    if v.startswith("#") and len(v) in (4, 7):
        try:
            n = int(v[1:], 16)
        except ValueError:
            return -1
        if len(v) == 4:
            n = ((n >> 8 & 15) * 0x110000) | ((n >> 4 & 15) * 0x1100) | ((n & 15) * 0x11)
        return n
    return CSS_COLOURS.get(v, -1)


def inside(xy: np.ndarray, px: float, pz: float) -> bool:
    x, z = xy[:, 0], xy[:, 1]
    xj, zj = np.roll(x, 1), np.roll(z, 1)
    cross = ((z > pz) != (zj > pz)) & (px < (xj - x) * (pz - z) / np.where(zj == z, 1e-12, zj - z) + x)
    return bool(np.count_nonzero(cross) & 1)


def edge_distances(xy: np.ndarray, px: float, pz: float) -> np.ndarray:
    """Distance from (px, pz) to each edge k (point k → k + 1)."""
    a = xy
    b = np.roll(xy, -1, axis=0)
    d = b - a
    L2 = np.maximum((d ** 2).sum(1), 1e-12)
    t = np.clip(((px - a[:, 0]) * d[:, 0] + (pz - a[:, 1]) * d[:, 1]) / L2, 0, 1)
    ex, ez = px - (a[:, 0] + d[:, 0] * t), pz - (a[:, 1] + d[:, 1] * t)
    return np.hypot(ex, ez)


def mark_shops(out: list, shops: list[tuple[float, float]], cfg: dict) -> int:
    """Shop fronts: a building holding a shop point (or within `near_m` of one) gets one on the
    wall nearest the point (its ring is rotated to start there); with `all_walls` points or more,
    on every wall."""
    sc = cfg["shops"]
    cell = 50.0
    index: dict[tuple[int, int], list[int]] = {}
    rings = []
    for i, b in enumerate(out):
        xy = np.asarray(b[6:], float).reshape(-1, 2) / 10
        rings.append(xy)
        lo, hi = xy.min(0) - sc["near_m"], xy.max(0) + sc["near_m"]
        for cx in range(int(lo[0] // cell), int(hi[0] // cell) + 1):
            for cz in range(int(lo[1] // cell), int(hi[1] // cell) + 1):
                index.setdefault((cx, cz), []).append(i)
    hits: dict[int, list[tuple[float, float]]] = {}
    for px, pz in shops:
        best, best_d = -1, sc["near_m"]
        for i in index.get((int(px // cell), int(pz // cell)), []):
            xy = rings[i]
            if inside(xy, px, pz):
                best, best_d = i, -1.0
                break
            d = float(edge_distances(xy, px, pz).min())
            if d < best_d:
                best, best_d = i, d
        if best >= 0 and cfg["kinds"][out[best][0]] not in sc["skip_kinds"]:
            hits.setdefault(best, []).append((px, pz))
    for i, pts in hits.items():
        b = out[i]
        if len(pts) >= sc["all_walls"]:
            b[3] |= 2
            continue
        xy = rings[i]
        lengths = np.hypot(*(np.roll(xy, -1, axis=0) - xy).T)
        d = edge_distances(xy, *pts[0]) - 0.01 * lengths  # ties: the longer wall
        d[lengths < sc["min_wall_m"]] = np.inf
        k = int(np.argmin(d))
        if not np.isfinite(d[k]):
            continue
        b[3] |= 1
        coords = b[6:]
        b[6:] = coords[2 * k:] + coords[:2 * k]
    return len(hits)


def classify(tags: dict, a: float, cfg: dict) -> tuple[int, float]:
    kinds = cfg["kinds"]
    kind = cfg["tags"].get(tags.get("building", "yes"))
    if kind is None:
        kind = cfg["small"]["kind"] if a < cfg["small"]["area_m2"] else cfg["large"]["kind"] if a > cfg["large"]["area_m2"] else "house"
    height = None
    try:
        if "height" in tags:
            height = float(str(tags["height"]).replace("m", "").replace(",", ".").strip())
        elif "building:levels" in tags:
            height = float(tags["building:levels"]) * cfg["level_m"] + (1.5 if kind in cfg["gable"]["kinds"] else 0.8)
    except ValueError:
        height = None
    if height is None or not 1.5 <= height <= 80:
        height = cfg["small"]["height_m"] if a < cfg["small"]["area_m2"] else cfg["height_m"][kind]
    return kinds.index(kind), height


def road_points(out_dir: Path, manifest: dict, skip: set[str], step: float = 1.0) -> tuple[np.ndarray, np.ndarray]:
    """The drawn roads (the region's road files, built by build_terrain.py) as points every `step`
    metres along their centrelines (grid metres, x east, z south) and each point's driven half
    width, leaving out the classes in `skip`. Empty when the region has no roads."""
    classes = (manifest.get("roads") or {}).get("classes") or []
    pts, half = [], []
    for path in sorted((out_dir / "roads").glob("*.bin")):
        for r in json.loads(gzip.decompress(path.read_bytes()))["roads"]:
            if classes[r["c"]]["name"] in skip:
                continue
            xy = np.cumsum(np.asarray(r["p"], float).reshape(-1, 2), axis=0) / 10
            for a, b in zip(xy[:-1], xy[1:]):
                n = max(1, int(np.hypot(*(b - a)) / step))
                t = np.arange(n)[:, None] / n
                pts.append(a + (b - a) * t)
                half.append(np.full(n, classes[r["c"]]["width"] / 2))
    if not pts:
        return np.zeros((0, 2)), np.zeros(0)
    return np.concatenate(pts), np.concatenate(half)


def on_road(xy: np.ndarray, tree: cKDTree, pts: np.ndarray, half: np.ndarray, reach: float) -> bool:
    """Whether a footprint (closed ring, grid metres) reaches more than `reach` metres into a
    road's driven width, or covers its centreline."""
    c = xy.mean(0)
    r = float(np.hypot(*(xy - c).T).max())
    idx = tree.query_ball_point(c, r + float(half.max()))
    if not idx:
        return False
    q, h = pts[idx], half[idx]
    a, b = xy, np.roll(xy, -1, axis=0)
    # Inside the ring (even-odd rule).
    xi, zi = q[:, 0:1], q[:, 1:2]
    cross = ((a[:, 1] > zi) != (b[:, 1] > zi)) & (xi < (b[:, 0] - a[:, 0]) * (zi - a[:, 1]) / np.where(b[:, 1] == a[:, 1], 1e-12, b[:, 1] - a[:, 1]) + a[:, 0])
    if (cross.sum(axis=1) % 2 == 1).any():
        return True
    # Distance to the ring's edges.
    d = b - a
    l2 = np.maximum((d ** 2).sum(axis=1), 1e-12)
    t = np.clip(((q[:, None, :] - a[None]) * d[None]).sum(axis=2) / l2[None], 0.0, 1.0)
    dist = np.hypot(*(q[:, None, :] - (a[None] + t[..., None] * d[None])).transpose(2, 0, 1)).min(axis=1)
    return bool((dist < h - reach).any())


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built by build_terrain.py)")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent / "buildings" / "osm.json"))
    ap.add_argument("--cache", default=str(ROOT / "data" / "cache"))
    args = ap.parse_args()
    t0 = time.time()
    region = json.loads(Path(args.region).read_text(encoding="utf-8"))
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    out_dir = (ROOT / region["output"]).resolve()
    manifest_path = out_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    grid = manifest["grid"]
    x0, y0, x1, y1 = grid["bounds"]
    crs = CRS.from_user_input(manifest["crs"]["proj4"])
    to_grid = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    lon, lat = Transformer.from_crs(crs, "EPSG:4326", always_xy=True).transform([x0, x1, x0, x1], [y0, y0, y1, y1])
    bbox = (min(lon), min(lat), max(lon), max(lat))
    data = fetch(cfg, bbox, Path(args.cache))
    shops = []
    if cfg.get("extract") and cfg.get("shops"):
        sc = cfg["shops"]
        amenities = set(sc["amenity"])
        pts = osmpbf.points(osmpbf.extract(cfg["extract"], Path(args.cache)),
                            lambda t: "shop" in t or t.get("amenity") in amenities, bbox)
        for el in pts:
            p = el.get("center") or ({"lon": el["lon"], "lat": el["lat"]} if "lon" in el else None)
            if p:
                x, y = to_grid.transform(p["lon"], p["lat"])
                shops.append((x - grid["originX"], grid["originY"] - y))
    stamp = data.get("osm3s", {}).get("timestamp_osm_base", "")[:10] or datetime.date.today().isoformat()

    ox, oy = grid["originX"], grid["originY"]
    rpts, rhalf = road_points(out_dir, manifest, set(cfg["road_reach_skip"]))
    rtree = cKDTree(rpts) if len(rpts) else None
    on_roads = 0
    out = []
    seen = set()
    counts = np.zeros(len(cfg["kinds"]), int)
    skipped = 0
    for el in data.get("elements", []):
        for ring, tags in rings(el):
            if ring[0] == ring[-1]:
                ring = ring[:-1]
            x, y = to_grid.transform([p[0] for p in ring], [p[1] for p in ring])
            xy = np.column_stack([np.asarray(x) - ox, oy - np.asarray(y)])  # grid metres, z south
            if xy[:, 0].min() < 0 or xy[:, 1].min() < 0 or xy[:, 0].max() > grid["cellsX"] * grid["resolution"] or xy[:, 1].max() > grid["cellsY"] * grid["resolution"]:
                skipped += 1
                continue
            xy = simplify(xy, cfg["simplify_m"])
            # x east, z south: counter-clockwise seen from above is a negative shoelace area here.
            a = area(xy)
            if a > 0:
                xy = xy[::-1]
            a = abs(a)
            if len(xy) < 3 or a < cfg["min_area_m2"]:
                skipped += 1
                continue
            key = tuple(np.round(xy.mean(0), 1))
            if key in seen:
                continue
            seen.add(key)
            # A footprint over a road (a building over a tunnel or an underpass, a canopy, or one
            # mapped a little off) would stand on the road as a solid wall: left out.
            if rtree is not None and on_road(xy, rtree, rpts, rhalf, cfg["road_reach_m"]):
                on_roads += 1
                continue
            kind, height = classify(tags, a, cfg)
            roof = 0.0
            g = cfg["gable"]
            shape = tags.get("roof:shape")
            gable_kind = cfg["kinds"][kind] in g["kinds"] if shape is None else shape in g["shapes"]
            if len(xy) == 4 and gable_kind and a <= g["max_area_m2"]:
                ra, _, short = min_rect(xy)
                if a / ra >= g["rect_fill"]:
                    roof = min(g["pitch"] * short / 2, g["max_share"] * height)
            counts[kind] += 1
            coords = np.round(xy * 10).astype(int).ravel().tolist()
            clad = cfg["claddings"].index(cfg["materials"][tags.get("building:material", "")]) + 1 if tags.get("building:material") in cfg["materials"] else 0
            roof_colour = colour(tags.get("roof:colour"))
            if roof_colour < 0 and tags.get("roof:material") in cfg["roof_material_colours"]:
                roof_colour = int(cfg["roof_material_colours"][tags["roof:material"]], 16)
            out.append([kind, int(round(height * 10)), int(round(roof * 10)), clad << 2,
                        colour(tags.get("building:colour")), roof_colour, *coords])

    shop_buildings = mark_shops(out, shops, cfg) if shops else 0

    # Roof colours from aerial imagery where OSM has none (flags bit 5 marks them).
    imagery_used, imagery = [], None
    if cfg.get("roof_imagery"):
        imagery = load_roof_config(Path(__file__).resolve().parent / cfg["roof_imagery"])
        todo = [i for i, b in enumerate(out) if b[5] < 0]
        ringsxy = [np.column_stack([ox + np.asarray(out[i][6::2]) / 10, oy - np.asarray(out[i][7::2]) / 10]) for i in todo]
        cols, imagery_used, st = roof_colours(imagery, Path(args.cache), crs, ringsxy)
        for i, c in zip(todo, cols):
            if c >= 0:
                out[i][5] = int(c)
                out[i][3] |= 32
        print(f"  roof colours from imagery: {st['confident']} of {len(todo)} untagged roofs ({st['sampled']} sampled, "
              f"{st['tiles']} tiles, {st['fetched']} fetched): {', '.join(f'{k} {v}' for k, v in sorted(st['palette'].items(), key=lambda kv: -kv[1]))}")

    # One file per root tile (by the building's first point, so a building stays in the file of
    # the game's 512 m cell it belongs to), loaded by the game as the car comes near.
    t = manifest["tiling"]
    root_dm = int(round(t["tileCells"] * 2 ** (t["levels"] - 1) * grid["resolution"] * 10))
    built = {(r[0], r[1]) for r in manifest["roots"]}
    by_root: dict[tuple[int, int], list] = {}
    for b in out:
        key = (b[6] // root_dm, b[7] // root_dm)
        if key in built:  # the lon/lat query box reaches beyond the terrain's root tiles
            by_root.setdefault(key, []).append(b)
    out = [b for items in by_root.values() for b in items]
    counts = np.bincount([b[0] for b in out], minlength=len(cfg["kinds"]))
    folder = out_dir / "buildings"
    if folder.exists():
        for old in folder.glob("*.json"):
            old.unlink()
    folder.mkdir(parents=True, exist_ok=True)
    (out_dir / "buildings.json").unlink(missing_ok=True)  # the former single file
    size = 0
    roots = []
    for (rx, ry), items in sorted(by_root.items()):
        items.sort(key=lambda b: (b[7] // 2560, b[6] // 2560))  # roughly by 256 m cells
        path = folder / f"{rx}_{ry}.json"
        path.write_text(json.dumps({
            "version": 3,
            "units": "decimetres; coordinates from the grid origin, x east, z south",
            "kinds": cfg["kinds"],
            "claddings": cfg["claddings"],
            "buildings": items,
        }, separators=(",", ":")), encoding="utf-8")
        size += path.stat().st_size
        roots.append([rx, ry, len(items)])
    manifest["buildings"] = {
        "dataset": cfg["dataset"],
        "attribution": cfg["attribution"],
        "license": cfg["license"],
        "licenseUrl": cfg["license_url"],
        "url": cfg["url"],
        "downloaded": stamp,
        "path": "buildings/{x}_{y}.json",
        "roots": roots,
        "count": len(out),
    }
    if imagery_used:
        manifest["buildings"]["imagery"] = [{"dataset": s.dataset, "attribution": s.attribution, "license": s.license,
                                             "licenseUrl": s.license_url, "url": s.source_url}
                                            for s in imagery.sources if s.name in imagery_used]
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"  {len(out)} buildings ({', '.join(f'{k} {c}' for k, c in zip(cfg['kinds'], counts))}), "
          f"{skipped} skipped, {on_roads} over a road left out, {sum(1 for b in out if b[2] > 0)} gable roofs, {shop_buildings} with shops ({len(shops)} shop points), "
          f"{sum(1 for b in out if b[4] >= 0)} wall and {sum(1 for b in out if b[5] >= 0)} roof colours, {len(roots)} files, {size / 1e3:.0f} kB, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    sys.exit(main())
