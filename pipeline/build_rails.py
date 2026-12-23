"""Guard rails for a built region: Vegagerðin's guard-rail register (WFS, cached like the road
layers), reprojected to the region's CRS, simplified, written to one file per root tile and
recorded (with attribution) in the region's manifest.json. The game draws them with the road
furniture of each tile (src/terrain/furniture.ts) and makes them solid near the car. Run after
build_terrain.py:

    .venv/Scripts/python pipeline/build_rails.py pipeline/regions/sw.json

Output format (<output>/rails/{x}_{y}.json): {"version": 1, "kinds": ["beam", ...], "rails":
[[id, kind, median, x0, z0, x1, z1, ...], ...]} with coordinates in decimetres from the grid origin
(x east, z south); median is 1 for a rail between carriageways. A rail goes into the file of every
root tile its bounding box touches (the game clips it to each terrain tile; ids tell copies apart).
"""
from __future__ import annotations

import argparse
import datetime
import json
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles.roads import _fetch_layer, _lines, _simplify  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built by build_terrain.py)")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent / "rails" / "vegagerdin.json"))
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
    wfs = SimpleNamespace(wfs_url=cfg["wfs"]["url"], crs=cfg["wfs"]["crs"], page_size=cfg["wfs"]["page_size"])
    cache = Path(args.cache)
    feats = _fetch_layer(wfs, cfg["type_name"], bbox, cache)
    stamp = datetime.date.fromtimestamp(min(p.stat().st_mtime for p in cache.glob(f"roads-{cfg['type_name'].replace(':', '_')}-*.json"))).isoformat()

    t = manifest["tiling"]
    root_m = t["tileCells"] * 2 ** (t["levels"] - 1) * grid["resolution"]
    built = {(r[0], r[1]) for r in manifest["roots"]}
    kinds = cfg["kinds"]
    by_root: dict[tuple[int, int], list[list[int]]] = {}
    counts = [0] * len(kinds)
    length = 0.0
    for f in feats:
        p = f.get("properties") or {}
        kind = cfg["types"].get(str(p.get("TEGUND") or "").lower(), "beam")
        if kind == "skip" or p.get("ERTIL") == 0:
            continue
        median = 1 if p.get("HLIDFAERSLA") == "M" else 0
        for line in _lines(f.get("geometry")):
            c = np.asarray(line, dtype=np.float64)[:, :2]
            if len(c) < 2:
                continue
            x, y = to_dst.transform(c[:, 0], c[:, 1])
            xy = np.column_stack([np.asarray(x) - grid["originX"], grid["originY"] - np.asarray(y)])
            xy = _simplify(xy, cfg["simplify_m"])
            seg = np.hypot(*np.diff(xy, axis=0).T).sum()
            if seg < 2:
                continue
            lo, hi = xy.min(0) - 5, xy.max(0) + 5
            keys = [(rx, ry) for rx in range(int(lo[0] // root_m), int(hi[0] // root_m) + 1)
                    for ry in range(int(lo[1] // root_m), int(hi[1] // root_m) + 1) if (rx, ry) in built]
            if not keys:
                continue
            item = [int(p.get("OBJECTID") or 0), kinds.index(kind), median, *np.round(xy * 10).astype(int).ravel().tolist()]
            for key in keys:
                by_root.setdefault(key, []).append(item)
            counts[kinds.index(kind)] += 1
            length += seg

    folder = out_dir / "rails"
    folder.mkdir(exist_ok=True)
    for old in folder.glob("*.json"):
        old.unlink()
    roots, size = [], 0
    for (rx, ry), items in sorted(by_root.items()):
        f = folder / f"{rx}_{ry}.json"
        f.write_text(json.dumps({"version": 1, "units": "decimetres from the grid origin, x east, z south",
                                 "kinds": kinds, "rails": items}, separators=(",", ":")), encoding="utf-8")
        size += f.stat().st_size
        roots.append([rx, ry, len(items)])
    manifest["rails"] = {
        "dataset": cfg["dataset"],
        "attribution": cfg["attribution"],
        "license": cfg["license"],
        "licenseUrl": cfg["license_url"],
        "url": cfg["url"],
        "downloaded": stamp,
        "path": "rails/{x}_{y}.json",
        "kinds": kinds,
        "roots": roots,
        "count": sum(counts),
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"  {sum(counts)} rails, {length / 1000:.1f} km ({', '.join(f'{k} {n}' for k, n in zip(kinds, counts))}), "
          f"{len(roots)} files, {size / 1e3:.0f} kB, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    main()
