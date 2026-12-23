"""Town ground for a built region: OpenStreetMap areas (parks and lawns, car parks and paved
squares, industrial and construction lots) from the local extract (pipeline/demtiles/osmpbf.py),
projected to the region's CRS, classified by pipeline/ground/osm.json, simplified, written to one
file per root tile and recorded (with attribution) in the region's manifest.json. The game paints
them into a ground map around the camera (src/render/GroundMap.ts). Run after build_terrain.py:

    .venv/Scripts/python pipeline/build_ground.py pipeline/regions/sw.json

Output format (<output>/ground/{x}_{y}.json): {"version": 1, "classes": ["lawn", ...], "areas":
[[class, x0, z0, x1, z1, ...], ...]} with coordinates in decimetres from the grid origin (x east,
z south), outer rings without the closing point. An area goes into the file of the root tile that
holds the middle of its bounding box.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np
from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_buildings import area, rings, simplify  # noqa: E402
from demtiles import osmpbf  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def classify(tags: dict, cfg: dict) -> int:
    """Class index of an area, or -1."""
    for rule in cfg["rules"]:
        if all((v := tags.get(k)) is not None and (vals == ["*"] or v in vals) for k, vals in rule["tags"].items()):
            cls = rule["class"]
            surface = tags.get("surface")
            for name, values in cfg["surfaces"].items():
                if surface in values:
                    cls = name
            return cfg["classes"].index(cls)
    return -1


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built by build_terrain.py)")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent / "ground" / "osm.json"))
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

    path = osmpbf.extract(cfg["extract"], Path(args.cache))
    stamp = osmpbf.timestamp(path)
    wanted = lambda t: classify(t, cfg) >= 0  # noqa: E731
    elements = osmpbf.query(path, wanted, bbox, wanted)

    t = manifest["tiling"]
    root_dm = int(round(t["tileCells"] * 2 ** (t["levels"] - 1) * grid["resolution"] * 10))
    built = {(r[0], r[1]) for r in manifest["roots"]}
    by_root: dict[tuple[int, int], list[list[int]]] = {}
    counts = [0] * len(cfg["classes"])
    seen = set()
    for el in elements:
        for ring, tags in rings(el):
            if ring[0] == ring[-1]:
                ring = ring[:-1]
            if len(ring) < 3:
                continue
            k = classify(tags, cfg)
            x, y = to_grid.transform([p[0] for p in ring], [p[1] for p in ring])
            xy = np.column_stack([np.asarray(x) - grid["originX"], grid["originY"] - np.asarray(y)])
            xy = simplify(xy, cfg["simplify_m"])
            a = abs(area(xy))
            if len(xy) < 3 or not cfg["min_area_m2"] <= a <= cfg["max_area_m2"]:
                continue
            mid = (xy.min(0) + xy.max(0)) / 2
            key = (int(mid[0] * 10) // root_dm, int(mid[1] * 10) // root_dm)
            if key not in built or (k, *np.round(mid, 1)) in seen:
                continue
            seen.add((k, *np.round(mid, 1)))
            by_root.setdefault(key, []).append([k, *np.round(xy * 10).astype(int).ravel().tolist()])
            counts[k] += 1

    folder = out_dir / "ground"
    folder.mkdir(exist_ok=True)
    for old in folder.glob("*.json"):
        old.unlink()
    roots, size = [], 0
    for (rx, ry), items in sorted(by_root.items()):
        f = folder / f"{rx}_{ry}.json"
        f.write_text(json.dumps({"version": 1, "units": "decimetres from the grid origin, x east, z south",
                                 "classes": cfg["classes"], "areas": items}, separators=(",", ":")), encoding="utf-8")
        size += f.stat().st_size
        roots.append([rx, ry, len(items)])
    manifest["ground"] = {
        "dataset": cfg["dataset"],
        "attribution": cfg["attribution"],
        "license": cfg["license"],
        "licenseUrl": cfg["license_url"],
        "url": cfg["url"],
        "downloaded": stamp,
        "path": "ground/{x}_{y}.json",
        "classes": cfg["classes"],
        "roots": roots,
        "count": sum(counts),
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"  {sum(counts)} areas ({', '.join(f'{c} {n}' for c, n in zip(cfg['classes'], counts))}), "
          f"{len(roots)} files, {size / 1e3:.0f} kB, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    main()
