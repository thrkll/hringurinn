"""Building footprints for a built region: OpenStreetMap via Overpass (cached), projected to the
region's CRS, simplified, classified and given heights, written to <output>/buildings/{x}_{y}.json
(one file per root tile, by each building's first point) and recorded (with attribution and the
list of files) in the region's manifest.json. Run after build_terrain.py:

    .venv/Scripts/python pipeline/build_buildings.py pipeline/regions/hengill.json

Output format (each file): {"version": 2, "units": ..., "kinds": [...], "buildings": [[kind,
height_dm, roof_dm, x0, z0, x1, z1, ...], ...]} with coordinates in decimetres from the grid origin
(x east, z south), outer ring without the closing point, counter-clockwise seen from above.
roof_dm > 0 means a gable roof of that height on a four-cornered footprint (its ridge along the
longer sides' direction), 0 a flat roof. Heights are from the top of the ground under the footprint.
"""
from __future__ import annotations

import argparse
import datetime
import json
import sys
import time
from pathlib import Path

import numpy as np
from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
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
    stamp = data.get("osm3s", {}).get("timestamp_osm_base", "")[:10] or datetime.date.today().isoformat()

    ox, oy = grid["originX"], grid["originY"]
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
            kind, height = classify(tags, a, cfg)
            roof = 0.0
            g = cfg["gable"]
            if len(xy) == 4 and cfg["kinds"][kind] in g["kinds"] and a <= g["max_area_m2"]:
                ra, _, short = min_rect(xy)
                if a / ra >= g["rect_fill"]:
                    roof = min(g["pitch"] * short / 2, g["max_share"] * height)
            counts[kind] += 1
            coords = np.round(xy * 10).astype(int).ravel().tolist()
            out.append([kind, int(round(height * 10)), int(round(roof * 10)), *coords])

    # One file per root tile (by the building's first point, so a building stays in the file of
    # the game's 512 m cell it belongs to), loaded by the game as the car comes near.
    t = manifest["tiling"]
    root_dm = int(round(t["tileCells"] * 2 ** (t["levels"] - 1) * grid["resolution"] * 10))
    built = {(r[0], r[1]) for r in manifest["roots"]}
    by_root: dict[tuple[int, int], list] = {}
    for b in out:
        key = (b[3] // root_dm, b[4] // root_dm)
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
        items.sort(key=lambda b: (b[4] // 2560, b[3] // 2560))  # roughly by 256 m cells
        path = folder / f"{rx}_{ry}.json"
        path.write_text(json.dumps({
            "version": 2,
            "units": "decimetres; coordinates from the grid origin, x east, z south",
            "kinds": cfg["kinds"],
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
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"  {len(out)} buildings ({', '.join(f'{k} {c}' for k, c in zip(cfg['kinds'], counts))}), "
          f"{skipped} skipped, {sum(1 for b in out if b[2] > 0)} gable roofs, {len(roots)} files, {size / 1e3:.0f} kB, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    sys.exit(main())
