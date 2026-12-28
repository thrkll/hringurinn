"""Download a city's surveyed road layers (carriageway polygons, kerbs, markings) for a bounding box.

Usage:
    .venv/Scripts/python pipeline/fetch_cityroads.py pipeline/cityroads/reykjavik.json --area midborg
    .venv/Scripts/python pipeline/fetch_cityroads.py pipeline/cityroads/reykjavik.json --bbox -21.96 64.13 -21.90 64.15
    .venv/Scripts/python pipeline/fetch_cityroads.py pipeline/cityroads/reykjavik.json --region pipeline/regions/sw.json
    ... --layers surfaces,edges      only these layers (names from the config)

Reads ArcGIS FeatureServer layers page by page (envelope query, `page_size` features a page, a
pause between pages) and writes one GeoJSON-like file per layer and box to
data/cache/cityroads/<name>/<layer>-<key>.json, in the service CRS (the config's `crs`). A file
that already exists is not fetched again (--refresh to force). Nothing here goes into the tiles:
later pipeline steps read the cache. The data is the city's: keep its attribution with anything
derived from it (the config's `attribution`).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

from pyproj import Transformer

ROOT = Path(__file__).resolve().parent.parent
GEOMETRY_KEYS = {"polygon": "rings", "polyline": "paths", "point": None}


def envelope(cfg: dict, args: argparse.Namespace) -> tuple[float, float, float, float]:
    """The query box in the service CRS."""
    if args.region:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from demtiles.config import load_region  # noqa: PLC0415

        region = load_region(args.region)
        out_dir = (ROOT / region.output).resolve()
        manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
        b, src = manifest["grid"]["bounds"], manifest["crs"]["proj4"]
    else:
        b = args.bbox if args.bbox else cfg["areas"][args.area]
        src = "EPSG:4326"
    t = Transformer.from_crs(src, cfg["crs"], always_xy=True)
    xs, ys = t.transform([b[0], b[2], b[0], b[2]], [b[1], b[1], b[3], b[3]])
    return min(xs), min(ys), max(xs), max(ys)


def fetch_layer(cfg: dict, layer: dict, env: tuple[float, float, float, float]) -> dict:
    """All features of `layer` that touch `env`, as a FeatureCollection in the service CRS."""
    url = f"{cfg['url']}/{layer['service']}/FeatureServer/{layer['layer']}/query"
    wkid = cfg["crs"].split(":")[1]
    gkey = GEOMETRY_KEYS[layer["geometry"]]
    # Keyset paging (OBJECTID above the last one seen): the service fails pages at large offsets.
    features, last = [], -1
    while True:
        where = f"({layer.get('where', '1=1')}) AND OBJECTID > {last}"
        q = urllib.parse.urlencode({
            "where": where, "geometry": ",".join(f"{v:.1f}" for v in env),
            "geometryType": "esriGeometryEnvelope", "spatialRel": "esriSpatialRelIntersects",
            "inSR": wkid, "outSR": wkid, "outFields": ",".join(layer["fields"]), "returnGeometry": "true",
            "orderByFields": "OBJECTID", "resultRecordCount": cfg["page_size"], "f": "json"})
        req = urllib.request.Request(f"{url}?{q}", headers={"User-Agent": "terrain-pipeline/1.0"})
        for attempt in range(5):
            # The service sometimes fails a page ("Unable to complete operation"): retry it.
            try:
                with urllib.request.urlopen(req, timeout=120) as resp:
                    page = json.load(resp)
            except OSError as e:
                page = {"error": str(e)}
            if "error" not in page:
                break
            print(f"  {layer['name']}: page after OBJECTID {last} failed ({page['error']}); retrying")
            time.sleep(10 * (attempt + 1))
        if "error" in page:
            raise RuntimeError(f"{layer['name']}: {page['error']}")
        for ft in page.get("features", []):
            g = ft.get("geometry") or {}
            if gkey is None:
                if "x" not in g:
                    continue
                geom = {"type": "Point", "coordinates": [g["x"], g["y"]]}
            else:
                parts = [[[float(c[0]), float(c[1])] for c in part] for part in g.get(gkey, [])]
                if not parts:
                    continue
                geom = {"type": "Rings" if gkey == "rings" else "MultiLineString", "coordinates": parts}
            features.append({"properties": ft.get("attributes", {}), "geometry": geom})
        n = len(page.get("features", []))
        print(f"  {layer['name']}: {len(features)} features", flush=True)
        if n == 0:
            break
        last = max(int(ft.get("attributes", {}).get("OBJECTID", last)) for ft in page["features"])
        if not page.get("exceededTransferLimit") and n < cfg["page_size"]:
            break
        time.sleep(cfg.get("pause_s", 0.5))
    return {"type": "FeatureCollection", "layer": layer["name"], "source": url, "crs": cfg["crs"],
            "envelope": list(env), "attribution": cfg["attribution"], "license": cfg["license"],
            "downloaded": time.strftime("%Y-%m-%d"), "features": features}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("config", help="City road config (pipeline/cityroads/*.json)")
    box = ap.add_mutually_exclusive_group(required=True)
    box.add_argument("--area", help="A named box from the config's `areas`")
    box.add_argument("--bbox", type=float, nargs=4, metavar=("W", "S", "E", "N"), help="Box in lon/lat")
    box.add_argument("--region", help="Region JSON (already built): its grid bounds")
    ap.add_argument("--layers", help="Comma-separated layer names (default: all)")
    ap.add_argument("--cache", default=str(ROOT / "data" / "cache"))
    ap.add_argument("--refresh", action="store_true", help="Fetch again even if cached")
    args = ap.parse_args()

    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    env = envelope(cfg, args)
    wanted = set(args.layers.split(",")) if args.layers else None
    out_dir = Path(args.cache) / "cityroads" / cfg["name"]
    out_dir.mkdir(parents=True, exist_ok=True)
    print(f"{cfg['name']}: box {', '.join(f'{v:.0f}' for v in env)} ({cfg['crs']})")
    for layer in cfg["layers"]:
        if wanted and layer["name"] not in wanted:
            continue
        key = hashlib.sha1(repr((cfg["url"], layer["service"], layer["layer"], layer.get("where"), layer["fields"],
                                 [round(v) for v in env])).encode()).hexdigest()[:12]
        path = out_dir / f"{layer['name']}-{key}.json"
        if path.exists() and not args.refresh:
            print(f"  {layer['name']}: cached ({path.name})")
            continue
        fc = fetch_layer(cfg, layer, env)
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(fc, f, ensure_ascii=False, separators=(",", ":"))
        print(f"  {layer['name']}: {len(fc['features'])} features -> {path}")


if __name__ == "__main__":
    main()
