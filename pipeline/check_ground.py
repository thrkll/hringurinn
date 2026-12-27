"""Score a built region's ground against surveyed bare ground.

Usage:
    .venv/Scripts/python pipeline/check_ground.py pipeline/regions/sw.json

Truth is Reykjavík's contour lines from its 2023 lidar survey (pipeline/bareground/bareground.json,
`truth`), fetched once and cached in data/cache (for measuring only: never written to the tiles).
The contours are sampled every `step_m` metres, and each point is compared with the region's
finest tiles, interpolated over the same triangles as the game (src/terrain/heightGrid.ts).

Points are grouped by what is around them, first match wins:
  roads      within the driven half width + 2 m of a road centreline (the road files)
  buildings  within 15 m of a building footprint (the buildings files)
  woodland   on a woodland sample (the land-cover layer)
  open       everything else
For each group: median and 90th percentile of (terrain − truth), the shares more than 1 m and 3 m
too high and more than 1 m too low, and the RMSE.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from pyproj import Transformer
from scipy.spatial import cKDTree

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles.config import load_region  # noqa: E402
from demtiles.writer import APRON, NODATA_CODE, TILE_PATH, decode_tile  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CONFIG = Path(__file__).resolve().parent / "bareground" / "bareground.json"
GROUPS = ["roads", "buildings", "woodland", "open"]


def load_truth(tcfg: dict, crs, bounds: tuple[float, float, float, float], cache: Path) -> np.ndarray:
    """Truth points (x, y, height) in `crs` within `bounds` (in `crs`), one every `step_m` along
    each contour. Fetched page by page from the feature service and cached."""
    to_src = Transformer.from_crs(crs, tcfg["crs"], always_xy=True)
    xs, ys = to_src.transform([bounds[0], bounds[2], bounds[0], bounds[2]], [bounds[1], bounds[1], bounds[3], bounds[3]])
    env = (min(xs), min(ys), max(xs), max(ys))
    key = hashlib.sha1(repr((tcfg["url"], tcfg["where"], tcfg["height_field"], tcfg["step_m"], [round(v) for v in env])).encode()).hexdigest()[:12]
    path = cache / f"truth-{key}.npy"
    if path.exists():
        src = np.load(path)
    else:
        parts, offset = [], 0
        while True:
            q = urllib.parse.urlencode({
                "where": tcfg["where"], "geometry": ",".join(f"{v:.0f}" for v in env), "geometryType": "esriGeometryEnvelope",
                "inSR": tcfg["crs"].split(":")[1], "outSR": tcfg["crs"].split(":")[1], "outFields": tcfg["height_field"],
                "returnGeometry": "true", "resultOffset": offset, "resultRecordCount": 2000, "f": "json"})
            with urllib.request.urlopen(f"{tcfg['url']}?{q}", timeout=120) as resp:
                page = json.load(resp)
            if "error" in page:
                raise RuntimeError(f"truth service: {page['error']}")
            for ft in page["features"]:
                z = ft["attributes"][tcfg["height_field"]]
                if z is None:
                    continue
                for path_xy in ft["geometry"]["paths"]:
                    p = np.asarray(path_xy, float)[:, :2]
                    cum = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(p, axis=0).T))])
                    t = np.arange(0.0, cum[-1] + 1e-9, tcfg["step_m"])
                    parts.append(np.column_stack([np.interp(t, cum, p[:, 0]), np.interp(t, cum, p[:, 1]), np.full(len(t), z)]))
            print(f"  truth: {offset + len(page['features'])} contours fetched", flush=True)
            if not page.get("exceededTransferLimit"):
                break
            offset += len(page["features"])
        src = np.concatenate(parts) if parts else np.zeros((0, 3))
        cache.mkdir(parents=True, exist_ok=True)
        np.save(path, src)
    x, y = Transformer.from_crs(tcfg["crs"], crs, always_xy=True).transform(src[:, 0], src[:, 1])
    pts = np.column_stack([x, y, src[:, 2]])
    inside = (pts[:, 0] >= bounds[0]) & (pts[:, 0] <= bounds[2]) & (pts[:, 1] >= bounds[1]) & (pts[:, 1] <= bounds[3])
    return pts[inside]


def tile_heights(out_dir: Path, manifest: dict, x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Heights at projected points from the finest tiles (the game's triangles: diagonal from
    (i+1, j) to (i, j+1)), and the land-cover material of the nearest sample (−1 without one)."""
    g, t, enc = manifest["grid"], manifest["tiling"], manifest["encoding"]
    T, res, n = t["tileCells"], g["resolution"], t["tileCells"] + 1 + 2 * APRON
    fc = (x - g["originX"]) / res
    fr = (g["originY"] - y) / res
    c0, r0 = np.floor(fc).astype(int), np.floor(fr).astype(int)
    u, v = fc - c0, fr - r0
    tx, ty = c0 // T, r0 // T
    h = np.full(len(x), np.nan)
    mat = np.full(len(x), -1)
    for key in set(zip(tx.tolist(), ty.tolist())):
        path = out_dir / TILE_PATH.format(z=0, x=key[0], y=key[1])
        if not path.exists():
            continue
        q, mats, _ = decode_tile(path.read_bytes(), n)
        z = np.where(q == NODATA_CODE, np.nan, enc["offset"] + q.astype(float) * enc["scale"])
        sel = (tx == key[0]) & (ty == key[1])
        a, b = c0[sel] - key[0] * T + APRON, r0[sel] - key[1] * T + APRON
        uu, vv = u[sel], v[sel]
        lower = uu + vv <= 1
        h[sel] = np.where(lower,
                          z[b, a] + uu * (z[b, a + 1] - z[b, a]) + vv * (z[b + 1, a] - z[b, a]),
                          z[b + 1, a + 1] + (1 - uu) * (z[b + 1, a] - z[b + 1, a + 1]) + (1 - vv) * (z[b, a + 1] - z[b + 1, a + 1]))
        if mats is not None:
            mat[sel] = mats[np.rint(b + vv).astype(int), np.rint(a + uu).astype(int)]
    return h, mat


def _lines(out_dir: Path, folder: str, step: float) -> list[tuple[np.ndarray, int]]:
    """Densified road centrelines (grid metres, x east, z south) with their class."""
    out = []
    for path in sorted((out_dir / folder).glob("*.bin")):
        for r in json.loads(gzip.decompress(path.read_bytes()))["roads"]:
            xy = np.cumsum(np.asarray(r["p"], float).reshape(-1, 2), axis=0) / 10
            cum = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])
            t = np.arange(0.0, cum[-1] + 1e-9, step)
            out.append((np.column_stack([np.interp(t, cum, xy[:, 0]), np.interp(t, cum, xy[:, 1])]), r["c"]))
    return out


def point_groups(out_dir: Path, manifest: dict, pts: np.ndarray, mat: np.ndarray) -> np.ndarray:
    """Group index (into GROUPS) of each point."""
    g = manifest["grid"]
    gx, gz = pts[:, 0] - g["originX"], g["originY"] - pts[:, 1]
    group = np.full(len(pts), GROUPS.index("open"))
    materials = (manifest.get("landcover") or {}).get("materials") or []
    if "woodland" in materials:
        group[mat == materials.index("woodland")] = GROUPS.index("woodland")
    edges = []
    for path in sorted((out_dir / "buildings").glob("*.json")):
        for b in json.loads(path.read_text(encoding="utf-8"))["buildings"]:
            ring = np.asarray(b[6:], float).reshape(-1, 2) / 10
            for p, q in zip(ring, np.roll(ring, -1, axis=0)):
                k = max(1, int(np.hypot(*(q - p)) / 2))
                edges.append(p + (q - p) * (np.arange(k)[:, None] / k))
    if edges:
        d, _ = cKDTree(np.concatenate(edges)).query(np.column_stack([gx, gz]), distance_upper_bound=15.0)
        group[np.isfinite(d)] = GROUPS.index("buildings")
    classes = ((manifest.get("roads") or {}).get("classes")) or []
    lines = _lines(out_dir, "roads", 2.0) if classes else []
    if lines:
        rp = np.concatenate([p for p, _ in lines])
        half = np.concatenate([np.full(len(p), classes[c]["width"] / 2 + 2.0) for p, c in lines])
        tree = cKDTree(rp)
        d, i = tree.query(np.column_stack([gx, gz]), distance_upper_bound=float(half.max()))
        near = np.isfinite(d)
        near[near] = d[near] <= half[i[near]]
        group[near] = GROUPS.index("roads")
    return group


def report(d: np.ndarray, group: np.ndarray, label: str = "") -> dict:
    """Prints and returns the statistics of differences `d` (terrain − truth) per group."""
    if label:
        print(f"--- {label}")
    out = {}
    for name, sel in [*((n, group == i) for i, n in enumerate(GROUPS)), ("all", np.ones(len(d), bool))]:
        x = d[sel & np.isfinite(d)]
        if len(x) == 0:
            continue
        s = {"n": int(len(x)), "median": float(np.median(x)), "p90": float(np.percentile(x, 90)),
             "high1": float(np.mean(x > 1)), "high3": float(np.mean(x > 3)), "low1": float(np.mean(x < -1)),
             "rmse": float(np.sqrt(np.mean(x ** 2)))}
        out[name] = s
        print(f"  {name:10s} n {s['n']:7d}  median {s['median']:+.2f}  p90 {s['p90']:+.2f}  >1 m high {100 * s['high1']:4.1f}%  "
              f">3 m high {100 * s['high3']:4.1f}%  >1 m low {100 * s['low1']:4.1f}%  RMSE {s['rmse']:.2f}")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built)")
    ap.add_argument("--cache", default=str(ROOT / "data" / "cache"))
    ap.add_argument("--json", help="Also write the statistics to this file")
    args = ap.parse_args()
    cfg = load_region(args.region)
    out_dir = (ROOT / cfg.output).resolve()
    manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    tcfg = json.loads(CONFIG.read_text(encoding="utf-8"))["truth"]
    pts = load_truth(tcfg, manifest["crs"]["proj4"], tuple(manifest["grid"]["bounds"]), Path(args.cache))
    if len(pts) == 0:
        print("No truth points inside the region.")
        return
    h, mat = tile_heights(out_dir, manifest, pts[:, 0], pts[:, 1])
    ok = np.isfinite(h)
    pts, h, mat = pts[ok], h[ok], mat[ok]
    group = point_groups(out_dir, manifest, pts, mat)
    stats = report(h - pts[:, 2], group, f"{cfg.name}: terrain − {tcfg['dataset']}")
    if args.json:
        Path(args.json).write_text(json.dumps(stats, indent=1), encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
