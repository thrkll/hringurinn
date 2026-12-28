"""Road markings for a built region: Vegagerðin's register of surface markings (WFS), reprojected
to the region's CRS, simplified, written to one file per root tile and recorded (with
attribution) in the region's manifest.json. The game draws them in the road shader where they
lie along a road (src/terrain/markings.ts); elsewhere its own markings stay. Run after
build_terrain.py:

    .venv/Scripts/python pipeline/build_markings.py pipeline/regions/sw.json

The WFS stops in the middle of a page holding a geometry it cannot encode (a handful of curved
lines): such pages are split until only those features are left out.

Painted shapes (stop lines, give-way triangles, crossings, arrows, hatching, text) come from the
register's polygon layer and are written exactly, with their holes.

Output format (<output>/markings/{x}_{y}.json): {"version": 1, "kinds": [...], "patterns": [...],
"lines": [[kind, pattern, x0, z0, dx1, dz1, ...], ...], "areaKinds": [...], "areas": [[kind,
rings, n0, x0, z0, dx1, dz1, ..., n1, ...], ...]} with coordinates in centimetres (areas) or
decimetres (lines) from the grid origin (x east, z south), delta coded within each ring or line;
lines in the surveyed direction (a pattern "a|b" has a on the left of it), n = points in a ring
(the first ring the outline, the others holes). An item goes into the file of every root tile its
bounding box touches.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles.roads import _lines, _simplify  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def _page(wfs: dict, type_name: str, bbox: tuple, start: int, count: int) -> list | None:
    query = urllib.parse.urlencode({
        "service": "WFS", "version": "2.0.0", "request": "GetFeature", "typeNames": type_name,
        "outputFormat": "application/json", "srsName": wfs["crs"], "sortBy": "OBJECTID",
        "bbox": f"{bbox[0]:.0f},{bbox[1]:.0f},{bbox[2]:.0f},{bbox[3]:.0f},{wfs['crs']}",
        "count": count, "startIndex": start,
    })
    req = urllib.request.Request(f"{wfs['url']}?{query}", headers={"User-Agent": "hringurinn-terrain-pipeline"})
    try:
        with urllib.request.urlopen(req, timeout=300) as res:
            return json.loads(res.read())["features"]
    except (urllib.error.HTTPError, json.JSONDecodeError, KeyError):
        return None  # an exception report, or JSON cut off at a feature it cannot encode


def fetch_layer(wfs: dict, type_name: str, bbox: tuple, cache: Path) -> tuple[list, int, Path]:
    """All features in bbox (service CRS), paged in OBJECTID order and cached; returns the
    features, the number left out and the cache file."""
    key = hashlib.sha1(repr((wfs["url"], type_name, wfs["crs"], [round(b) for b in bbox])).encode()).hexdigest()[:12]
    path = cache / f"markings-{type_name.replace(':', '_')}-{key}.json"
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
        return data["features"], data["skipped"], path
    size = int(wfs["page_size"])
    feats, skipped, start = [], 0, 0
    while True:
        todo, last = [(start, size)], False
        while todo:
            s, c = todo.pop(0)
            page = _page(wfs, type_name, bbox, s, c)
            if page is None:
                if c == 1:
                    skipped += 1
                else:
                    todo[:0] = [(s, c // 2), (s + c // 2, c - c // 2)]
                continue
            feats += page
            if len(page) < c:
                last = True
                break
        print(f"  {type_name}: {len(feats)} features, {skipped} left out")
        if last:
            break
        start += size
    cache.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".part")
    tmp.write_text(json.dumps({"features": feats, "skipped": skipped}), encoding="utf-8")
    tmp.replace(path)
    return feats, skipped, path


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built by build_terrain.py)")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent / "markings" / "vegagerdin.json"))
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
    src = CRS.from_user_input(cfg["wfs"]["crs"])
    to_src = Transformer.from_crs(crs, src, always_xy=True)
    to_dst = Transformer.from_crs(src, crs, always_xy=True)
    sx, sy = to_src.transform([x0, x1, x0, x1], [y0, y0, y1, y1])
    bbox = (min(sx) - 100, min(sy) - 100, max(sx) + 100, max(sy) + 100)
    feats, skipped, cached = fetch_layer(cfg["wfs"], cfg["type_name"], bbox, Path(args.cache))
    area_feats, area_skipped, _ = fetch_layer(cfg["wfs"], cfg["area_type_name"], bbox, Path(args.cache)) if cfg.get("area_type_name") else ([], 0, None)
    stamp = datetime.date.fromtimestamp(cached.stat().st_mtime).isoformat()

    t = manifest["tiling"]
    root_m = t["tileCells"] * 2 ** (t["levels"] - 1) * grid["resolution"]
    built = {(r[0], r[1]) for r in manifest["roots"]}
    kinds, patterns = cfg["kinds"], cfg["patterns"]
    by_root: dict[tuple[int, int], list[list[int]]] = {}
    km = {k: 0.0 for k in kinds}
    unknown: dict[str, int] = {}
    for f in feats:
        p = f.get("properties") or {}
        rule = cfg["types"].get(str(p.get("TEGUND")))
        if not rule:
            unknown[str(p.get("TEGUND"))] = unknown.get(str(p.get("TEGUND")), 0) + 1
            continue
        kind, pattern = rule
        if pattern is None:
            pattern = cfg["dashes"].get(str(p.get("LINAGERD")), cfg["default_dash"])
        for line in _lines(f.get("geometry")):
            c = np.asarray(line, dtype=np.float64)[:, :2]
            if len(c) < 2:
                continue
            x, y = to_dst.transform(c[:, 0], c[:, 1])
            xy = np.column_stack([np.asarray(x) - grid["originX"], grid["originY"] - np.asarray(y)])
            xy = _simplify(xy, cfg["simplify_m"])
            seg = float(np.hypot(*np.diff(xy, axis=0).T).sum())
            if seg < 1:
                continue
            lo, hi = xy.min(0) - 5, xy.max(0) + 5
            keys = [(rx, ry) for rx in range(int(lo[0] // root_m), int(hi[0] // root_m) + 1)
                    for ry in range(int(lo[1] // root_m), int(hi[1] // root_m) + 1) if (rx, ry) in built]
            if not keys:
                continue
            q = np.round(xy * 10).astype(np.int64)
            q[1:] = np.diff(q, axis=0)
            item = [kinds.index(kind), patterns.index(pattern), *q.ravel().tolist()]
            for key in keys:
                by_root.setdefault(key, []).append(item)
            km[kind] += seg / 1000

    # Painted shapes.
    area_kinds = cfg.get("area_kinds", [])
    by_root_areas: dict[tuple[int, int], list[list[int]]] = {}
    area_counts = {k: 0 for k in area_kinds}
    for f in area_feats:
        p = f.get("properties") or {}
        t = str(p.get("TEGUND"))
        kind = cfg["area_types"].get(t) or cfg["area_types"].get(t.split(".")[0])
        geom = f.get("geometry")
        if not kind or not geom:
            continue
        polys = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
        for poly in polys:
            rings = []
            for ring in poly:
                c = np.asarray(ring, dtype=np.float64)[:, :2]
                if len(c) > 1 and np.allclose(c[0], c[-1]):
                    c = c[:-1]
                if len(c) < 3:
                    continue
                x, y = to_dst.transform(c[:, 0], c[:, 1])
                xy = np.column_stack([np.asarray(x) - grid["originX"], grid["originY"] - np.asarray(y)])
                xy = _simplify(np.vstack([xy, xy[:1]]), cfg.get("area_simplify_m", 0.02))[:-1]
                if len(xy) >= 3:
                    rings.append(xy)
            if not rings:
                continue
            lo, hi = rings[0].min(0) - 1, rings[0].max(0) + 1
            keys = [(rx, ry) for rx in range(int(lo[0] // root_m), int(hi[0] // root_m) + 1)
                    for ry in range(int(lo[1] // root_m), int(hi[1] // root_m) + 1) if (rx, ry) in built]
            if not keys:
                continue
            item = [area_kinds.index(kind), len(rings)]
            for xy in rings:
                q = np.round(xy * 100).astype(np.int64)
                q[1:] = np.diff(q, axis=0)
                item += [len(q), *q.ravel().tolist()]
            for key in keys:
                by_root_areas.setdefault(key, []).append(item)
            area_counts[kind] += 1

    folder = out_dir / "markings"
    folder.mkdir(exist_ok=True)
    for old in folder.glob("*.json"):
        old.unlink()
    roots, size = [], 0
    for rx, ry in sorted(set(by_root) | set(by_root_areas)):
        items = by_root.get((rx, ry), [])
        areas = by_root_areas.get((rx, ry), [])
        f = folder / f"{rx}_{ry}.json"
        f.write_text(json.dumps({"version": 1, "units": "lines: decimetres, areas: centimetres from the grid origin, x east, z south (delta coded)",
                                 "kinds": kinds, "patterns": patterns, "lines": items, "areaKinds": area_kinds, "areas": areas},
                                separators=(",", ":")), encoding="utf-8")
        size += f.stat().st_size
        roots.append([rx, ry, len(items) + len(areas)])
    manifest["markings"] = {
        "dataset": cfg["dataset"] + (" and yfirbordsmerki_flakar_2024_1 (painted shapes)" if area_feats else ""),
        "attribution": cfg["attribution"],
        "license": cfg["license"],
        "licenseUrl": cfg["license_url"],
        "url": cfg["url"],
        "downloaded": stamp,
        "path": "markings/{x}_{y}.json",
        "roots": roots,
        "count": sum(r[2] for r in roots),
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"  areas: {', '.join(f'{k} {v}' for k, v in area_counts.items())} ({area_skipped} left out by the WFS)")
    print(f"  {sum(r[2] for r in roots)} items, lines ({', '.join(f'{k} {v:.0f} km' for k, v in km.items())}), {skipped} left out by the WFS, "
          f"not drawn: {unknown}, {len(roots)} files, {size / 1e3:.0f} kB, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    main()
