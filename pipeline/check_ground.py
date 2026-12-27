"""Score a built region's ground against surveyed bare ground.

Usage:
    .venv/Scripts/python pipeline/check_ground.py pipeline/regions/sw.json [--roads] [--json new.json] [--compare old.json]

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

When the tiles hold lidar ground (manifest bareGround.lidar, demtiles/lidarground.py), scoring
against the same contours is circular: a holdout build (holdout_every N) is scored only against the
held-out contours, otherwise points inside the lidar coverage are reported separately as not
independent. Either way the report is split into lidar-covered and DEM-only points.

--roads adds road profiles per class (height error, grade error over 20 m, |grade|, bumps over
10 m) along the built centrelines, against the lidar contours (Reykjavík; decks left out) and
against Vegagerðin's 3D road vertices (wherever its layers carry Z: the whole region).
--json writes every statistic; --compare prints the differences from an earlier --json.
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


def lidar_split(manifest: dict, pts: np.ndarray) -> tuple[np.ndarray, np.ndarray, int]:
    """(scored, covered, holdout_every) for truth points `pts` when the tiles hold lidar ground
    (manifest bareGround.lidar, demtiles/lidarground.py). In a holdout build only the held-out
    contours are scored; `covered` marks points within the lidar's max_distance_m of a contour
    that went into the tiles (an approximation of its coverage, without the triangle test)."""
    lidar = (manifest.get("bareGround") or {}).get("lidar")
    if not lidar:
        return np.ones(len(pts), bool), np.zeros(len(pts), bool), 0
    every, interval = int(lidar.get("holdout_every") or 0), float(lidar.get("intervalM") or 0.5)
    held = (np.rint(pts[:, 2] / interval).astype(np.int64) % every == 0) if every > 0 else np.zeros(len(pts), bool)
    lcfg = json.loads(CONFIG.read_text(encoding="utf-8")).get("lidar") or {}
    reach = float(lcfg.get("max_distance_m", 40.0))
    kept = pts[~held, :2]
    covered = np.zeros(len(pts), bool)
    if len(kept):
        d, _ = cKDTree(kept).query(pts[:, :2], distance_upper_bound=reach)
        covered = np.isfinite(d)
    return (held if every > 0 else np.ones(len(pts), bool)), covered, every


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


STEP = 2.5  # metres between road profile samples


def _profile_stats(rows: list[tuple[np.ndarray, np.ndarray]], gap: float = 8.0) -> dict | None:
    """Statistics of road profiles: rows of (terrain, truth) sampled every STEP along a road, NaN
    where there is no truth. Height error, grade error over 20 m, |grade| and bumps (second
    difference over 10 m) of the terrain. Points more than `gap` metres off (decks, tunnels,
    cuttings) are counted as outliers and left out."""
    E, GE, GG, B, out = [], [], [], [], 0
    for gh, tr in rows:
        e = gh - tr
        fin = np.isfinite(e)
        ok = fin & (np.abs(e) < gap)
        out += int((fin & ~ok).sum())
        E.append(e[ok])
        k = 8
        if len(gh) > k:
            okg = ok[k:] & ok[:-k]
            gg, gt = (gh[k:] - gh[:-k]) / (k * STEP), (tr[k:] - tr[:-k]) / (k * STEP)
            GE.append((gg - gt)[okg]), GG.append(gg[okg])
        k2 = 4
        if len(gh) > 2 * k2:
            b = gh[2 * k2:] - 2 * gh[k2:-k2] + gh[:-2 * k2]
            B.append(b[ok[2 * k2:] & ok[k2:-k2] & ok[:-2 * k2]])
    E, GE, GG, B = (np.concatenate(a) if a else np.zeros(0) for a in (E, GE, GG, B))
    if len(E) < 50:
        return None
    return {"n": int(len(E)), "km": len(E) * STEP / 1000, "outliers": out, "median": float(np.median(E)),
            "mae": float(np.mean(np.abs(E))), "p95": float(np.percentile(np.abs(E), 95)),
            "grade_err": float(np.mean(np.abs(GE))) if len(GE) else 0.0, "grade_err_gt4": float(np.mean(np.abs(GE) > 0.04)) if len(GE) else 0.0,
            "grade_p995": float(np.percentile(np.abs(GG), 99.5)) if len(GG) else 0.0, "bump_p99": float(np.percentile(np.abs(B), 99)) if len(B) else 0.0}


def _print_profiles(label: str, res: dict) -> None:
    print(f"--- {label}")
    for name, s in res.items():
        print(f"  {name:15s} {s['km']:6.1f} km  median {s['median']:+.2f}  mean abs {s['mae']:.2f}  p95 abs {s['p95']:.2f}  "
              f"grade err {100 * s['grade_err']:.2f}% (>4% {100 * s['grade_err_gt4']:4.1f}%)  |grade| p99.5 {100 * s['grade_p995']:.1f}%  "
              f"bump p99 {s['bump_p99']:.2f} m  outliers {s['outliers']}")


def _decks(out_dir: Path, manifest: dict) -> cKDTree | None:
    """Bridge deck centrelines (projected), to leave out the ground under decks."""
    g, parts = manifest["grid"], []
    for path in sorted((out_dir / "roads").glob("*.bin")):
        for b in json.loads(gzip.decompress(path.read_bytes())).get("bridges", []):
            q = np.cumsum(np.asarray(b["p"], float).reshape(-1, 3), axis=0)
            parts.append(np.column_stack([q[:, 0] / 10 + g["originX"], g["originY"] - q[:, 1] / 10]))
    return cKDTree(np.concatenate(parts)) if parts else None


def _class_of(out_dir: Path, manifest: dict, x: np.ndarray, y: np.ndarray, reach: float = 6.0) -> np.ndarray:
    """Game road class of the nearest built centreline within `reach` metres (−1 without one)."""
    g = manifest["grid"]
    lines = _lines(out_dir, "roads", 2.0)
    if not lines:
        return np.full(len(x), -1)
    tree = cKDTree(np.concatenate([p for p, _ in lines]))
    cls = np.concatenate([np.full(len(p), c) for p, c in lines])
    d, i = tree.query(np.column_stack([x - g["originX"], g["originY"] - y]), distance_upper_bound=reach)
    out = np.full(len(x), -1)
    out[np.isfinite(d)] = cls[i[np.isfinite(d)]]
    return out


def _with_terrain(out_dir: Path, manifest: dict, prof: list[tuple]) -> list[tuple]:
    """(class, px, py, truth) profiles -> (class, terrain, truth), sampling the tiles once."""
    if not prof:
        return []
    h, _ = tile_heights(out_dir, manifest, np.concatenate([p[1] for p in prof]), np.concatenate([p[2] for p in prof]))
    cut = np.cumsum([len(p[1]) for p in prof])[:-1]
    return [(p[0], gh, p[3]) for p, gh in zip(prof, np.split(h, cut))]


def roads_vs_vegagerdin(cfg, out_dir: Path, manifest: dict, cache: Path) -> dict:
    """Road profiles against Vegagerðin's 3D centreline vertices (the cached WFS layers of the
    region's road file whose vertices carry Z; Z = 0 means none). Classes are the game's, from the
    nearest built centreline. The Z values have not been checked against lidar: none of them lie
    in Reykjavík's lidar area."""
    if not cfg.roads:
        return {}
    rcfg = json.loads((Path(__file__).resolve().parent / cfg.roads).read_text(encoding="utf-8"))
    to_grid = Transformer.from_crs(rcfg["wfs"]["crs"], manifest["crs"]["proj4"], always_xy=True)
    b = manifest["grid"]["bounds"]
    decks = _decks(out_dir, manifest)
    feats: dict = {}
    for layer in rcfg["layers"]:
        for path in sorted(cache.glob(f"roads-{layer['typeName'].replace(':', '_')}-*.json")):
            for ft in json.loads(path.read_text(encoding="utf-8")):
                feats[(layer["typeName"], ft.get("id"))] = ft
    lines = []
    for ft in feats.values():
        geom = ft.get("geometry") or {}
        coords = geom.get("coordinates") or []
        for ln in (coords if geom.get("type") == "MultiLineString" else [coords]):
            a = np.asarray(ln, float)
            if a.ndim != 2 or a.shape[1] < 3 or not (a[:, 2] != 0).any():
                continue
            x, y = to_grid.transform(a[:, 0], a[:, 1])
            if x.max() < b[0] or x.min() > b[2] or y.max() < b[1] or y.min() > b[3]:
                continue
            lines.append((np.asarray(x), np.asarray(y), a[:, 2]))
    if not lines:
        print("--- roads vs Vegagerðin 3D vertices: no vertices with heights in the region cache")
        return {}
    prof = []
    for x, y, z in lines:
        cum = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff(x), np.diff(y)))])
        if cum[-1] < 40:
            continue
        t = np.arange(0.0, cum[-1] + 1e-9, STEP)
        px, py = np.interp(t, cum, x), np.interp(t, cum, y)
        valid = z != 0
        tr = np.interp(t, cum[valid], z[valid])
        # No truth across vertices without Z or beyond the first and last vertex with Z.
        vi = np.interp(t, cum, valid.astype(float))
        tr[(vi < 1) | (t < cum[valid][0]) | (t > cum[valid][-1])] = np.nan
        if decks is not None:
            dd, _ = decks.query(np.column_stack([px, py]), distance_upper_bound=15.0)
            tr[np.isfinite(dd)] = np.nan
        prof.append((0, px, py, tr))
    if prof:
        c = _class_of(out_dir, manifest, np.concatenate([p[1] for p in prof]), np.concatenate([p[2] for p in prof]))
        cut = np.cumsum([len(p[1]) for p in prof])[:-1]
        prof = [(int(np.bincount(cc[cc >= 0]).argmax()) if (cc >= 0).any() else -1, *p[1:]) for p, cc in zip(prof, np.split(c, cut))]
    rows: dict[int, list] = {}
    for cl, gh, tr in _with_terrain(out_dir, manifest, prof):
        rows.setdefault(cl, []).append((gh, tr))
    classes = manifest["roads"]["classes"]
    res = {}
    for cl in sorted(rows):
        s = _profile_stats(rows[cl], gap=15.0)
        if s:
            res[classes[cl]["name"] if cl >= 0 else "(not built)"] = s
    s = _profile_stats([r for v in rows.values() for r in v], gap=15.0)
    if s:
        res["all"] = s
    _print_profiles(f"{cfg.name}: road profiles − Vegagerðin 3D centreline vertices (outliers: over 15 m)", res)
    return res


def roads_vs_lidar(out_dir: Path, manifest: dict, pts: np.ndarray, label: str) -> dict:
    """Road centreline profiles of the built roads against the contours `pts`, interpolated over
    their triangulation, where a contour point is within 12 m; bridge decks (15 m) left out."""
    from scipy.interpolate import LinearNDInterpolator
    from scipy.spatial import Delaunay
    g = manifest["grid"]
    classes = manifest["roads"]["classes"]
    x0, y0 = pts[:, :2].min(0)
    x1, y1 = pts[:, :2].max(0)
    tree = cKDTree(pts[:, :2])
    interp = LinearNDInterpolator(Delaunay(pts[:, :2]), pts[:, 2])
    decks = _decks(out_dir, manifest)
    prof = []
    seen = set()
    for path in sorted((out_dir / "roads").glob("*.bin")):
        for r in json.loads(gzip.decompress(path.read_bytes()))["roads"]:
            if r["id"] in seen:
                continue
            seen.add(r["id"])
            xy = np.cumsum(np.asarray(r["p"], float).reshape(-1, 2), axis=0) / 10
            X, Y = xy[:, 0] + g["originX"], g["originY"] - xy[:, 1]
            if X.max() < x0 or X.min() > x1 or Y.max() < y0 or Y.min() > y1:
                continue
            cum = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff(X), np.diff(Y)))])
            if cum[-1] < 40:
                continue
            t = np.arange(0.0, cum[-1] + 1e-9, STEP)
            px, py = np.interp(t, cum, X), np.interp(t, cum, Y)
            d, _ = tree.query(np.column_stack([px, py]))
            tr = interp(px, py)
            tr[d > 12] = np.nan
            if np.isfinite(tr).sum() < 16:
                continue
            if decks is not None:
                dd, _ = decks.query(np.column_stack([px, py]), distance_upper_bound=15.0)
                tr[np.isfinite(dd)] = np.nan
            prof.append((r["c"], px, py, tr))
    rows: dict[int, list] = {}
    for cl, gh, tr in _with_terrain(out_dir, manifest, prof):
        rows.setdefault(cl, []).append((gh, tr))
    res = {}
    for cl in sorted(rows):
        s = _profile_stats(rows[cl])
        if s:
            res[classes[cl]["name"]] = s
    s = _profile_stats([r for v in rows.values() for r in v])
    if s:
        res["all"] = s
    _print_profiles(label, res)
    return res


def _flatten(d: dict, prefix: str = "") -> dict:
    out = {}
    for k, v in d.items():
        if isinstance(v, dict):
            out |= _flatten(v, f"{prefix}{k}/")
        elif isinstance(v, (int, float)) and not isinstance(v, bool):
            out[f"{prefix}{k}"] = v
    return out


def compare(old: dict, new: dict) -> None:
    """Prints new − old for every statistic in both."""
    if "ground" not in old:  # an older --json: the groups only
        old = {"ground": {"all": old}}
    a, b = _flatten(old), _flatten(new)
    print("--- compared with the old run (new − old)")
    for k in b:
        if k in a and k.rsplit("/", 1)[-1] not in ("n", "outliers") and b[k] != a[k]:
            print(f"  {k:55s} {a[k]:10.3f} -> {b[k]:10.3f}  ({b[k] - a[k]:+.3f})")
    gone = [k for k in a if k not in b]
    if gone:
        print(f"  not in the new run: {', '.join(gone[:10])}{' ...' if len(gone) > 10 else ''}")


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built)")
    ap.add_argument("--cache", default=str(ROOT / "data" / "cache"))
    ap.add_argument("--roads", action="store_true", help="Also score road profiles (height, grade, bumps per class) "
                    "against the lidar contours and against Vegagerðin's 3D road vertices")
    ap.add_argument("--json", help="Also write the statistics to this file")
    ap.add_argument("--compare", help="Print the differences from the statistics in this file (an earlier --json)")
    args = ap.parse_args()
    cfg = load_region(args.region)
    out_dir = (ROOT / cfg.output).resolve()
    manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    tcfg = json.loads(CONFIG.read_text(encoding="utf-8"))["truth"]
    cache = Path(args.cache)
    pts = load_truth(tcfg, manifest["crs"]["proj4"], tuple(manifest["grid"]["bounds"]), cache)
    stats: dict = {"region": cfg.name, "ground": {}}
    if len(pts) == 0:
        print("No truth points inside the region.")
    else:
        h, mat = tile_heights(out_dir, manifest, pts[:, 0], pts[:, 1])
        ok = np.isfinite(h)
        pts, h, mat = pts[ok], h[ok], mat[ok]
        group = point_groups(out_dir, manifest, pts, mat)
        scored, covered, every = lidar_split(manifest, pts)
        d = h - pts[:, 2]
        name = f"{cfg.name}: terrain − {tcfg['dataset']}"
        if every > 0:
            stats["holdout_every"] = every
            s = scored
            stats["ground"]["all"] = report(d[s], group[s], f"{name}, held-out contours only (every {every}th level: independent)")
            stats["ground"]["lidar_covered"] = report(d[s & covered], group[s & covered], "held-out contours inside the lidar coverage")
            stats["ground"]["dem_only"] = report(d[s & ~covered], group[s & ~covered], "held-out contours outside the lidar coverage (DEM only)")
        elif covered.any():
            stats["ground"]["dem_only"] = report(d[~covered], group[~covered], f"{name}, outside the lidar coverage (DEM only)")
            stats["ground"]["lidar_covered"] = report(d[covered], group[covered], "inside the lidar coverage: NOT INDEPENDENT (the tiles hold these contours; build with holdout_every)")
            stats["ground"]["all"] = report(d, group, "all points (not independent)")
        else:
            stats["ground"]["all"] = report(d, group, name)
        if args.roads:
            lp = pts[scored]
            tag = ("held-out contours (independent)" if every > 0 else
                   "lidar contours (NOT INDEPENDENT: the tiles hold them)" if covered.any() else "lidar contours")
            stats["roads_lidar"] = roads_vs_lidar(out_dir, manifest, lp, f"{cfg.name}: road profiles − {tag}, decks within 15 m left out")
    if args.roads:
        stats["roads_vegagerdin"] = roads_vs_vegagerdin(cfg, out_dir, manifest, cache)
    if args.json:
        Path(args.json).write_text(json.dumps(stats, indent=1, ensure_ascii=False), encoding="utf-8", newline="\n")
    if args.compare:
        compare(json.loads(Path(args.compare).read_text(encoding="utf-8")), stats)


if __name__ == "__main__":
    main()
