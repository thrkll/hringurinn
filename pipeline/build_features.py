"""Point features for street furniture (street lamps first) for a built region: OpenStreetMap nodes
from the local extract (pipeline/demtiles/osmpbf.py), projected to the region's CRS, classified into
the kinds of pipeline/features/osm.json, written to one file per root tile and recorded (with
attribution) in the region's manifest.json. Run after build_terrain.py:

    .venv/Scripts/python pipeline/build_features.py pipeline/regions/sw.json

Output format (<output>/features/{x}_{y}.json): {"version": 1, "kinds": ["street_lamp", ...],
"points": [[gx, gz, gx, gz, ...] per kind]} with gx, gz in decimetres from the grid origin
(x east, z south). A feature goes into the file of the root tile it stands in.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles import osmpbf  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def classify(tags: dict, cfg: dict) -> int:
    for i, kind in enumerate(cfg["kinds"]):
        for key, values in kind["tags"].items():
            v = tags.get(key)
            if v is not None and (values == ["*"] or v in values):
                return i
    return -1


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built by build_terrain.py)")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent / "features" / "osm.json"))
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
    # Nodes only: a lamp mapped as a way or area is rare, and its centre would not be the pole.
    elements = [el for el in osmpbf.points(path, lambda t: classify(t, cfg) >= 0, bbox) if el.get("type", "node") == "node"]

    t = manifest["tiling"]
    root_dm = int(round(t["tileCells"] * 2 ** (t["levels"] - 1) * grid["resolution"] * 10))
    built = {(r[0], r[1]) for r in manifest["roots"]}
    by_root: dict[tuple[int, int], list[list[int]]] = {}
    seen = set()
    for el in elements:
        k = classify(el.get("tags", {}), cfg)
        p = el.get("center") or ({"lon": el["lon"], "lat": el["lat"]} if "lon" in el else None)
        if p is None or k < 0:
            continue
        x, y = to_grid.transform(p["lon"], p["lat"])
        gx, gz = int(round((x - grid["originX"]) * 10)), int(round((grid["originY"] - y) * 10))
        if gx < 0 or gz < 0 or (k, gx // 5, gz // 5) in seen:  # duplicates within 0.5 m
            continue
        seen.add((k, gx // 5, gz // 5))
        key = (gx // root_dm, gz // root_dm)
        if key not in built:
            continue
        lists = by_root.setdefault(key, [[] for _ in cfg["kinds"]])
        lists[k] += [gx, gz]

    folder = out_dir / "features"
    folder.mkdir(exist_ok=True)
    for old in folder.glob("*.json"):
        old.unlink()
    roots, counts, size = [], [0] * len(cfg["kinds"]), 0
    for (rx, ry), lists in sorted(by_root.items()):
        f = folder / f"{rx}_{ry}.json"
        f.write_text(json.dumps({"version": 1, "units": "decimetres from the grid origin, x east, z south",
                                 "kinds": [k["name"] for k in cfg["kinds"]], "points": lists}, separators=(",", ":")), encoding="utf-8")
        size += f.stat().st_size
        n = sum(len(v) // 2 for v in lists)
        for i, v in enumerate(lists):
            counts[i] += len(v) // 2
        roots.append([rx, ry, n])
    manifest["features"] = {
        "dataset": cfg["dataset"],
        "attribution": cfg["attribution"],
        "license": cfg["license"],
        "licenseUrl": cfg["license_url"],
        "url": cfg["url"],
        "downloaded": stamp,
        "path": "features/{x}_{y}.json",
        "kinds": [k["name"] for k in cfg["kinds"]],
        "roots": roots,
        "count": sum(counts),
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"  {sum(counts)} features ({', '.join(f'{k['name']} {c}' for k, c in zip(cfg['kinds'], counts))}), "
          f"{len(roots)} files, {size / 1e3:.0f} kB, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    main()
