"""Build browser terrain assets for one world (a set of root tiles) or a single region.

Usage:
    python pipeline/build_terrain.py pipeline/regions/sw.json [--source PATH] [--cache DIR] [--keep-work]

The world is processed one root tile (20.48 km by default) at a time, each with an overlap of
`margin_cells` samples, so memory does not grow with the world. Every step that looks at
neighbouring samples gives identical results where root tiles overlap, so tile edges and aprons
match across root tiles (checked at the end). See docs/terrain-pipeline.md.
"""

from __future__ import annotations

import argparse
import math
import shutil
import sys
import time
import warnings
from pathlib import Path

import numpy as np
from pyproj import CRS, Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))

from demtiles.bareground import bare_ground, bareground_manifest, corridor_mask, load_bareground, world_shapes  # noqa: E402
from demtiles.bridges import KINDS, abutment_ends, bridges_manifest, carve, deck_profiles, end_points, find_spans, load_bridges, lock_abutments, match_ends, seat_abutments, span_samples, spans_by_road, spread_ceilings, tunnel_stretches, underpasses  # noqa: E402
from demtiles.config import load_region  # noqa: E402
from demtiles.lidarground import LidarGround, lidar_manifest, load_lidar  # noqa: E402
from demtiles.grid import build_grid  # noqa: E402
from demtiles.landcover import fine_materials, load_landcover, material_pyramid  # noqa: E402
from demtiles.pyramid import build_pyramid, downsample_mask  # noqa: E402
from demtiles.roads import (  # noqa: E402
    cut_under,
    Profile,
    _densify,
    apply_class,
    apply_roadside,
    bilinear,
    class_touches,
    fetched_on,
    finish_roadside,
    load_roads,
    cut_at_rings,
    load_streets,
    osm_streets,
    road_profile,
    roads_manifest,
    building_index,
    near_buildings,
    set_walls,
    wall_lines,
    wall_probes,
    world_roads,
    write_root_roads,
)
from demtiles.source import fill_missing, open_source, read_padded_grid  # noqa: E402
from demtiles.water import load_water, osm_waterways, surface_pyramid, water_manifest, water_step, window_ways  # noqa: E402
from demtiles.writer import NODATA_CODE, prepare_output, verify_tiles, write_manifest, write_root_manifest, write_root_tiles  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent

# pyproj warns that PROJ strings are lossy; the manifest also carries the EPSG code.
warnings.filterwarnings("ignore", message="You will likely lose important projection information")


class Work:
    """Per-root intermediate arrays (padded windows) in a work folder, so memory stays bounded."""

    def __init__(self, folder: Path):
        self.folder = folder
        folder.mkdir(parents=True, exist_ok=True)

    def path(self, rx: int, ry: int, name: str) -> Path:
        return self.folder / f"r{rx}_{ry}-{name}.npy"

    def save(self, rx: int, ry: int, name: str, a: np.ndarray) -> None:
        np.save(self.path(rx, ry, name), a)

    def load(self, rx: int, ry: int, name: str, mmap: bool = False) -> np.ndarray:
        return np.load(self.path(rx, ry, name), mmap_mode="r" if mmap else None)


def choose_encoding(lo: float, hi: float, scales: list[float]) -> tuple[float, float]:
    offset = math.floor(lo) - 1.0
    for scale in sorted(scales):
        if (hi - offset) / scale <= NODATA_CODE - 1:
            return scale, offset
    raise ValueError(f"Elevation range {lo}..{hi} does not fit in 16 bits with scales {scales}")


def _point_at(xy: np.ndarray, s: float) -> tuple[float, float]:
    cum = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])
    return float(np.interp(s, cum, xy[:, 0])), float(np.interp(s, cum, xy[:, 1]))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region (world) JSON file")
    ap.add_argument("--source", help="Override the source raster path (e.g. a downloaded local copy)")
    ap.add_argument("--cache", default=str(ROOT / "data" / "cache"), help="Directory for cached source windows")
    ap.add_argument("--keep-work", action="store_true", help="Keep the intermediate per-root arrays")
    args = ap.parse_args()

    t0 = time.time()
    cfg = load_region(args.region)
    if args.source:
        cfg.source.path = args.source
    cache = Path(args.cache)
    out_dir = (ROOT / cfg.output).resolve()
    work = Work(cache / "work" / cfg.name)
    pad = cfg.margin_cells
    print(f"World '{cfg.name}' -> {out_dir}")

    # ---- 1. Frame, root tiles, elevation windows ----------------------------------------------
    env, ds = open_source(cfg.source.path)
    try:
        src_crs = CRS.from_user_input(cfg.source.crs) if cfg.source.crs else CRS.from_user_input(ds.crs)
        print(f"  source: {ds.width}x{ds.height}, {ds.res[0]:g} m, {src_crs.name}, dtype {ds.dtypes[0]}")
        frame = build_grid(cfg, src_crs, ds.transform, ds.res[0], (ds.height, ds.width))
        if cfg.frame == "source":
            rx0, ry0, rx1, ry1 = cfg.roots
        else:
            rx0, ry0, rx1, ry1 = 0, 0, frame.root_tiles_x - 1, frame.root_tiles_y - 1
        roots = [(rx, ry) for ry in range(ry0, ry1 + 1) for rx in range(rx0, rx1 + 1)]
        size = frame.root_cells * frame.resolution
        bounds = (frame.origin_x + rx0 * size, frame.origin_y - (ry1 + 1) * size, frame.origin_x + (rx1 + 1) * size, frame.origin_y - ry0 * size)
        print(f"  frame: origin ({frame.origin_x}, {frame.origin_y}), {frame.root_tiles_x}x{frame.root_tiles_y} root tiles of {size / 1000:g} km; "
              f"building {len(roots)} root tiles x {rx0}..{rx1}, y {ry0}..{ry1} ({(bounds[2] - bounds[0]) / 1000:g} x {(bounds[3] - bounds[1]) / 1000:g} km)")
        land: dict[tuple[int, int], bool] = {}
        bare_cfg = shapes = lidar = None
        if cfg.bareground:
            # Buildings and trees are taken out of the surface model (demtiles/bareground.py).
            tb = time.time()
            bare_cfg = load_bareground(Path(__file__).resolve().parent / cfg.bareground)
            m = (pad + 8) * frame.resolution
            shapes = world_shapes(bare_cfg, frame.crs, (bounds[0] - m, bounds[1] - m, bounds[2] + m, bounds[3] + m), cache)
            print(f"  bare ground: {len(shapes.buildings)} building footprints, {len(shapes.woods)} woods, {time.time() - tb:.1f} s")
            lidar_cfg = load_lidar(Path(__file__).resolve().parent / cfg.bareground)
            if lidar_cfg:
                # Surveyed ground where licensed replaces the bare ground (demtiles/lidarground.py).
                tb = time.time()
                lidar = LidarGround(lidar_cfg, frame.crs, bounds, cache)
                print(f"  lidar ground: {time.time() - tb:.1f} s")
        for rx, ry in roots:
            rg = frame.root_grid(rx, ry)
            raw = read_padded_grid(ds, rg, cache, src_crs, pad)
            filled, missing = fill_missing(raw, cfg.fill_max_search_px, cfg.fallback_elevation_m)
            work.save(rx, ry, "base", filled)
            work.save(rx, ry, "missing", missing)
            work.save(rx, ry, "cur", filled.astype(np.float64))
            land[rx, ry] = not bool(missing.all())
            print(f"  root {rx},{ry}: {100 * (1 - missing.mean()):.1f}% data")
    finally:
        ds.close()
        env.__exit__(None, None, None)
    if not any(land.values()):
        raise RuntimeError("The world contains no elevation data. Check the root tiles and source.")

    def apply_bare_ground(lines: list[tuple[np.ndarray, float]], streets: list[tuple[np.ndarray, float]] | None = None) -> None:
        """demtiles.bareground over every root window, road corridors (`lines`) protected, town
        street corridors (`streets`) opened."""
        tb = time.time()
        lowered = 0
        for rx, ry in roots:
            if not land[rx, ry]:
                continue
            rg = frame.root_grid(rx, ry)
            base, missing = work.load(rx, ry, "base"), work.load(rx, ry, "missing")
            protect = corridor_mask(lines, rg, pad, base.shape, bare_cfg.road_margin_m) if lines else None
            street_mask = corridor_mask(streets, rg, pad, base.shape, 0.0) if streets and bare_cfg.street_opening_cells > 1 else None
            bare, st = bare_ground(base, missing, rg, pad, bare_cfg, shapes, protect, street_mask)
            d = (base - bare)[pad:-pad, pad:-pad]
            lowered += int((d > 0.05).sum())
            if st["footprint"] or st["woods"]:
                print(f"  root {rx},{ry}: bare ground: {st['footprint']} footprint, {st['filter']} filtered and {st['woods']} woods samples; "
                      f"{int((d > 0.05).sum())} lowered, by {float(d[d > 0.05].mean()) if (d > 0.05).any() else 0:.2f} m on average, at most {float(d.max()):.1f} m")
            if lidar:
                bare, ls = lidar.apply(bare, rg, pad)
                if ls["covered"]:
                    print(f"  root {rx},{ry}: lidar ground: {ls['covered']} samples covered ({ls['full']} fully, {ls['flat']} in flat triangles), "
                          f"mean change {ls['mean_change']:+.2f} m")
            work.save(rx, ry, "base", bare)
            work.save(rx, ry, "cur", bare.astype(np.float64))
        print(f"  bare ground: {lowered} samples lowered, {time.time() - tb:.1f} s")

    def root_of(x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        rx = np.clip(np.floor((x - frame.origin_x) / size).astype(int), rx0, rx1)
        ry = np.clip(np.floor((frame.origin_y - y) / size).astype(int), ry0, ry1)
        return rx, ry

    def carve_roots(clear_only: bool) -> int:
        """demtiles.bridges.carve over every root window near a span."""
        lowered = 0
        res = frame.resolution
        for rx, ry in roots:
            rg = frame.root_grid(rx, ry)
            wx0, wy0 = rg.origin_x - pad * res - 100, rg.origin_y - (rg.cells_y + pad) * res - 100
            wx1, wy1 = rg.origin_x + (rg.cells_x + pad) * res + 100, rg.origin_y + pad * res + 100
            near = [sp for sp in spans if sp.pts[:, 0].max() >= wx0 and sp.pts[:, 0].min() <= wx1 and sp.pts[:, 1].max() >= wy0 and sp.pts[:, 1].min() <= wy1]
            if not near:
                continue
            cur = work.load(rx, ry, "cur")
            lowered += carve(cur, rg, pad, near, bridges_cfg, clear_only)
            work.save(rx, ry, "cur", cur)
        return lowered

    def sample_cur(pts: np.ndarray) -> np.ndarray:
        """Current surface heights at projected points (bilinear, from each point's root window)."""
        h = np.empty(len(pts))
        rxs, rys = root_of(pts[:, 0], pts[:, 1])
        for key in set(zip(rxs.tolist(), rys.tolist())):
            sel = (rxs == key[0]) & (rys == key[1])
            h[sel] = bilinear(work.load(*key, "cur", True), frame.root_grid(*key), pad, pts[sel, 0], pts[sel, 1])
        return h

    if bare_cfg and not cfg.roads:
        apply_bare_ground([])

    # ---- 2. Roads: world-level lines and profiles, corridors applied per root tile --------------
    roads_cfg = None
    streets_cfg = None
    bridges_cfg = None
    roads: list = []
    spans: list = []
    walls_by_road: dict = {}  # road index -> retaining walls (roads.wall_lines)
    if cfg.roads:
        roads_cfg = load_roads(Path(__file__).resolve().parent / cfg.roads)
        roads = world_roads(roads_cfg, frame.crs, bounds, cache)
        if cfg.streets:
            streets_cfg = load_streets(Path(__file__).resolve().parent / cfg.streets)
            offset = len(roads_cfg.classes)
            roads, streets = osm_streets(streets_cfg, frame.crs, bounds, cache, roads, [c.width for c in roads_cfg.classes], offset)
            rings = {offset + i for i, c in enumerate(streets_cfg.classes) if c.name in streets_cfg.roundabout_classes}
            roads_cfg.classes = roads_cfg.classes + streets_cfg.classes
            roads = cut_at_rings(roads, streets, rings, [c.width for c in roads_cfg.classes]) + streets
        lengths = np.zeros(len(roads_cfg.classes))
        for r in roads:
            lengths[r.cls] += float(np.hypot(*np.diff(r.xy, axis=0).T).sum())
        print("  roads: " + ", ".join(f"{c.name} {lengths[i] / 1000:.1f} km" for i, c in enumerate(roads_cfg.classes) if lengths[i] > 0))
        if bare_cfg:
            # Before the bridge decks take their heights from the ground (see apply_bare_ground).
            unprotected = set(bare_cfg.unprotected_classes)
            halves = [(r.xy, roads_cfg.classes[r.cls].width / 2, roads_cfg.classes[r.cls].name in unprotected) for r in roads]
            apply_bare_ground([(xy, hw) for xy, hw, u in halves if not u], [(xy, hw) for xy, hw, u in halves if u])
        if cfg.bridges:
            # Bridge spans: deck profiles from the DEM, then the ground under the decks is lowered
            # before any corridor is applied (see demtiles/bridges.py).
            tb = time.time()
            bridges_cfg = load_bridges(Path(__file__).resolve().parent / cfg.bridges)
            spans = find_spans(roads, [c.width for c in roads_cfg.classes], bridges_cfg, frame.crs, bounds, cache)
            deck_profiles(spans, [sample_cur(p) for p in span_samples(spans, roads, bridges_cfg)], bridges_cfg,
                          [(r.xy, roads_cfg.classes[r.cls].width / 2) for r in roads])
            lowered = carve_roots(False)
            print(f"  bridges: ground lowered under the decks at {lowered} samples (with overlaps), {time.time() - tb:.1f} s")
        by_road = spans_by_road(spans)
        # Roads passing under a deck dip to leave headroom (the DEM often fills the gap).
        ceilings = underpasses(roads, spans, bridges_cfg) if spans else {}
        if bridges_cfg:
            # A road through a short tunnel (the DEM holds what lies over it) stays under the line
            # between its portals, so its corridor cuts through.
            tunnels = tunnel_stretches(roads, bridges_cfg, frame.crs, bounds, cache)
            for ri, lst in tunnels.items():
                cum = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(roads[ri].xy, axis=0).T))])
                for s0, s1 in lst:
                    a, b = max(0.0, s0 - 5.0), min(float(cum[-1]), s1 + 5.0)
                    ha, hb = sample_cur(np.array([_point_at(roads[ri].xy, a), _point_at(roads[ri].xy, b)]))
                    for t in np.arange(s0, s1 + 0.1, 4.0):
                        top = float(ha + (hb - ha) * (t - a) / max(b - a, 1e-6)) + 0.3
                        ceilings.setdefault(ri, []).append((float(t), top, 2.0))
            if tunnels:
                print(f"  bridges: {sum(len(v) for v in tunnels.values())} tunnel stretches on {len(tunnels)} roads kept under the line between their portals")
        if ceilings:
            n, nr = sum(len(v) for v in ceilings.values()), len(ceilings)
            spread = spread_ceilings(roads, spans, ceilings, bridges_cfg.underpass_grade, sample_cur)
            print(f"  bridges: {n} road crossings under a deck on {nr} roads (the dip carried on through "
                  f"junctions onto {spread} roads)")
        abut = abutment_ends(spans) if spans else []
        held = 0
        for rx, ry in roots:
            locked = np.zeros(work.load(rx, ry, "base", True).shape, dtype=np.float32)
            held += lock_abutments(locked, frame.root_grid(rx, ry), pad, abut)
            work.save(rx, ry, "locked", locked)
            work.save(rx, ry, "roadside", np.full(work.load(rx, ry, "base", True).shape, 1e6, dtype=np.float32))
        if abut:
            print(f"  bridges: ground held beyond {len(abut)} abutments at {held} samples")
        dips: list = []  # (profile, flat half width) of roads dipping under decks
        walled: list = []  # (road index, class, profile) of roads with retaining walls
        # Walls only near buildings (roads_cfg.walls_urban_only; no footprints = no walls).
        towns = building_index(shapes.buildings if shapes else []) if roads_cfg.walls_urban_only else None
        if cfg.flatten_roads:
            res = frame.resolution
            for ci, rc in enumerate(roads_cfg.classes):
                members = [(i, r) for i, r in enumerate(roads) if r.cls == ci]
                if not members:
                    continue
                tc = time.time()
                # Sample the current surface (DEM + more major corridors) along whole lines.
                dense = [_densify(r.xy, res / 4)[0] for _, r in members]
                samples: list[np.ndarray] = []
                if rc.flatten:
                    h = sample_cur(np.concatenate(dense))
                    samples = np.split(h, np.cumsum([len(d) for d in dense])[:-1])
                profiles = []
                for k, (i, r) in enumerate(members):
                    profiles.append(road_profile(rc, r, res, (lambda p, k=k: samples[k]), by_road.get(i), ceilings.get(i),
                                                 bridges_cfg.underpass_grade if bridges_cfg else 0.08))
                    if profiles[-1].dip is not None:
                        dips.append((profiles[-1], rc.width / 2 + rc.shoulder + rc.cover * frame.resolution))
                if rc.wall_height > 0 and rc.flatten:
                    # Retaining walls where the ground beside the corridor is far above or below it.
                    probes = [wall_probes(rc, pr, res) for pr in profiles]
                    gh = np.split(sample_cur(np.concatenate(probes)), np.cumsum([len(q) for q in probes])[:-1])
                    for (i, _), pr, g in zip(members, profiles, gh):
                        set_walls(rc, pr, res, g, near_buildings(towns, pr.pts, roads_cfg.walls_building_m) if roads_cfg.walls_urban_only else None)
                        if pr.wall is not None:
                            walled.append((i, rc, pr))
                touched = 0
                for rx, ry in roots:
                    rg = frame.root_grid(rx, ry)
                    wb = (rg.origin_x - pad * res, rg.origin_y - (rg.cells_y + pad) * res, rg.origin_x + (rg.cells_x + pad) * res, rg.origin_y + pad * res)
                    if not class_touches(profiles, wb):
                        continue
                    cur, locked, roadside = work.load(rx, ry, "cur"), work.load(rx, ry, "locked"), work.load(rx, ry, "roadside")
                    apply_class(cur, locked, roadside, rg, pad, rc, profiles)
                    work.save(rx, ry, "cur", cur)
                    work.save(rx, ry, "locked", locked)
                    work.save(rx, ry, "roadside", roadside)
                    touched += 1
                print(f"  corridors '{rc.name}': {len(members)} lines, {touched} root tiles, {time.time() - tc:.1f} s")
        if dips:
            cut = 0
            for rx, ry in roots:
                cur = work.load(rx, ry, "cur")
                n = cut_under(cur, work.load(rx, ry, "locked", True), frame.root_grid(rx, ry), pad, dips, abut)
                if n:
                    work.save(rx, ry, "cur", cur)
                    cut += n
            print(f"  bridges: {len(dips)} roads dip under decks; ground lowered for them at {cut} samples")
        if spans:
            ep = end_points(spans, roads)
            eh = sample_cur(ep)
            errs = sorted(((abs(eh[2 * i + e] - sp.h[-e]), i, e) for i, sp in enumerate(spans) for e in (0, 1)
                           if sp.abut[e] and np.isfinite(eh[2 * i + e])), reverse=True)
            worst = match_ends(spans, eh)
            final = abutment_ends(spans)
            big = [x for x in errs if x[0] > 1.5]
            print(f"  bridges: deck ends matched to the roads (at most {worst:.2f} m, {len(big)} by more than 1.5 m); "
                  f"ground kept under the decks after the corridors at {carve_roots(True)} samples"
                  + "".join(f"\n    {d:.1f} m at {ep[2 * i + e, 0] - frame.origin_x:.0f},{frame.origin_y - ep[2 * i + e, 1]:.0f} "
                            f"({spans[i].name or 'unnamed'}{', underpass' if spans[i].layer == 0 else ''})" for d, i, e in big[:12]))
            if ceilings:
                # Headroom under the decks as they now are (match_ends moves them after the dips
                # were planned): the deck over each crossing nearest the planned height.
                clear = bridges_cfg.underpass_clearance_m
                cross = [(ri, sa, top, half) for ri, lst in ceilings.items() for sa, top, half in lst if half > 0]  # not those spread_ceilings added
                pts = np.array([np.array(_point_at(roads[ri].xy, sa)) for ri, sa, _, _ in cross])
                deck, over = [], []
                for (ri, sa, top, _), q in zip(cross, pts):
                    cands = []
                    for n, sp in enumerate(spans):
                        if sp.road == ri:
                            continue
                        d = np.hypot(*(sp.pts - q).T)
                        k = int(np.argmin(d))
                        if d[k] <= sp.width / 2 + 2.0:
                            cands.append((float(sp.h[k]), n))
                    h, n = min(cands, key=lambda c: abs(c[0] - top - clear)) if cands else (top + clear, -1)
                    deck.append(h)
                    over.append(n)
                keep_k = [k for k, n in enumerate(over) if n >= 0]  # under a deck (not a tunnel's ceiling)
                cross, pts, over = [cross[k] for k in keep_k], pts[keep_k], [over[k] for k in keep_k]
                deck = np.array([deck[k] for k in keep_k])
                # Where a deck came down, lower the road under it once more (cut_under: only lowers,
                # never beyond an abutment), with the same ramps.
                short = (deck - sample_cur(pts) < clear - 0.3) if len(pts) else np.zeros(0, dtype=bool)
                fix: dict[int, list[tuple[float, float, float]]] = {}
                for k in np.nonzero(short)[0]:
                    ri, sa, _, half = cross[k]
                    fix.setdefault(ri, []).append((sa, float(deck[k]) - clear, half))
                fixes = []
                for ri, lst in fix.items():
                    rc = roads_cfg.classes[roads[ri].cls]
                    q, t = _densify(roads[ri].xy, frame.resolution / 4)
                    cap = np.min([top + bridges_cfg.underpass_grade * np.maximum(0.0, np.abs(t - sc) - half) for sc, top, half in lst], axis=0)
                    dip = cap < sample_cur(q) - 0.05
                    if dip.any():
                        fixes.append((Profile(q, cap, np.zeros(len(q)), 0.0, np.zeros((0, 4)), None, dip), rc.width / 2 + rc.shoulder + rc.cover * frame.resolution))
                if fixes:
                    cut = 0
                    for rx, ry in roots:
                        cur = work.load(rx, ry, "cur")
                        n = cut_under(cur, work.load(rx, ry, "locked", True), frame.root_grid(rx, ry), pad, fixes, final)
                        if n:
                            work.save(rx, ry, "cur", cur)
                            cut += n
                    print(f"  bridges: {len(fixes)} roads lowered again under decks that came down (match_ends), at {cut} samples")
                room = deck - sample_cur(pts) if len(pts) else np.full(1, np.inf)
                low = room < clear - 0.5
                for k in np.nonzero(low)[0]:
                    if over[k] >= 0:
                        spans[over[k]].kind = KINDS.index("slab")  # a thin deck where the gap is tight
                print(f"  bridges: headroom under decks min {room.min():.1f} m, median {np.median(room):.1f} m; {int(low.sum())} under "
                      f"{clear - 0.5:.1f} m" + ("".join(f"\n    at {pts[k, 0] - frame.origin_x:.0f},{frame.origin_y - pts[k, 1]:.0f}: {room[k]:.1f} m ({roads[cross[k][0]].name or 'unnamed'})" for k in sorted(np.nonzero(low)[0], key=lambda k: room[k])[:12])))
            # Last, after every pass that lowers ground: the ground at each abutment at the deck's
            # end height, so the road leaves the deck level on the coarse grid.
            seated = 0
            under = [(pr.pts[pr.dip], hw) for pr, hw in dips if pr.dip is not None and pr.dip.any()]
            for rx, ry in roots:
                cur, locked = work.load(rx, ry, "cur"), work.load(rx, ry, "locked")
                n = seat_abutments(cur, frame.root_grid(rx, ry), pad, final, locked, under)
                if n:
                    work.save(rx, ry, "cur", cur)
                    work.save(rx, ry, "locked", locked)
                    seated += n
            print(f"  bridges: ground seated at {seated} samples around {len(final)} abutments")
        changed = total = 0
        for rx, ry in roots:
            base, cur, roadside = work.load(rx, ry, "base"), work.load(rx, ry, "cur"), work.load(rx, ry, "roadside")
            finish_roadside(cur, base, roadside, roads_cfg.roadside_cut_fill_m)
            work.save(rx, ry, "roadside", roadside)
            d = np.abs(cur - base)[pad:-pad, pad:-pad]
            changed += int((d > 0.05).sum())
            total += float(d[d > 0.05].sum())
        print(f"  road corridors: {changed} samples changed, mean |dh| {total / max(changed, 1):.2f} m")
        if walled:
            # Walls that still hold their step after every corridor (another road may fill it).
            probes = [wall_probes(rc, pr, frame.resolution) for _, rc, pr in walled]
            gh = np.split(sample_cur(np.concatenate(probes)), np.cumsum([len(q) for q in probes])[:-1])
            heights, length = [], 0.0
            for (i, rc, pr), g in zip(walled, gh):
                for kind, v in wall_lines(rc, pr, frame.resolution, g):
                    walls_by_road.setdefault(i, []).append((kind, v))
                    seg = np.hypot(*np.diff(v[:, :2], axis=0).T)
                    length += float(seg.sum())
                    heights.append(np.abs(sample_cur(v[:, :2]) - v[:, 2]))
            hs = np.concatenate(heights) if heights else np.zeros(1)
            n_walls = sum(len(w) for w in walls_by_road.values())
            print(f"  retaining walls: {n_walls} on {len(walls_by_road)} roads, {length / 1000:.2f} km; height at the face "
                  f"median {np.nanmedian(hs):.1f} m, p90 {np.nanpercentile(hs, 90):.1f} m, max {np.nanmax(hs):.1f} m")

    # ---- 3. One encoding for the whole world ------------------------------------------------------
    water_cfg = load_water(Path(__file__).resolve().parent / cfg.water) if cfg.water and cfg.landcover else None
    lo, hi = math.inf, -math.inf
    for rx, ry in roots:
        cur = work.load(rx, ry, "cur", True)
        lo, hi = min(lo, float(cur.min())), max(hi, float(cur.max()))
        del cur
    if water_cfg:
        lo -= water_cfg.max_depth_m  # lake and river beds are lowered in step 4
    if cfg.encoding:
        scale, offset = float(cfg.encoding["scale"]), float(cfg.encoding["offset"])
        if lo < offset or (hi - offset) / scale > NODATA_CODE - 1:
            raise ValueError(f"Elevation range {lo:.1f}..{hi:.1f} does not fit the configured encoding")
    else:
        scale, offset = choose_encoding(lo, hi, cfg.height_scales)
    print(f"  encoding: uint16, height = {offset} + value * {scale} (range {lo:.2f} .. {hi:.2f} m)")

    # ---- 4. Tiles, land cover and road files per root tile -----------------------------------------
    water_lines, water_falls, water_date = [], np.zeros((0, 2)), ""
    if water_cfg and water_cfg.osm:
        m = pad * frame.resolution
        water_lines, water_falls, water_date = osm_waterways(water_cfg, frame.crs, (bounds[0] - m, bounds[1] - m, bounds[2] + m, bounds[3] + m), cache)
    landcover = load_landcover(Path(__file__).resolve().parent / cfg.landcover) if cfg.landcover else None
    prepare_output(out_dir)
    root_entries = []
    total_bytes = road_bytes = n_tiles = 0
    elev_lo, elev_hi = math.inf, -math.inf
    lc_counts = np.zeros(len(landcover.materials)) if landcover else None
    for rx, ry in roots:
        if not land[rx, ry]:
            continue  # open sea: nothing to write
        tr = time.time()
        rg = frame.root_grid(rx, ry)
        cur = work.load(rx, ry, "cur").astype(np.float64)
        missing = work.load(rx, ry, "missing")
        masks = downsample_mask(missing, frame.levels)
        materials = None
        water = None
        if landcover:
            fine = fine_materials(landcover, rg, pad, cache, frame)
            if roads_cfg and roads_cfg.roadside_material:
                names = landcover.materials
                apply_roadside(fine, work.load(rx, ry, "roadside"), names.index(roads_cfg.roadside_material), [names.index(k) for k in roads_cfg.roadside_keep if k in names])
            core = fine[2 * pad : -2 * pad, 2 * pad : -2 * pad]
            lc_counts += np.bincount(core.ravel(), minlength=len(landcover.materials))
            materials = material_pyramid(fine, frame.levels, len(landcover.materials))
            del fine, core
            if water_cfg:
                # Lake, river and sea beds, and the water surface (demtiles/water.py); fords stay.
                keep = work.load(rx, ry, "locked") > 0.5 if roads_cfg else None
                res = frame.resolution
                ways = window_ways(water_lines, water_falls, rg.origin_x - pad * res, rg.origin_y + pad * res, res, cur.shape)
                surface = water_step(cur, materials[0], missing, keep, landcover.materials, res, cfg.sea_level_m, cfg.fallback_elevation_m, water_cfg, ways)
                water = surface_pyramid(surface, frame.levels)
                del surface, keep
        pyramid = build_pyramid(cur.astype(np.float32), frame.levels)
        tiles, nbytes = write_root_tiles(frame, rx, ry, pyramid, masks, pad, out_dir, scale, offset, cfg.fallback_elevation_m, materials, water)
        if not tiles:
            print(f"  root {rx},{ry}: open sea, no tiles")
            continue
        has_roads = write_root_roads(roads, frame, rx, ry, out_dir, spans=by_road if spans else None,
                                     out_step_m=bridges_cfg.out_step_m if bridges_cfg else 4.0, walls=walls_by_road) if roads else 0
        write_root_manifest(out_dir, rx, ry, tiles)
        top = tiles[str(frame.levels - 1)][0]
        filled_frac = top[4]
        lmin = min(e[2] for v in tiles.values() for e in v)
        lmax = max(e[3] for v in tiles.values() for e in v)
        elev_lo, elev_hi = min(elev_lo, lmin), max(elev_hi, lmax)
        root_entries.append([rx, ry, top[2], top[3], filled_frac, 1 if has_roads else 0])
        count = sum(len(v) for v in tiles.values())
        n_tiles += count
        total_bytes += nbytes
        road_bytes += has_roads
        print(f"  root {rx},{ry}: {count} tiles, {nbytes / 1e6:.1f} MB, roads {has_roads / 1e3:.0f} kB, {time.time() - tr:.1f} s")

    if lc_counts is not None and lc_counts.sum() > 0:
        c = lc_counts / lc_counts.sum()
        print("  land cover: " + ", ".join(f"{landcover.materials[m]} {c[m] * 100:.1f}%" for m in np.argsort(-c) if c[m] >= 0.001))

    # ---- 5. Spawn, manifest, verification ---------------------------------------------------------
    to_proj = Transformer.from_crs("EPSG:4326", frame.crs, always_xy=True)
    sx, sy = to_proj.transform(*cfg.spawn_lonlat) if cfg.spawn_lonlat else ((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2)
    if not (bounds[0] <= sx <= bounds[2] and bounds[1] <= sy <= bounds[3]):
        raise ValueError("spawn_lonlat lies outside the world")
    srx, sry = root_of(np.array([sx]), np.array([sy]))
    key = (int(srx[0]), int(sry[0]))
    sh = float(bilinear(work.load(*key, "cur", True), frame.root_grid(*key), pad, np.array([sx]), np.array([sy]))[0])
    spawn = {"x": round(sx, 2), "y": round(sy, 2), "elevation": round(sh, 2), "headingDeg": cfg.spawn_heading_deg}
    roads_info = roads_manifest(roads_cfg, fetched_on(roads_cfg, cache), streets_cfg, streets_cfg.downloaded if streets_cfg else "") if roads_cfg else None
    if roads_info and bridges_cfg and spans:
        roads_info["bridges"] = bridges_manifest(bridges_cfg, len(spans))
    manifest = write_manifest(cfg, frame, bounds, (scale, offset), (elev_lo, elev_hi), root_entries, spawn, out_dir, landcover, roads_info,
                              water_manifest(water_cfg, water_date) if water_cfg else None,
                              (bareground_manifest(bare_cfg) | ({"lidar": lidar_manifest(lidar.cfg, lidar)} if lidar else {})) if bare_cfg else None)
    verify_tiles(out_dir, manifest)
    if not args.keep_work:
        shutil.rmtree(work.folder, ignore_errors=True)
    files = sum(1 for p in out_dir.rglob("*") if p.is_file())
    print(f"Done: {len(root_entries)} root tiles, {n_tiles} tiles, {total_bytes / 1e6:.1f} MB tiles + {road_bytes / 1e3:.0f} kB roads, "
          f"{files} files, spawn {spawn}, {time.time() - t0:.1f} s")


if __name__ == "__main__":
    main()
