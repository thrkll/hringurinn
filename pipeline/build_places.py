"""Named places and landmarks for a built region: OpenStreetMap via Overpass (cached), projected to
the region's CRS, classified into the kinds of pipeline/places/osm.json, written to
<output>/places.json and recorded (with attribution) in the region's manifest.json. Run after
build_terrain.py:

    .venv/Scripts/python pipeline/build_places.py pipeline/regions/hengill.json

Output format (places.json): {"version": 1, "kinds": [{name, label, radius, discover}],
"places": [[kind, name, x, z, ele], ...]} with x, z in metres from the grid origin (x east,
z south) and ele the tagged elevation in metres (-1 if none). Ways and relations (lakes) use
Overpass's centre point.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles import osmpbf  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def query_for(cfg: dict, bbox: tuple[float, float, float, float]) -> str:
    w, s, e, n = bbox
    parts = []
    for kind in cfg["kinds"]:
        for key, values in kind["tags"].items():
            sel = f'["{key}"]' if values == ["*"] else f'["{key}"~"^({"|".join(values)})$"]'
            parts.append(f'nwr{sel}["name"]({s},{w},{n},{e});')
    return f'[out:json][timeout:180];({"".join(parts)});out center tags;'


def fetch(cfg: dict, query: str, cache: Path) -> dict:
    key = hashlib.sha1(query.encode()).hexdigest()[:16]
    path = cache / f"osm-places-{key}.json"
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    print("  fetching OSM places from Overpass ...")
    req = urllib.request.Request(cfg["overpass"], data=urllib.parse.urlencode({"data": query}).encode(),
                                 headers={"User-Agent": "terrain-explorer-pipeline/0.1"})
    for attempt in range(5):  # the public server answers 502/504 when busy: wait and retry
        try:
            with urllib.request.urlopen(req, timeout=300) as res:
                data = json.loads(res.read().decode("utf-8"))
            break
        except urllib.error.HTTPError as e:
            if e.code not in (429, 502, 503, 504) or attempt == 4:
                raise
            print(f"  Overpass answered {e.code}; retrying in {60 * (attempt + 1)} s")
            time.sleep(60 * (attempt + 1))
    cache.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")
    return data


def classify(tags: dict, cfg: dict) -> int:
    for i, kind in enumerate(cfg["kinds"]):
        for key, values in kind["tags"].items():
            v = tags.get(key)
            if v is not None and (values == ["*"] or v in values):
                return i
    return -1


def elevation(tags: dict) -> int:
    m = re.match(r"^\s*(-?\d+(?:\.\d+)?)", tags.get("ele", ""))
    return int(round(float(m.group(1)))) if m else -1


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built by build_terrain.py)")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent / "places" / "osm.json"))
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
    if cfg.get("extract"):
        # The local OSM extract (see demtiles/osmpbf.py): named elements of any kind.
        path = osmpbf.extract(cfg["extract"], Path(args.cache))
        data = {"elements": osmpbf.points(path, lambda t: "name" in t and classify(t, cfg) >= 0, bbox),
                "osm3s": {"timestamp_osm_base": osmpbf.timestamp(path)}}
    else:
        data = fetch(cfg, query_for(cfg, bbox), Path(args.cache))
    stamp = data.get("osm3s", {}).get("timestamp_osm_base", "")[:10] or datetime.date.today().isoformat()

    w, h = grid["cellsX"] * grid["resolution"], grid["cellsY"] * grid["resolution"]
    out, seen = [], set()
    counts = [0] * len(cfg["kinds"])
    for el in data.get("elements", []):
        tags = el.get("tags", {})
        p = el.get("center") or ({"lon": el["lon"], "lat": el["lat"]} if "lon" in el else None)
        k = classify(tags, cfg)
        if p is None or k < 0:
            continue
        x, y = to_grid.transform(p["lon"], p["lat"])
        gx, gz = x - grid["originX"], grid["originY"] - y
        if not (0 <= gx <= w and 0 <= gz <= h):
            continue
        name = tags["name"].strip()
        key = (name, round(gx / 200), round(gz / 200))
        if key in seen:
            continue
        seen.add(key)
        counts[k] += 1
        out.append([k, name, int(round(gx)), int(round(gz)), elevation(tags)])
    out.sort(key=lambda r: (r[0], r[1]))
    (out_dir / "places.json").write_text(json.dumps({
        "version": 1,
        "units": "metres from the grid origin, x east, z south; ele in metres (-1 unknown)",
        "kinds": [{"name": k["name"], "label": k["label"], "radius": k["radius_m"], "discover": k["discover"]} for k in cfg["kinds"]],
        "places": out,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    manifest["places"] = {
        "dataset": cfg["dataset"],
        "attribution": cfg["attribution"],
        "license": cfg["license"],
        "licenseUrl": cfg["license_url"],
        "url": cfg["url"],
        "downloaded": stamp,
        "path": "places.json",
        "count": len(out),
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    size = (out_dir / "places.json").stat().st_size
    print(f"  {len(out)} places ({', '.join(f'{k['name']} {c}' for k, c in zip(cfg['kinds'], counts))}), "
          f"{size / 1e3:.1f} kB, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    main()
