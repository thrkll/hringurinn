"""Surveyed trees for a built region: crowns found on aerial photos (pipeline/demtiles/imagery.py
sources) and trees mapped in OpenStreetMap (natural=tree nodes), written to small binary files per
block and recorded (with attribution) in the region's manifest.json. Run after build_terrain.py
and build_buildings.py (it reads their road and building files):

    .venv/Scripts/python pipeline/build_trees.py pipeline/regions/sw.json

Crowns: on each photo tile that holds buildings, vegetation (excess green (2G − R − B)/(R + G + B)
above `exg`) that is also textured (luminance standard deviation over `texture_px` pixels above
`texture`: crowns, not lawns), outside building footprints and drawn roads, is cleaned (closing,
opening), kept in patches of at least `min_patch_m2`, and split into crowns at the peaks of its
distance transform (at least `min_radius_m` from the patch edge, one per `peak_m` window). A
crown's radius is that distance. The game draws a tree of height `height_per_radius` × radius
(clamped to `height_m`).

The area the photos show (non-transparent pixels) is recorded per scatter chunk (`chunk_m`, the
game's config.rocks.chunk): there the game draws these trees instead of its own planted
settlement trees (woodland keeps its own). Mapped OSM trees are added everywhere, except within
`osm_dedupe_m` of a crown.

Output format (<output>/trees/{x}_{y}.bin, gzip): one file per block of `block_m` metres (x east,
z south from the grid origin), n = block_m / chunk_m chunks a side, row-major:
    covered  ceil(n² / 8) bytes, a bit per chunk (least significant first): the photos show it
    counts   n² × uint16 (little-endian): trees per chunk
    trees    3 bytes a tree, in chunk order: x, z within its chunk (units of chunk_m / 256) and
             the crown radius (decimetres, at most 25.5 m)
The manifest lists the blocks ([x, y, trees]), block_m and chunk_m. --rewrite writes the files
again from the crowns cached by the last run (data/cache/trees/<region>.npz).
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
import time
from pathlib import Path

import numpy as np
from pyproj import CRS, Transformer
from scipy import ndimage
from scipy.spatial import cKDTree

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles import osmpbf  # noqa: E402
from demtiles.imagery import _fill, _Tiles, load_roof_config  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def crowns(img: np.ndarray, res: float, blocked: np.ndarray, c: dict) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Crown centres (row, column) and radii (m) on one photo tile."""
    rgb = img[..., :3].astype(np.float32)
    alpha = img[..., 3] > 0 if img.shape[2] == 4 else np.ones(img.shape[:2], bool)
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    exg = (2 * g - r - b) / (r + g + b + 1)
    lum = rgb.mean(2)
    k = int(c["texture_px"])
    tex = np.sqrt(np.maximum(ndimage.uniform_filter(lum ** 2, k) - ndimage.uniform_filter(lum, k) ** 2, 0))
    m = (exg > c["exg"]) & (tex > c["texture"]) & alpha & ~blocked
    m = ndimage.binary_opening(ndimage.binary_closing(m, iterations=2), iterations=1)
    lbl, n = ndimage.label(m)
    if n:
        sizes = ndimage.sum(m, lbl, range(1, n + 1))
        m = np.isin(lbl, np.flatnonzero(sizes * res * res >= c["min_patch_m2"]) + 1)
    dist = ndimage.distance_transform_edt(m) * res
    win = int(round(c["peak_m"] / res)) | 1
    peaks = (dist == ndimage.maximum_filter(dist, size=win)) & (dist >= c["min_radius_m"])
    pr, pc = np.nonzero(peaks)
    return pr, pc, dist[pr, pc]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built by build_terrain.py and build_buildings.py)")
    ap.add_argument("--config", default=str(Path(__file__).resolve().parent / "trees" / "trees.json"))
    ap.add_argument("--cache", default=str(ROOT / "data" / "cache"))
    ap.add_argument("--rewrite", action="store_true", help="Write the files from the cached crowns (no detection)")
    args = ap.parse_args()
    t0 = time.time()
    region = json.loads(Path(args.region).read_text(encoding="utf-8"))
    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    c = cfg["crowns"]
    out_dir = (ROOT / region["output"]).resolve()
    manifest_path = out_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    grid = manifest["grid"]
    ox, oy = grid["originX"], grid["originY"]
    crs = CRS.from_user_input(manifest["crs"]["proj4"])
    t = manifest["tiling"]
    root_m = t["tileCells"] * 2 ** (t["levels"] - 1) * grid["resolution"]
    built = {(r[0], r[1]) for r in manifest["roots"]}
    chunk = float(c["chunk_m"])
    per_root = int(round(root_m / chunk))

    # Footprints and drawn roads (grid metres), to keep crowns off roofs and carriageways.
    rings = []
    for f in sorted((out_dir / "buildings").glob("*.json")):
        for b in json.loads(f.read_text(encoding="utf-8"))["buildings"]:
            rings.append(np.column_stack([np.asarray(b[6::2]) / 10, np.asarray(b[7::2]) / 10]))
    classes = (manifest.get("roads") or {}).get("classes") or []
    lines = []
    for p in sorted((out_dir / "roads").glob("*.bin")):
        for rd in json.loads(gzip.decompress(p.read_bytes()))["roads"]:
            lines.append((np.cumsum(np.asarray(rd["p"], float).reshape(-1, 2), axis=0) / 10, classes[rd["c"]]["width"] / 2))

    saved = Path(args.cache) / "trees" / f"{Path(args.region).stem}.npz"
    if args.rewrite:
        z = np.load(saved, allow_pickle=False)
        trees = [tuple(v) for v in z["trees"].tolist()]
        covered = set(map(tuple, z["covered"].tolist()))
        names = set(z["sources"].tolist())
        imagery = load_roof_config(Path(__file__).resolve().parent / cfg["imagery"]) if cfg.get("imagery") else None
        used = [s for s in (imagery.sources if imagery else []) if s.name in names]
    else:
        trees: list[tuple[float, float, float]] = []  # grid x, z (m), crown radius (m)
        covered: set[tuple[int, int]] = set()
        used = []
        imagery = load_roof_config(Path(__file__).resolve().parent / cfg["imagery"]) if cfg.get("imagery") else None
        for src in (imagery.sources if imagery else []):
            tiles = _Tiles(src, imagery, Path(args.cache))
            to_src = Transformer.from_crs(crs, src.crs, always_xy=True)
            to_grid = Transformer.from_crs(src.crs, crs, always_xy=True)
            # Footprints and roads in the source CRS, with boxes.
            bsrc = []
            for ring in rings:
                x, y = to_src.transform(ox + ring[:, 0], oy - ring[:, 1])
                bsrc.append(np.column_stack([x, y]))
            lsrc = []
            for xy, hw in lines:
                x, y = to_src.transform(ox + xy[:, 0], oy - xy[:, 1])
                lsrc.append((np.column_stack([x, y]), hw))
            keys = sorted({tiles.key(*p.mean(0)) for p in bsrc if tiles.covers(*p.mean(0))})
            bbox_b = np.array([[p[:, 0].min(), p[:, 1].min(), p[:, 0].max(), p[:, 1].max()] for p in bsrc]) if bsrc else np.zeros((0, 4))
            bbox_l = np.array([[p[:, 0].min() - hw, p[:, 1].min() - hw, p[:, 0].max() + hw, p[:, 1].max() + hw] for p, hw in lsrc]) if lsrc else np.zeros((0, 4))
            found = 0
            for n, key in enumerate(keys):
                img, x0, y1 = tiles.image(key)
                res = src.res_m
                h, w = img.shape[:2]
                x1, y0 = x0 + w * res, y1 - h * res
                blocked = np.zeros((h, w), bool)
                for i in np.flatnonzero((bbox_b[:, 2] > x0) & (bbox_b[:, 0] < x1) & (bbox_b[:, 3] > y0) & (bbox_b[:, 1] < y1)):
                    f = _fill((bsrc[i][:, 0] - x0) / res, (y1 - bsrc[i][:, 1]) / res, w, h)
                    if f is not None:
                        r0, r1, c0, c1, ins = f
                        blocked[r0:r1, c0:c1] |= ins
                road = np.zeros((h, w), bool)
                for i in np.flatnonzero((bbox_l[:, 2] > x0) & (bbox_l[:, 0] < x1) & (bbox_l[:, 3] > y0) & (bbox_l[:, 1] < y1)):
                    p, hw = lsrc[i]
                    cx, cy = (p[:, 0] - x0) / res, (y1 - p[:, 1]) / res
                    s = np.concatenate([[0], np.cumsum(np.hypot(np.diff(cx), np.diff(cy)))])
                    u = np.arange(0, s[-1] + 1, 0.5)
                    px, py = np.interp(u, s, cx).astype(int), np.interp(u, s, cy).astype(int)
                    ok = (px >= 0) & (px < w) & (py >= 0) & (py < h)
                    if not ok.any():
                        continue
                    one = np.zeros((h, w), bool)
                    one[py[ok], px[ok]] = True
                    road |= ndimage.binary_dilation(one, iterations=max(1, int(round((hw + c["road_margin_m"]) / res))))
                pr, pc, rad = crowns(img, res, blocked | road, c)
                # Keep the tile's core (tiles overlap by two margins), in grid coordinates.
                sx, sy = x0 + (pc + 0.5) * res, y1 - (pr + 0.5) * res
                core = (sx >= x0 + src.margin_m) & (sx < x1 - src.margin_m) & (sy > y0 + src.margin_m) & (sy <= y1 - src.margin_m)
                gx, gy = to_grid.transform(sx[core], sy[core])
                for a, b, r in zip(np.asarray(gx) - ox, oy - np.asarray(gy), rad[core]):
                    trees.append((a, b, r))
                found += int(core.sum())
                # Chunks the photo shows: chunk centres inside the tile's core on opaque pixels.
                alpha = img[..., 3] > 0 if img.shape[2] == 4 else np.ones((h, w), bool)
                cxs, cys = to_grid.transform([x0 + src.margin_m, x1 - src.margin_m], [y0 + src.margin_m, y1 - src.margin_m])
                gx0, gx1 = min(cxs) - ox, max(cxs) - ox
                gz0, gz1 = oy - max(cys), oy - min(cys)
                ii = np.arange(int(np.floor(gx0 / chunk)), int(np.ceil(gx1 / chunk)))
                jj = np.arange(int(np.floor(gz0 / chunk)), int(np.ceil(gz1 / chunk)))
                ci, cj = np.meshgrid(ii, jj)
                ccx, ccy = to_src.transform(ox + (ci.ravel() + 0.5) * chunk, oy - (cj.ravel() + 0.5) * chunk)
                col = ((np.asarray(ccx) - x0) / res).astype(int)
                row = ((y1 - np.asarray(ccy)) / res).astype(int)
                inside = (np.asarray(ccx) >= x0 + src.margin_m) & (np.asarray(ccx) < x1 - src.margin_m) & \
                         (np.asarray(ccy) > y0 + src.margin_m) & (np.asarray(ccy) <= y1 - src.margin_m)
                ok = inside & (col >= 0) & (col < w) & (row >= 0) & (row < h)
                ok[ok] &= alpha[row[ok], col[ok]]
                covered.update(zip(ci.ravel()[ok].tolist(), cj.ravel()[ok].tolist()))
                if (n + 1) % 10 == 0:
                    print(f"    {src.name}: {n + 1}/{len(keys)} tiles, {found} crowns")
            print(f"  {src.name}: {found} crowns on {len(keys)} tiles")
            if found:
                used.append(src)

        saved.parent.mkdir(parents=True, exist_ok=True)
        np.savez_compressed(saved, trees=np.array(trees, float).reshape(-1, 3), covered=np.array(sorted(covered), int).reshape(-1, 2),
                            sources=np.array([s.name for s in used]))

    # Mapped trees (OSM), where no crown was found close by.
    osm_n = 0
    if cfg.get("extract"):
        path = osmpbf.extract(cfg["extract"], Path(args.cache))
        x0, y0, x1, y1 = grid["bounds"]
        lon, lat = Transformer.from_crs(crs, "EPSG:4326", always_xy=True).transform([x0, x1, x0, x1], [y0, y0, y1, y1])
        pts = [el for el in osmpbf.points(path, lambda tg: tg.get("natural") == "tree", (min(lon), min(lat), max(lon), max(lat)))
               if "lon" in el]
        if pts:
            x, y = Transformer.from_crs("EPSG:4326", crs, always_xy=True).transform([p["lon"] for p in pts], [p["lat"] for p in pts])
            gx, gz = np.asarray(x) - ox, oy - np.asarray(y)
            near = np.zeros(len(gx), bool)
            if trees:
                tree = cKDTree(np.array([(a, b) for a, b, _ in trees]))
                near = np.isfinite(tree.query(np.column_stack([gx, gz]), distance_upper_bound=cfg["osm_dedupe_m"])[0])
            for a, b in zip(gx[~near], gz[~near]):
                trees.append((a, b, cfg["osm_radius_m"]))
            osm_n = int((~near).sum())
            stamp = osmpbf.timestamp(path)

    folder = out_dir / "trees"
    blocks, size = write_blocks(folder, np.array(trees, float).reshape(-1, 3), covered, chunk, float(c["block_m"]),
                                lambda bx, bz: (int(bx * c["block_m"] // root_m), int(bz * c["block_m"] // root_m)) in built)
    manifest["trees"] = {
        "dataset": cfg["dataset"],
        "attribution": cfg["attribution"],
        "license": cfg["license"],
        "licenseUrl": cfg["license_url"],
        "url": cfg["url"],
        "imagery": [{"dataset": s.dataset, "attribution": s.attribution, "license": s.license, "licenseUrl": s.license_url, "url": s.source_url}
                    for s in used],
        "downloaded": stamp if osm_n else time.strftime("%Y-%m-%d"),
        "path": "trees/{x}_{y}.bin",
        "block": c["block_m"],
        "chunk": chunk,
        "blocks": blocks,
        "count": sum(b[2] for b in blocks),
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"  {sum(b[2] for b in blocks)} trees ({len(trees) - osm_n} crowns, {osm_n} mapped), {len(covered)} chunks covered, "
          f"{len(blocks)} files, {size / 1e3:.0f} kB, {time.time() - t0:.1f} s")


def write_blocks(folder: Path, trees: np.ndarray, covered: set[tuple[int, int]], chunk: float, block_m: float, keep) -> tuple[list[list[int]], int]:
    """Writes the block files (see the module notes); trees = (grid x, z, radius) in metres."""
    n = int(round(block_m / chunk))
    if abs(n * chunk - block_m) > 1e-6:
        raise ValueError("block_m must be a whole number of chunks")
    folder.mkdir(exist_ok=True)
    for old in list(folder.glob("*.json")) + list(folder.glob("*.bin")):
        old.unlink()
    ok = (trees[:, 0] >= 0) & (trees[:, 1] >= 0)
    t = trees[ok]
    ci, cj = np.floor(t[:, 0] / chunk).astype(int), np.floor(t[:, 1] / chunk).astype(int)
    qx = np.clip(np.floor((t[:, 0] / chunk - ci) * 256), 0, 255).astype(np.uint8)
    qz = np.clip(np.floor((t[:, 1] / chunk - cj) * 256), 0, 255).astype(np.uint8)
    qr = np.clip(np.round(t[:, 2] * 10), 1, 255).astype(np.uint8)
    by_block: dict[tuple[int, int], list[int]] = {}
    for k, (i, j) in enumerate(zip(ci.tolist(), cj.tolist())):
        by_block.setdefault((i // n, j // n), []).append(k)
    cov_block: dict[tuple[int, int], list[int]] = {}
    for i, j in covered:
        if i >= 0 and j >= 0:
            cov_block.setdefault((i // n, j // n), []).append((j % n) * n + i % n)
    blocks, size = [], 0
    for bx, bz in sorted(set(by_block) | set(cov_block)):
        if not keep(bx, bz):
            continue
        bits = np.zeros(n * n, np.uint8)
        bits[cov_block.get((bx, bz), [])] = 1
        idx = np.array(by_block.get((bx, bz), []), int)
        local = (cj[idx] % n) * n + ci[idx] % n if len(idx) else np.zeros(0, int)
        order = np.lexsort((qx[idx], qz[idx], local)) if len(idx) else idx
        idx, local = idx[order], local[order]
        counts = np.bincount(local, minlength=n * n).astype("<u2")
        if counts.max(initial=0) >= 65535:
            raise ValueError("too many trees in a chunk")
        data = np.packbits(bits, bitorder="little").tobytes() + counts.tobytes() + np.column_stack([qx[idx], qz[idx], qr[idx]]).tobytes()
        f = folder / f"{bx}_{bz}.bin"
        f.write_bytes(gzip.compress(data, 9, mtime=0))
        size += f.stat().st_size
        blocks.append([bx, bz, int(len(idx))])
    return blocks, size


if __name__ == "__main__":
    main()
