"""Guard rails for a built region: Vegagerðin's guard-rail register (WFS, cached like the road
layers), reprojected to the region's CRS, simplified, written to one file per root tile and
recorded (with attribution) in the region's manifest.json. The game draws them with the road
furniture of each tile (src/terrain/furniture.ts) and makes them solid near the car. Run after
build_terrain.py and build_markings.py:

    .venv/Scripts/python pipeline/build_rails.py pipeline/regions/sw.json

Output format (<output>/rails/{x}_{y}.json): {"version": 1, "kinds": ["beam", ...], "rails":
[[id, kind, median, x0, z0, x1, z1, ...], ...]} with coordinates in decimetres from the grid origin
(x east, z south); median is 1 for a rail between carriageways. A rail goes into the file of every
root tile its bounding box touches (the game clips it to each terrain tile; ids tell copies apart).

Where the region has road markings (build_markings.py run first), median rails are checked
against the surveyed edge lines and the road lines (median_check): stretches lying in a
carriageway (the register lags a rebuilt junction, whose median moved; carriageway lines
converge where a road splits) are cut out. Pieces after the first get the id
`OBJECTID + PIECE_ID * k`.
"""
from __future__ import annotations

import argparse
import datetime
import json
import math
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles.roads import _fetch_layer, _lines, _simplify  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent

MEDIAN_STEP = 2.0  # median rails are checked every this many metres
MEDIAN_NEAR = 2.5  # an edge line this near on either side: the rail is on a median beside it (m)
MEDIAN_SPAN = 15.0  # ... else road lines on one side only, between the nearest edge lines this far apart, put it in a carriageway (m)
ROAD_SLACK = 1.5  # ... counting road lines this far beyond them (m) ...
IN_LANE = 4.0  # ... the nearest within this of the rail (m)
SPLIT_REACH = 15.0  # road lines this near a median rail are its carriageways (m)
MIN_PIECE = 4.0  # shorter pieces are dropped (m)
PIECE_ID = 10_000_000


class MedianCheck:
    """Edge lines (markings files) and road lines (road files) of a built region, for median_check."""

    def __init__(self, out_dir: Path, roots: list, half: list[float], one_way: list[bool]):
        from scipy.spatial import cKDTree
        from build_surfaces import load_edge_lines, load_roads
        segs = load_edge_lines(out_dir, roots)
        self.ok = len(segs) > 0
        if not self.ok:
            return
        self.edges, self.edge_dir = _samples_of_segments(segs, 0.5)
        roads, _ = load_roads(out_dir, roots)
        pts, cls = [], []
        for r in roads:
            segs = np.column_stack([r.xs[:-1], r.zs[:-1], r.xs[1:], r.zs[1:]])
            p, _ = _samples_of_segments(segs, 1.0)
            pts.append(p)
            cls.append(np.full(len(p), r.cls))
        self.roads = np.concatenate(pts)
        rc = np.concatenate(cls)
        self.road_half = np.asarray(half)[rc]
        self.road_one_way = np.asarray(one_way)[rc]
        self.edge_tree = cKDTree(self.edges)
        self.road_tree = cKDTree(self.roads)

    def keep(self, xy: np.ndarray) -> np.ndarray:
        """Per point of a densified median rail: False where it lies in a carriageway."""
        n = len(xy)
        keep = np.ones(n, dtype=bool)
        t = np.gradient(xy, axis=0)
        t /= np.maximum(np.hypot(t[:, 0], t[:, 1]), 1e-9)[:, None]
        nrm = np.column_stack([-t[:, 1], t[:, 0]])
        for i in range(n):
            # Surveyed edge lines across the rail (both sides; none: unknown).
            near = self.edge_tree.query_ball_point(xy[i], MEDIAN_SPAN)
            lo = ro = math.inf
            if near:
                d = self.edges[near] - xy[i]
                across = d @ nrm[i]
                hit = (np.abs(self.edge_dir[near] @ t[i]) > 0.9) & (np.abs(d @ t[i]) < 1.0)
                if (hit & (across > 0)).any():
                    lo = float(across[hit & (across > 0)].min())
                if (hit & (across < 0)).any():
                    ro = float(-across[hit & (across < 0)].max())
            # An edge line close beside it: a barrier line, the rail is on its median.
            if lo <= MEDIAN_NEAR or ro <= MEDIAN_NEAR:
                continue
            # Every road line near it one-way and on one side, the nearest's carriageway over it:
            # where a road splits into carriageways their lines converge on the split while the
            # median stays where it is.
            k = self.road_tree.query_ball_point(xy[i], SPLIT_REACH)
            if k:
                rd = self.roads[k] - xy[i]
                perp = np.abs(rd @ t[i]) < 1.5
                if perp.any():
                    o = (rd @ nrm[i])[perp]
                    kk = np.asarray(k)[perp]
                    j = np.argmin(np.abs(o))
                    if self.road_one_way[kk].all() and (np.all(o > 0) or np.all(o < 0)) and abs(o[j]) < self.road_half[kk[j]]:
                        keep[i] = False
                        continue
            if lo + ro > MEDIAN_SPAN:
                continue
            # Road lines between the nearest edge lines on one side of the rail only, the nearest
            # within IN_LANE: it stands in that carriageway (on both sides: it divides two
            # carriageways whose inner lines are not surveyed). Road lines lie up to a metre or so
            # off the surveyed carriageway (ROAD_SLACK).
            rd = self.roads[self.road_tree.query_ball_point(xy[i], max(lo, ro) + ROAD_SLACK)] - xy[i]
            if len(rd):
                o = rd @ nrm[i]
                o = o[(np.abs(rd @ t[i]) < 1.5) & (o < lo + ROAD_SLACK) & (o > -ro - ROAD_SLACK)]
                if len(o) and (np.all(o > 0) or np.all(o < 0)) and np.abs(o).min() < IN_LANE:
                    keep[i] = False
        return keep


def _samples_of_segments(segs: np.ndarray, step: float) -> tuple[np.ndarray, np.ndarray]:
    """Points every `step` metres along segments (x0, z0, x1, z1), and their unit directions."""
    pts, dirs = [], []
    for x0, z0, x1, z1 in segs:
        l = math.hypot(x1 - x0, z1 - z0)
        if l < 1e-6:
            continue
        m = max(1, int(math.ceil(l / step)))
        f = np.arange(m + 1) / m
        pts.append(np.column_stack([x0 + (x1 - x0) * f, z0 + (z1 - z0) * f]))
        dirs.append(np.tile([(x1 - x0) / l, (z1 - z0) / l], (m + 1, 1)))
    return np.concatenate(pts), np.concatenate(dirs)


def median_check(xy: np.ndarray, check: MedianCheck) -> list[np.ndarray]:
    """A median rail's pieces that do not lie in a carriageway (densified to MEDIAN_STEP where cut)."""
    seg = np.hypot(*np.diff(xy, axis=0).T)
    cum = np.concatenate([[0.0], np.cumsum(seg)])
    ss = np.unique(np.concatenate([np.linspace(0, cum[-1], max(2, int(math.ceil(cum[-1] / MEDIAN_STEP)) + 1)), cum]))
    dense = np.column_stack([np.interp(ss, cum, xy[:, 0]), np.interp(ss, cum, xy[:, 1])])
    keep = check.keep(dense)
    if keep.all():
        return [xy]
    pieces, i = [], 0
    while i < len(dense):
        if not keep[i]:
            i += 1
            continue
        j = i
        while j + 1 < len(dense) and keep[j + 1]:
            j += 1
        if ss[j] - ss[i] >= MIN_PIECE:
            pieces.append(dense[i:j + 1])
        i = j + 1
    return pieces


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
    classes = manifest.get("roads", {}).get("classes", [])
    check = MedianCheck(out_dir, manifest["roots"], [c["width"] / 2 for c in classes], [c["name"] in cfg.get("one_way_classes", []) for c in classes])
    cut = 0.0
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
            pieces = median_check(xy, check) if median and check.ok else [xy]
            for k, piece in enumerate(pieces):
                lo, hi = piece.min(0) - 5, piece.max(0) + 5
                keys = [(rx, ry) for rx in range(int(lo[0] // root_m), int(hi[0] // root_m) + 1)
                        for ry in range(int(lo[1] // root_m), int(hi[1] // root_m) + 1) if (rx, ry) in built]
                if not keys:
                    continue
                item = [int(p.get("OBJECTID") or 0) + PIECE_ID * k, kinds.index(kind), median, *np.round(piece * 10).astype(int).ravel().tolist()]
                for key in keys:
                    by_root.setdefault(key, []).append(item)
                counts[kinds.index(kind)] += 1
            kept = sum(float(np.hypot(*np.diff(q, axis=0).T).sum()) for q in pieces)
            cut += seg - kept
            length += kept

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
          f"{len(roots)} files, {size / 1e3:.0f} kB, {time.time() - t0:.1f} s"
          + (f"; {cut / 1000:.2f} km of median rails in carriageways left out" if check.ok else "; no markings: medians not checked"))


if __name__ == "__main__":
    main()
