"""Add lakes, rivers and the sea (demtiles/water.py) to a terrain build of format v3, from its own
tiles, without the DEM: carves the estimated beds into the base-level heights, rebuilds the
coarser levels and writes format v4 tiles with the water layer. Needs only NumPy and SciPy (no
GDAL or pyproj), for machines where build_terrain.py cannot run. A full build_terrain.py run
gives the same water from the source data.

    .venv/Scripts/python pipeline/rework_water.py pipeline/regions/sw.json --source data/scratch/water-src/sw

`--source` is a copy of the v3 build (it is read while the output folder is rewritten). The
heights come from the tiles (quantised to the build's step), the materials of every level are
kept as they were, and fords are found by drawing the road corridors from the road files. Outside
the built root tiles the samples are taken from the nearest built one.
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles import FORMAT_VERSION  # noqa: E402
from demtiles.config import load_region  # noqa: E402
from demtiles.pyramid import build_pyramid, downsample_mask  # noqa: E402
from demtiles.water import load_water, osm_waterways, surface_pyramid, water_manifest, water_step, window_ways  # noqa: E402
from demtiles.writer import APRON, ROOT_PATH, TILE_PATH, decode_tile, verify_tiles, write_root_manifest, write_root_tiles  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


class Tiles:
    """Decoded tiles of the source build, by level (heights in metres, materials)."""

    def __init__(self, src: Path, manifest: dict):
        self.src = src
        self.T = manifest["tiling"]["tileCells"]
        self.n = self.T + 1 + 2 * APRON
        e = manifest["encoding"]
        self.scale, self.offset = e["scale"], e["offset"]
        self.present: set[tuple[int, int, int]] = set()
        for r in manifest["roots"]:
            root = json.loads((src / ROOT_PATH.format(x=r[0], y=r[1])).read_text(encoding="utf-8"))
            for level, entries in root["tiles"].items():
                self.present.update((int(level), e[0], e[1]) for e in entries)
        self.cache: dict[tuple[int, int, int], tuple[np.ndarray, np.ndarray]] = {}

    def get(self, level: int, tx: int, ty: int) -> tuple[np.ndarray, np.ndarray] | None:
        key = (level, tx, ty)
        if key not in self.present:
            return None
        if key not in self.cache:
            if len(self.cache) > 2048:
                self.cache.clear()
            q, mats, _ = decode_tile((self.src / TILE_PATH.format(z=level, x=tx, y=ty)).read_bytes(), self.n)
            self.cache[key] = (q.astype(np.float64) * self.scale + self.offset, mats if mats is not None else np.zeros_like(q, dtype=np.uint8))
        return self.cache[key]

    def window(self, level: int, j0: int, i0: int, size: int, cells_x: int, cells_y: int, fallback: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Heights, materials and 'no tile' of the level's samples j0..j0+size-1 × i0..i0+size-1
        (global sample indices; outside the grid, the nearest sample in it)."""
        T = self.T
        h = np.full((size, size), fallback)
        m = np.zeros((size, size), dtype=np.uint8)
        absent = np.ones((size, size), dtype=bool)
        js = np.clip(np.arange(j0, j0 + size), 0, cells_y)
        iis = np.clip(np.arange(i0, i0 + size), 0, cells_x)
        # The last sample of the grid belongs to the tile before it (its south or east edge).
        tys = np.minimum(js // T, max(cells_y // T - 1, 0))
        txs = np.minimum(iis // T, max(cells_x // T - 1, 0))
        for ty in np.unique(tys):
            rows = np.nonzero(tys == ty)[0]
            for tx in np.unique(txs):
                cols = np.nonzero(txs == tx)[0]
                t = self.get(level, int(tx), int(ty))
                if t is None:
                    continue
                r = js[rows] - ty * T + APRON
                c = iis[cols] - tx * T + APRON
                h[np.ix_(rows, cols)] = t[0][np.ix_(r, c)]
                m[np.ix_(rows, cols)] = t[1][np.ix_(r, c)]
                absent[np.ix_(rows, cols)] = False
        return h, m, absent


def load_roads(out: Path, manifest: dict) -> tuple[list[tuple[np.ndarray, float]], list[tuple[np.ndarray, float]]]:
    """Road lines (points in metres from the grid origin, half width) and bridge decks (deck
    points, half width) from every root's road file, each line once."""
    classes = manifest["roads"]["classes"] if manifest.get("roads") else []
    roads: dict[int, tuple[np.ndarray, float]] = {}
    decks: dict[tuple, tuple[np.ndarray, float]] = {}
    for path in sorted((out / "roads").glob("*.bin")):
        raw = json.loads(gzip.decompress(path.read_bytes()))
        for r in raw["roads"]:
            p = np.cumsum(np.asarray(r["p"], dtype=np.float64).reshape(-1, 2), axis=0) / 10
            if len(p) >= 2 and r["id"] not in roads:
                roads[r["id"]] = (p, classes[r["c"]]["width"] / 2 if r["c"] < len(classes) else 3.0)
        for b in raw.get("bridges", []):
            p = np.cumsum(np.asarray(b["p"], dtype=np.float64).reshape(-1, 3), axis=0)[:, :2] / 10
            decks[(b["r"], round(p[0, 0], 1), round(p[0, 1], 1))] = (p, b["w"] / 20)
    return list(roads.values()), list(decks.values())


def stamp(mask: np.ndarray, lines: list[tuple[np.ndarray, float]], extra: float, j0: int, i0: int, res: float, near: np.ndarray | None) -> None:
    """Sets the samples within half width + `extra` of the lines (window rows from global j0,
    columns from i0), only where `near` is set (if given)."""
    H, W = mask.shape
    for pts, half in lines:
        d = np.hypot(*np.diff(pts, axis=0).T)
        n = np.maximum(1, np.ceil(d / 2.0)).astype(int)
        t = np.concatenate([np.arange(k) / k for k in n])
        seg = np.repeat(np.arange(len(d)), n)
        p = np.vstack([pts[seg] + (pts[seg + 1] - pts[seg]) * t[:, None], pts[-1:]])
        fi, fj = p[:, 0] / res - i0, p[:, 1] / res - j0
        r = half + extra
        rc = int(math.ceil(r / res))
        inside = (fi > -rc - 1) & (fi < W + rc) & (fj > -rc - 1) & (fj < H + rc)
        if not inside.any():
            continue
        fi, fj = fi[inside], fj[inside]
        for dj in range(-rc, rc + 1):
            for di in range(-rc, rc + 1):
                ci, cj = np.rint(fi).astype(int) + di, np.rint(fj).astype(int) + dj
                ok = (ci >= 0) & (ci < W) & (cj >= 0) & (cj < H)
                ok &= np.hypot((ci - fi) * res, (cj - fj) * res) <= r
                ci, cj = ci[ok], cj[ok]
                if near is not None:
                    sel = near[cj, ci]
                    ci, cj = ci[sel], cj[sel]
                mask[cj, ci] = True


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file")
    ap.add_argument("--source", required=True, help="Copy of the region's v3 build to read from")
    args = ap.parse_args()
    t0 = time.time()
    cfg = load_region(args.region)
    if not cfg.water or not cfg.landcover:
        raise SystemExit("The region has no water (or no land cover) configured")
    water_cfg = load_water(Path(__file__).resolve().parent / cfg.water)
    src = Path(args.source).resolve()
    out = (ROOT / cfg.output).resolve()
    if src == out:
        raise SystemExit("--source must be a copy, not the output folder")
    manifest = json.loads((src / "manifest.json").read_text(encoding="utf-8"))
    if manifest["version"] != 3 or "water" in manifest["tiling"]["layers"]:
        raise SystemExit(f"--source must be a format v3 build without water (it is v{manifest['version']})")
    if "material" not in manifest["tiling"]["layers"]:
        raise SystemExit("The build has no land cover")
    grid, tiling = manifest["grid"], manifest["tiling"]
    T, levels, res = tiling["tileCells"], tiling["levels"], grid["resolution"]
    pad = cfg.margin_cells
    root_cells = T * 2 ** (levels - 1)
    scale, offset = manifest["encoding"]["scale"], manifest["encoding"]["offset"]
    fallback, sea_level = manifest["fallbackElevation"], manifest["seaLevel"]
    names = manifest["landcover"]["materials"]
    tiles = Tiles(src, manifest)
    roads, decks = load_roads(out, manifest)
    frame = SimpleNamespace(tile_cells=T, levels=levels)
    print(f"World '{cfg.name}': {len(manifest['roots'])} root tiles, {len(roads)} roads, {len(decks)} bridge decks")
    lines, falls, osm_date = [], np.zeros((0, 2)), ""
    if water_cfg.osm:
        b = grid["bounds"]
        lines, falls, osm_date = osm_waterways(water_cfg, manifest["crs"]["code"], (b[0] - pad * res, b[1] - pad * res, b[2] + pad * res, b[3] + pad * res), ROOT / "data" / "cache")

    entries = []
    lowest = math.inf
    stats = np.zeros(3)
    for r in manifest["roots"]:
        rx, ry = r[0], r[1]
        tr = time.time()
        size = root_cells + 2 * pad + 1
        j0, i0 = ry * root_cells - pad, rx * root_cells - pad
        cur, mats0, absent = tiles.window(0, j0, i0, size, grid["cellsX"], grid["cellsY"], fallback)
        missing = absent | (np.abs(cur - fallback) < 1e-3)
        # Fords: the ground of road corridors near water is not lowered (bridge decks are).
        water_near = np.isin(mats0, [names.index(n) for n in water_cfg.inland_materials if n in names])
        if water_near.any():
            from scipy import ndimage

            water_near = ndimage.binary_dilation(water_near, iterations=2)
        keep = np.zeros(cur.shape, dtype=bool)
        stamp(keep, roads, 1.0, j0, i0, res, water_near)
        under = np.zeros(cur.shape, dtype=bool)
        stamp(under, decks, 5.0, j0, i0, res, keep)
        keep &= ~under
        before = cur.copy()
        ways = window_ways(lines, falls, grid["originX"] + i0 * res, grid["originY"] - j0 * res, res, cur.shape)
        surface = water_step(cur, mats0, missing, keep, names, res, sea_level, fallback, water_cfg, ways)
        core = (slice(pad, -pad), slice(pad, -pad))
        stats += [int((cur[core] < before[core] - 0.05).sum()), int((cur[core] > before[core] + 0.05).sum()), int((~np.isnan(surface[core])).sum())]
        lowest = min(lowest, float(cur[core].min()))
        pyramid = build_pyramid(cur.astype(np.float32), levels)
        water = surface_pyramid(surface, levels)
        masks = downsample_mask(missing, levels)
        materials = [mats0]
        for level in range(1, levels):
            s = 2**level
            materials.append(tiles.window(level, j0 // s, i0 // s, root_cells // s + 2 * pad // s + 1, grid["cellsX"] // s, grid["cellsY"] // s, fallback)[1])
        written, nbytes = write_root_tiles(frame, rx, ry, pyramid, masks, pad, out, scale, offset, fallback, materials, water)
        write_root_manifest(out, rx, ry, written)
        top = written[str(levels - 1)][0]
        lmin = min(e[2] for v in written.values() for e in v)
        lmax = max(e[3] for v in written.values() for e in v)
        entries.append([rx, ry, top[2], top[3], top[4]] + r[5:])
        manifest.setdefault("_range", [math.inf, -math.inf])
        manifest["_range"] = [min(manifest["_range"][0], lmin), max(manifest["_range"][1], lmax)]
        count = sum(len(v) for v in written.values())
        print(f"  root {rx},{ry}: {count} tiles, {nbytes / 1e6:.1f} MB, {time.time() - tr:.1f} s")
    if lowest < offset:
        raise SystemExit(f"Carved ground at {lowest:.2f} m is below the encoding's offset {offset}: rebuild with build_terrain.py")
    lo, hi = manifest.pop("_range")
    manifest["version"] = FORMAT_VERSION
    manifest["tiling"]["layers"] = manifest["tiling"]["layers"] + ["water"]
    manifest["elevation"] = {"min": round(lo, 2), "max": round(hi, 2)}
    manifest["roots"] = entries
    manifest["water"] = water_manifest(water_cfg, osm_date)
    (out / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    verify_tiles(out, manifest)
    print(f"Done: {stats[0]:.0f} samples lowered, {stats[1]:.0f} raised (sea fill), {stats[2]:.0f} with a water surface, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    main()
