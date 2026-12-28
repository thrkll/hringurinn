"""Road surfaces as polygons for a built region (src/terrain/surfaces.ts draws them).

The road lines of the region's road files become carriageways of their real width: on national
roads the half widths follow Vegagerðin's surveyed edge lines (build_markings.py), tracked along
each side of the road; elsewhere the class width. Where a city has surveyed surface polygons
(Reykjavík's LUKR Samgonguflakar, fetched by fetch_cityroads.py) those replace the lines. The
union of all of them, with round corners where roads meet, is contoured into polygons per tile
(demtiles/surfaces.py): paved and gravel surfaces with an edge band, and an outer band where the
game draws shoulders and sidewalks. Bridge decks stay with the road ribbons. The surfaces get
their own heights: each road's level-0 terrain profile, smoothed along it and level across it,
blended where roads meet, on a 2.5 m lattice; the terrain samples are lowered under them so
that it never shows through (between two carriageways at different heights a few metres apart,
the 10 m terrain grid cannot follow both). Run after build_markings.py:

    .venv/Scripts/python -u pipeline/build_surfaces.py pipeline/regions/sw.json [--tiles x0 z0 x1 z1]

Output (<output>/surfaces/{x}_{y}.bin, gzip of JSON): [rings, polygons, lines, paint, heights] per base
tile (tileCells samples); the manifest lists the tiles that have a file. A ring is [x0, z0, d0, dx1, dz1, d1, ...]: centimetres from the grid origin (x east,
z south), delta coded, and d the signed distance to the surface's edge (centimetres, negative
inside; not delta coded). A polygon is [surface, outline ring, hole rings...] (indices into the
tile's rings). Rings extend into a margin around the tile; the game clips them to it. A line is
[kind (0 paint, 1 kerb), on, off, width, phase, x0, z0, dx1, dz1, ...] (cm): dashes `on` long
every on + off (0: solid), starting `phase` into the pattern. A painted shape (city surveys) is
[kind, rings, then per ring: points, x0, z0, dx, dz, ...] (cm), in every base tile it touches.
Heights: see encode_heights ([] where the tile has no drawn surface).
"""
from __future__ import annotations

import argparse
import datetime
import gzip
import json
import math
import os
import sys
import time
from multiprocessing import Pool
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles import surfaces as S  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent

SURFACES = ["paved", "gravel", "outer"]
PX = 0.5  # field sample spacing (m)
MARGIN = 24.0  # field window beyond the tile (m)
EDGE_BAND = {"paved": 0.5, "gravel": 0.9}  # edge band widths (m)
OUTER_BAND = 2.6  # shoulders and sidewalks are drawn within this of the edge (m)
OUTER_UNDER = 0.4  # ... and this far under the road's edge, so its faded edge lies on them (m)
EDGE_MARGIN = 0.35  # asphalt beyond the centre of a surveyed edge line (m)
SIMPLIFY = 0.04  # ring simplification tolerance (m)
# Kerb and shoulder corner radius per class where two roads meet (m); the smaller one counts.
CORNER = {"motorway": 14, "trunk_wide": 12, "trunk": 10, "paved": 8, "paved_narrow": 5, "gravel": 6,
          "gravel_narrow": 4, "oneway_1": 10, "oneway_2": 10, "oneway_3": 10, "roundabout": 6, "roundabout_2": 6,
          "ramp": 8, "street_main": 6, "street": 5, "street_service": 3, "street_gravel": 3}
CORNER_WINDOW = 45.0  # round corners are computed within this of the meeting point (m)
CORNER_FADE = 22.0  # ... and fade out from this distance to the window's edge (m): a corner
# between two roads running close together would otherwise fill the strip between them and stop
# in a step at the window's edge
TAPER = 40.0  # a road leaving or joining another at a shallow angle widens out over this (m)
TAPER_ANGLE = 30.0  # ... below this angle (degrees)
MIN_HOLE = 8.0  # holes in the paved surface smaller than this are paved over (m²)
# Heights (demtiles/surfaces.py, Heights): lattice spacing, how far beyond the drawn surface it
# reaches, the profile smoothing along each line, the blend between roads, where the terrain takes
# over (beyond a road's ribbon) and the clearance of the terrain under the surface (m).
HSTEP = 2.5
H_REACH = 4.0
H_NEAR = 1.8
H_MARGIN = 8  # lattice nodes beyond the tile (two terrain samples)
PSTEP = 2.0
PSIGMA = 4.0
DECK_FADE = 10.0  # a road profile eases to a bridge deck's height over this before its end (m)
DECK_REACH = 3.0  # ... where it passes within this of the end's centre (m)
DECK_DROP = 1.5  # ... and the deck end lies within this of its height (m)
H_TAU = 1.0
H_TERRAIN = 5.0
H_EMAX = 10.0
CARVE_EPS = 0.03
BENDS = dict(maxTrim=35, maxOffset=2.5, chordError=0.035, maxStepDegrees=6)  # config.ts roads.bends


# ---------------------------------------------------------------------------------------------
# Road lines, as the game reads them


def round_bends(pts: list[float]) -> tuple[np.ndarray, np.ndarray]:
    """roads.ts roundBends: each corner replaced by a tangent circular arc."""
    b = BENDS
    xs: list[float] = []
    zs: list[float] = []

    def add(x, z):
        if xs and math.hypot(x - xs[-1], z - zs[-1]) < 1e-7:
            return
        xs.append(x)
        zs.append(z)

    add(pts[0], pts[1])
    for i in range(2, len(pts) - 2, 2):
        x, z = pts[i], pts[i + 1]
        ax, az = x - pts[i - 2], z - pts[i - 1]
        bx, bz = pts[i + 2] - x, pts[i + 3] - z
        turn = math.atan2(ax * bz - az * bx, ax * bx + az * bz)
        angle = abs(turn)
        incoming = math.hypot(ax, az)
        factor = math.tan(angle / 4)
        trim = min(incoming / 2, math.hypot(bx, bz) / 2, b["maxTrim"], b["maxOffset"] / factor if factor > 0 else math.inf)
        if trim * factor <= b["chordError"] or math.pi - angle < 1e-6:
            add(x, z)
            continue
        radius = trim / math.tan(angle / 2)
        step = min(b["maxStepDegrees"] * math.pi / 180, 2 * math.acos(max(0.0, 1 - b["chordError"] / radius)))
        count = math.ceil(angle / step)
        ux, uz = ax / incoming, az / incoming
        sg = 1.0 if turn > 0 else -1.0
        for j in range(count + 1):
            t = angle * j / count
            fwd = radius * math.sin(t) - trim
            side = sg * radius * (1 - math.cos(t))
            add(x + ux * fwd - uz * side, z + uz * fwd + ux * side)
    add(pts[-2], pts[-1])
    return np.array(xs), np.array(zs)


class Road:
    def __init__(self, rid: int, cls: int, name: int, xs: np.ndarray, zs: np.ndarray):
        self.id, self.cls, self.name = rid, cls, name
        self.xs, self.zs = xs, zs
        seg = np.hypot(np.diff(xs), np.diff(zs))
        self.cum = np.concatenate([[0.0], np.cumsum(seg)])
        self.length = float(self.cum[-1])
        self.box = (xs.min(), zs.min(), xs.max(), zs.max())
        self.wl = self.wr = None  # half widths per vertex
        self.runs: list[tuple[int, int]] = []  # drawn vertex ranges [a, b]
        self.caps = [False, False]  # flat cap at the start, the end
        self.tracked = False  # half widths from surveyed edge lines

    def point(self, s: float) -> tuple[float, float, float, float]:
        k = int(np.clip(np.searchsorted(self.cum, s) - 1, 0, len(self.xs) - 2))
        l = self.cum[k + 1] - self.cum[k]
        t = 0.0 if l < 1e-9 else (s - self.cum[k]) / l
        dx, dz = self.xs[k + 1] - self.xs[k], self.zs[k + 1] - self.zs[k]
        n = math.hypot(dx, dz) or 1.0
        return self.xs[k] + dx * t, self.zs[k] + dz * t, dx / n, dz / n

    def insert(self, ss: list[float]) -> None:
        """Adds vertices at arc lengths `ss` (the line and its half widths unchanged)."""
        new = [s for s in ss if 0.0 < s < self.length and np.min(np.abs(self.cum - s)) > 0.02]
        if not new:
            return
        cum = np.sort(np.concatenate([self.cum, new]))
        wl = None if self.wl is None else np.interp(cum, self.cum, self.wl)
        wr = None if self.wr is None else np.interp(cum, self.cum, self.wr)
        tracked, caps = self.tracked, self.caps
        self.__init__(self.id, self.cls, self.name, np.interp(cum, self.cum, self.xs), np.interp(cum, self.cum, self.zs))
        self.wl, self.wr, self.tracked, self.caps = wl, wr, tracked, caps

    def resample(self, step: float) -> None:
        """Adds vertices so no segment is longer than `step` (half widths vary along it)."""
        xs, zs = [self.xs[0]], [self.zs[0]]
        for k in range(len(self.xs) - 1):
            l = self.cum[k + 1] - self.cum[k]
            n = max(1, int(math.ceil(l / step)))
            for j in range(1, n + 1):
                xs.append(self.xs[k] + (self.xs[k + 1] - self.xs[k]) * j / n)
                zs.append(self.zs[k] + (self.zs[k + 1] - self.zs[k]) * j / n)
        self.__init__(self.id, self.cls, self.name, np.array(xs), np.array(zs))


def load_roads(out_dir: Path, roots: list) -> tuple[list[Road], list[dict]]:
    roads: dict[int, Road] = {}
    bridges: dict[tuple, dict] = {}
    for r in roots:
        if len(r) > 5 and not r[5]:
            continue
        path = out_dir / "roads" / f"{r[0]}_{r[1]}.bin"
        if not path.exists():
            continue
        data = json.loads(gzip.decompress(path.read_bytes()))
        for rd in data["roads"]:
            if rd["id"] in roads:
                continue
            p, pts, x, z = rd["p"], [], 0, 0
            for i in range(0, len(p), 2):
                x += p[i]
                z += p[i + 1]
                if i == 0 or p[i] or p[i + 1]:
                    pts += [x / 10, z / 10]
            if len(pts) < 4:
                continue
            xs, zs = round_bends(pts)
            if len(xs) >= 2:
                roads[rd["id"]] = Road(rd["id"], rd["c"], rd["n"], xs, zs)
        for b in data.get("bridges", []):
            key = (b["r"], b["p"][0], b["p"][1])
            if key in bridges:
                continue
            p, x, z, y, pts, ys = b["p"], 0, 0, 0, [], []
            for i in range(0, len(p) - 2, 3):
                x += p[i]
                z += p[i + 1]
                y += p[i + 2]
                pts.append((x / 10, z / 10))
                ys.append(y / 100)
            bridges[key] = {"road": b["r"], "half": b["w"] / 20, "pts": np.array(pts), "h": np.array(ys)}
    return list(roads.values()), list(bridges.values())


# ---------------------------------------------------------------------------------------------
# Surveyed edge lines


def load_edge_lines(out_dir: Path, roots: list) -> np.ndarray:
    """Edge-line segments (x0, z0, x1, z1) of the region's marking files."""
    seen, segs = set(), []
    for r in roots:
        path = out_dir / "markings" / f"{r[0]}_{r[1]}.json"
        if not path.exists():
            continue
        m = json.loads(path.read_text(encoding="utf-8"))
        edge = m["kinds"].index("edge")
        for line in m["lines"]:
            if line[0] != edge:
                continue
            key = tuple(line[2:6])
            if key in seen:
                continue
            seen.add(key)
            x, z = line[2] / 10, line[3] / 10
            for i in range(4, len(line) - 1, 2):
                nx, nz = x + line[i] / 10, z + line[i + 1] / 10
                segs.append((x, z, nx, nz))
                x, z = nx, nz
    return np.array(segs) if segs else np.zeros((0, 4))


class SegHash:
    def __init__(self, segs: np.ndarray, cell: float = 64.0):
        self.segs, self.cell = segs, cell
        self.cells: dict[tuple[int, int], list[int]] = {}
        for k, (x0, z0, x1, z1) in enumerate(segs):
            for cx in range(int(min(x0, x1) // cell), int(max(x0, x1) // cell) + 1):
                for cz in range(int(min(z0, z1) // cell), int(max(z0, z1) // cell) + 1):
                    self.cells.setdefault((cx, cz), []).append(k)

    def near(self, box, reach: float) -> np.ndarray:
        c = self.cell
        out: set[int] = set()
        for cx in range(int((box[0] - reach) // c), int((box[2] + reach) // c) + 1):
            for cz in range(int((box[1] - reach) // c), int((box[3] + reach) // c) + 1):
                out.update(self.cells.get((cx, cz), ()))
        return np.fromiter(out, dtype=np.int64)


TRACK_STEP = 2.0
TRACK_REACH = 7.0  # beyond the class half width (lane gains)
EDGE_MIN = 1.2  # edge lines nearer the road line than this are not its edges (m) ...
EDGE_MIN_FRAC = 0.45  # ... nor nearer than this share of the class half width (the solid lines
# either side of a 2+1 road's middle barrier are surveyed as edge lines)


LANE_MIN, LANE_MAX = 2.6, 4.8  # an edge line this far beyond a tracked one bounds a lane more (m)
MEDIAN_MAX = 4.5  # another road's edge line this near a tracked one: the median between is paved (m)
EXTRA_RUN = 30.0  # ... where either runs this long (m)
OWNER_NEAR = 0.75  # an edge line this much nearer another road's line is that road's (m)


class RoadPoints:
    """The road lines nearest to points (samples every 2 m along the drawn roads)."""

    def __init__(self, roads: list[Road], drawn: list[bool]):
        from scipy.spatial import cKDTree
        pts, ids = [], []
        for k, r in enumerate(roads):
            if not drawn[r.cls] or r.length <= 0:
                continue
            ss = np.linspace(0, r.length, max(2, int(r.length // 2) + 1))
            pts.append(np.column_stack([np.interp(ss, r.cum, r.xs), np.interp(ss, r.cum, r.zs)]))
            ids.append(np.full(len(ss), k))
        self.tree = cKDTree(np.concatenate(pts)) if pts else None
        self.ids = np.concatenate(ids) if ids else np.zeros(0, dtype=np.int64)

    def other(self, x: np.ndarray, z: np.ndarray, k: int, d: np.ndarray) -> np.ndarray:
        """True where a road line other than road k lies nearer (x, z) than d - OWNER_NEAR."""
        if self.tree is None or len(x) == 0:
            return np.zeros(len(x), dtype=bool)
        dist, i = self.tree.query(np.column_stack([x, z]))
        return (self.ids[i] != k) & (dist < d - OWNER_NEAR)


def _extra(o: np.ndarray, cands: list[np.ndarray], owned: list[np.ndarray]) -> np.ndarray:
    """Where a side's tracked edge `o` has a further lane or a narrow median beyond it: the edge
    to draw instead (NaN elsewhere). A lane: an edge line of the road's own LANE_MIN..LANE_MAX
    beyond, followed on while it tapers in. A median: another road's edge line within
    MEDIAN_MAX, paved to the middle (that road paves the other half). Either over EXTRA_RUN."""
    n = len(o)
    ext = np.full(n, np.nan)
    kind = np.zeros(n, dtype=np.int8)  # 1 lane, 2 median
    for i in range(n):
        if np.isnan(o[i]) or not len(cands[i]):
            continue
        c, own = cands[i], owned[i]
        lane = c[~own & (c >= o[i] + LANE_MIN) & (c <= o[i] + LANE_MAX)]
        if len(lane):
            ext[i] = lane[np.argmin(np.abs(lane - o[i] - 3.5))]
            kind[i] = 1
            continue
        med = c[own & (c > o[i] + 0.5) & (c <= o[i] + MEDIAN_MAX)]
        if len(med):
            m = med.min()
            ext[i] = (o[i] + m) / 2 + 0.3 - EDGE_MARGIN
            kind[i] = 2
    # Runs of one kind along a smooth line.
    keep = np.zeros(n, dtype=bool)
    i = 0
    need = int(EXTRA_RUN / TRACK_STEP)
    while i < n:
        if not kind[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and kind[j + 1] == kind[i] and abs(ext[j + 1] - ext[j]) < 0.6:
            j += 1
        if j - i + 1 >= need:
            keep[i:j + 1] = True
            if kind[i] == 1:  # follow the lane's line on as it tapers in
                for step, start in ((-1, i), (1, j)):
                    a, last = start + step, ext[start]
                    while 0 <= a < n and not np.isnan(o[a]) and len(cands[a]):
                        c = cands[a][~owned[a]]
                        c = c[(np.abs(c - last) < 0.6) & (c > o[a] + 0.2) & (c <= o[a] + LANE_MAX)]
                        if not len(c):
                            break
                        last = ext[a] = c[np.argmin(np.abs(c - last))]
                        keep[a] = True
                        a += step
        i = j + 1
    ext[~keep] = np.nan
    return ext


def track_edges(road: Road, hw: float, edges: SegHash, k: int = -1, owners: RoadPoints | None = None) -> tuple[np.ndarray, np.ndarray] | None:
    """Surveyed edge-line offsets (left, right; NaN where none) every TRACK_STEP metres along a
    road, following each side's line continuously (Viterbi over the lines crossing each
    cross-section: near the class width at first, smooth along the road, gaps allowed), then
    widened over a further lane or a narrow median (_extra; `k`: the road's index in `owners`)."""
    reach = hw + TRACK_REACH
    cand = edges.near(road.box, reach)
    if len(cand) == 0:
        return None
    segs = edges.segs[cand]
    n = max(2, int(math.ceil(road.length / TRACK_STEP)) + 1)
    ss = np.linspace(0, road.length, n)
    pts = np.array([road.point(s) for s in ss])
    px, pz, tx, tz = pts[:, 0:1], pts[:, 1:2], pts[:, 2:3], pts[:, 3:4]
    ax, az = segs[None, :, 0], segs[None, :, 1]
    dx, dz = segs[None, :, 2] - ax, segs[None, :, 3] - az
    ll = np.maximum(dx * dx + dz * dz, 1e-9)
    ln = np.sqrt(ll)
    dot = (dx * tx + dz * tz) / ln
    t = ((px - ax) * dx + (pz - az) * dz) / ll
    qx, qz = ax + dx * t, az + dz * t
    off = (qx - px) * tz - (qz - pz) * tx  # + left
    emin = max(EDGE_MIN, EDGE_MIN_FRAC * hw)
    ok = (np.abs(dot) > 0.9) & (t * ln > -0.2) & ((t - 1) * ln < 0.2) & (np.abs(off) <= reach) & (np.abs(off) >= emin)
    if not ok.any():
        return None
    other = np.zeros_like(ok)
    if owners is not None:
        other[ok] = owners.other(qx[ok], qz[ok], k, np.abs(off[ok]))
    result = []
    for side in (1.0, -1.0):
        cands, alls, owned = [], [], []
        for i in range(n):
            sel = ok[i] & (side * off[i] > 0)
            a = np.round(side * off[i][sel], 2)
            alls.append(a)
            owned.append(other[i][sel])
            o = np.unique(a)
            if len(o) > 6:
                o = o[np.argsort(np.abs(o - hw))[:6]]
            cands.append(o)
        tracked = _viterbi(cands, hw)
        if owners is not None:
            ext = _extra(tracked, alls, owned)
            tracked = np.where(np.isnan(ext), tracked, np.fmax(tracked, ext))
        result.append(tracked)
    if np.all(np.isnan(result[0])) and np.all(np.isnan(result[1])):
        return None
    return result[0], result[1]


MISS = 1.2  # cost of a cross-section without a line
JUMP = 10.0  # cost of a line jump
PRIOR = 0.15  # cost per metre away from the class width


def _viterbi(cands: list[np.ndarray], hw: float) -> np.ndarray:
    n = len(cands)
    # States per step: the candidates, then 'none' (last).
    cost = np.concatenate([PRIOR * np.abs(cands[0] - hw), [MISS]])
    back = []
    for i in range(1, n):
        prev, cur = cands[i - 1], cands[i]
        emit = np.concatenate([PRIOR * np.abs(cur - hw), [MISS]])
        m, k = len(prev), len(cur)
        trans = np.empty((m + 1, k + 1))
        if m and k:
            d = np.abs(cur[None, :] - prev[:, None])
            trans[:m, :k] = np.where(d < 0.6, (d / 0.15) ** 2, JUMP)
        trans[:m, k] = 0.5 * JUMP * 0.3  # losing the line
        trans[m, :k] = 0.5 * JUMP * 0.3  # finding one
        trans[m, k] = 0.0
        tot = cost[:, None] + trans
        arg = np.argmin(tot, axis=0)
        cost = tot[arg, np.arange(k + 1)] + emit
        back.append(arg)
    out = np.full(n, np.nan)
    s = int(np.argmin(cost))
    for i in range(n - 1, -1, -1):
        if s < len(cands[i]):
            out[i] = cands[i][s]
        if i > 0:
            s = int(back[i - 1][s])
    return out


def fill_profile(o: np.ndarray, hw: float) -> np.ndarray:
    """Half widths from tracked edge offsets: gaps up to 60 m bridged, longer ones ease back to the
    class width over 30 m; smoothed over 10 m."""
    n = len(o)
    w = np.where(np.isnan(o), np.nan, o + EDGE_MARGIN)
    have = ~np.isnan(w)
    if not have.any():
        return np.full(n, hw)
    idx = np.arange(n)
    filled = np.interp(idx, idx[have], w[have])
    # Long gaps: blend to the class width away from the nearest surveyed sample.
    near = np.full(n, np.inf)
    last = -np.inf
    for i in range(n):
        if have[i]:
            last = i
        near[i] = i - last
    last = np.inf
    for i in range(n - 1, -1, -1):
        if have[i]:
            last = i
        near[i] = min(near[i], last - i)
    gap_len = np.zeros(n)
    i = 0
    while i < n:
        if have[i]:
            i += 1
            continue
        j = i
        while j < n and not have[j]:
            j += 1
        gap_len[i:j] = (j - i) * TRACK_STEP if (i > 0 and j < n) else np.inf
        i = j
    ease = np.clip((near * TRACK_STEP - 0) / 30.0, 0, 1)
    blend = np.where(gap_len > 60, ease, 0.0)
    w = filled * (1 - blend) + hw * blend
    k = 5
    pad = np.pad(w, k, mode="edge")
    return np.convolve(pad, np.ones(2 * k + 1) / (2 * k + 1), mode="valid")


# ---------------------------------------------------------------------------------------------
# City surface polygons


def load_city_polygons(cache: Path, grid: dict) -> list[dict]:
    """Reykjavík's surveyed carriageways and parking (LUKR Samgonguflakar), in grid metres."""
    out, seen = [], set()
    ox, oy = grid["originX"], grid["originY"]
    for f in sorted((cache / "cityroads" / "reykjavik").glob("surfaces-*.json")):
        for ft in json.loads(f.read_text(encoding="utf-8"))["features"]:
            p = ft["properties"]
            oid = p.get("OBJECTID")
            if oid in seen:
                continue
            seen.add(oid)
            teg = p.get("TEG") or 0
            if not (11 <= teg <= 15 or 21 <= teg <= 23):
                continue
            rings = []
            for ring in ft["geometry"]["coordinates"]:
                a = np.array(ring, dtype=np.float64)
                # ISN93 (EPSG:3057) to the region's ISN2016 (EPSG:8088) grid: the same projection,
                # offset false origin.
                a[:, 0] = a[:, 0] + 2200000.0 - ox
                a[:, 1] = oy - (a[:, 1] - 200000.0)
                if len(a) > 1 and np.allclose(a[0], a[-1]):
                    a = a[:-1]
                if len(a) >= 3:
                    a = S.simplify_ring(a, 0.03)
                if len(a) >= 3:
                    rings.append(a)
            if rings:
                allp = np.concatenate(rings)
                out.append({"rings": rings, "box": (allp[:, 0].min(), allp[:, 1].min(), allp[:, 0].max(), allp[:, 1].max()),
                            "gravel": p.get("GOTUFLOKKUR") == 4})
    return out


AMID_RUN = 60.0  # stretches of road lines shorter than this, amid the city survey, are its (m)
AMID_REACH = 8.0  # ... where every vertex has the survey within this (m)
_AMID_DIRS = [(math.cos(a), math.sin(a)) for a in np.arange(8) * math.pi / 4]


def _amid(x: float, z: float, polys: list[dict], index: dict, cell: float) -> bool:
    """Whether a city polygon lies within AMID_REACH of (x, z)."""
    return any(covered(x + AMID_REACH * c, z + AMID_REACH * s, polys, index, cell) for c, s in _AMID_DIRS)


def covered(x: float, z: float, polys: list[dict], index: dict, cell: float) -> bool:
    for k in index.get((int(x // cell), int(z // cell)), ()):
        p = polys[k]
        b = p["box"]
        if b[0] <= x <= b[2] and b[1] <= z <= b[3]:
            inside = S.point_in_ring(x, z, p["rings"][0]) and not any(S.point_in_ring(x, z, h) for h in p["rings"][1:])
            if inside:
                return True
    return False



# ---------------------------------------------------------------------------------------------
# Lines: markings and kerbs

LINE_WIDTH = 0.12  # painted line width where the survey gives none (m)
KERB_WIDTH = 0.15
# Surveyed pattern names (build_markings.py): (offset left of the line, on, off) per drawn line.
PATTERNS = {"solid": [(0, 0, 0)], "3/9": [(0, 3, 9)], "9/3": [(0, 9, 3)], "1/3": [(0, 1, 3)], "2/2": [(0, 2, 2)],
            "3/3": [(0, 3, 3)], "1/1": [(0, 1, 1)], "3/1": [(0, 3, 1)], "5/5": [(0, 5, 5)],
            "double": [(0.15, 0, 0), (-0.15, 0, 0)], "solid|3/9": [(0.15, 0, 0), (-0.15, 3, 9)], "3/9|solid": [(0.15, 3, 9), (-0.15, 0, 0)]}
# Generated markings per class where nothing is surveyed (config.ts roads.markings).
SCHEME = {"motorway": "wide", "trunk_wide": "wide", "trunk": "full", "paved": "centre", "paved_narrow": "edges", "street_main": "centre",
          "ramp": "solid", "roundabout": "solid", "roundabout_2": "full", "oneway_1": "lanes", "oneway_2": "lanes", "oneway_3": "lanes"}
EDGE_INSET = 0.35  # generated edge lines: centre this far inside the edge (m)


def offset_line(pts: np.ndarray, o) -> np.ndarray:
    """A polyline moved `o` metres to its left (o a number or one per vertex; left normal (tz, -tx))."""
    d = np.diff(pts, axis=0)
    n = np.hypot(d[:, 0], d[:, 1])[:, None]
    t = d / np.maximum(n, 1e-9)
    tv = np.vstack([t[:1], t[:-1] + t[1:], t[-1:]])
    tv /= np.maximum(np.hypot(tv[:, 0], tv[:, 1])[:, None], 1e-9)
    # Mitre: keep the offset distance from both segments.
    cos = np.ones(len(pts))
    cos[1:-1] = np.clip((tv[1:-1] * t[:-1]).sum(1), 0.5, 1.0)
    nrm = np.stack([tv[:, 1], -tv[:, 0]], axis=1) / cos[:, None]
    return pts + nrm * np.asarray(o, dtype=np.float64).reshape(-1, 1)


def _line(pts, kind, on, off, width):
    pts = np.asarray(pts, dtype=np.float64)
    return {"pts": pts, "kind": kind, "on": on, "off": off, "width": width,
            "box": (pts[:, 0].min(), pts[:, 1].min(), pts[:, 0].max(), pts[:, 1].max())}


def load_marking_lines(out_dir: Path, roots: list) -> list[dict]:
    """Vegagerðin's surveyed marking lines (build_markings.py), each pattern line as drawn."""
    seen, out = set(), []
    for r in roots:
        path = out_dir / "markings" / f"{r[0]}_{r[1]}.json"
        if not path.exists():
            continue
        m = json.loads(path.read_text(encoding="utf-8"))
        for line in m["lines"]:
            key = tuple(line[:6]) + (len(line),)
            if key in seen:
                continue
            seen.add(key)
            x, z, pts = line[2] / 10, line[3] / 10, []
            pts.append((x, z))
            for i in range(4, len(line) - 1, 2):
                x, z = x + line[i] / 10, z + line[i + 1] / 10
                pts.append((x, z))
            pts = np.array(pts)
            keep = np.concatenate([[True], np.hypot(*np.diff(pts, axis=0).T) > 1e-6])
            pts = pts[keep]
            if len(pts) < 2:
                continue
            for o, on, off in PATTERNS.get(m["patterns"][line[1]], [(0, 0, 0)]):
                out.append(_line(offset_line(pts, o) if o else pts, 0, on, off, LINE_WIDTH))
    return out


def _dash(desc: str) -> tuple[float, float]:
    """LUKR LINUGERD: 'Óbrotin' (solid) or 'a+b' (a metres on, b off; decimal commas)."""
    d = (desc or "").split(",")[0] if "+" not in (desc or "") else desc
    if "+" not in d:
        return 0.0, 0.0
    head = desc.split("b=")[0].strip().rstrip(",").strip()
    try:
        a, b = head.split("/")[0].split("+")
        return float(a.replace(",", ".")), float(b.replace(",", ".").strip())
    except ValueError:
        return 0.0, 0.0


def load_city_lines(cache: Path, grid: dict) -> list[dict]:
    """Reykjavík's surveyed marking lines and kerbs (LUKR), in grid metres."""
    ox, oy = grid["originX"], grid["originY"]
    out, seen = [], set()
    for layer in ("marking_lines", "edges"):
        for f in sorted((cache / "cityroads" / "reykjavik").glob(f"{layer}-*.json")):
            for ft in json.loads(f.read_text(encoding="utf-8"))["features"]:
                p = ft["properties"]
                oid = (layer, p.get("OBJECTID"))
                if oid in seen:
                    continue
                seen.add(oid)
                if layer == "edges":
                    if p.get("FLOKKUR") != "2145":
                        continue
                    kind, on, off, width = 1, 0.0, 0.0, KERB_WIDTH
                else:
                    if not p.get("TEGUND"):
                        continue
                    on, off = _dash(p.get("LINUGERD") or "")
                    kind, width = 0, float(p.get("BREIDD") or LINE_WIDTH)
                for path in ft["geometry"]["coordinates"]:
                    a = np.array(path, dtype=np.float64)[:, :2]
                    a[:, 0] = a[:, 0] + 2200000.0 - ox
                    a[:, 1] = oy - (a[:, 1] - 200000.0)
                    if len(a) >= 2:
                        out.append(_line(a, kind, on, off, width))
    return out


def load_city_paint(cache: Path, grid: dict) -> list[dict]:
    """Reykjavík's surveyed painted shapes (LUKR marking areas: arrows, crossing stripes, symbols),
    white ones only, in grid metres: one shape per outer ring, with the holes inside it."""
    ox, oy = grid["originX"], grid["originY"]
    out, seen = [], set()
    for f in sorted((cache / "cityroads" / "reykjavik").glob("marking_areas-*.json")):
        for ft in json.loads(f.read_text(encoding="utf-8"))["features"]:
            p = ft["properties"]
            if p.get("OBJECTID") in seen or not (p.get("LITUR") or "").startswith("Hv"):
                continue
            seen.add(p.get("OBJECTID"))
            rings = []
            for ring in ft["geometry"]["coordinates"]:
                a = np.array(ring, dtype=np.float64)[:, :2]
                a[:, 0] = a[:, 0] + 2200000.0 - ox
                a[:, 1] = oy - (a[:, 1] - 200000.0)
                a = S.simplify_ring(a, 0.02)
                if len(a) >= 3:
                    rings.append(a)
            # Outer rings are clockwise in the survey (northing up): counter-clockwise here (z south).
            outers = [r for r in rings if S.signed_area(r) > 0] or rings[:1]
            holes = [r for r in rings if not any(r is o for o in outers)]
            for o in outers:
                hs = [h for h in holes if S.point_in_ring(h[0][0], h[0][1], o)]
                out.append({"rings": [o] + hs, "box": (o[:, 0].min(), o[:, 1].min(), o[:, 0].max(), o[:, 1].max())})
    return out


def tile_paint(tx: int, tz: int, size: float, paint: list[dict], paint_boxes: np.ndarray) -> list[list[int]]:
    """Painted shapes touching a base tile: [kind 0, rings, then per ring points, x0, z0, dx, dz, ...] (cm)."""
    if not len(paint):
        return []
    bx0, bz0, bx1, bz1 = tx * size, tz * size, (tx + 1) * size, (tz + 1) * size
    hit = np.nonzero((paint_boxes[:, 2] >= bx0) & (paint_boxes[:, 0] <= bx1) & (paint_boxes[:, 3] >= bz0) & (paint_boxes[:, 1] <= bz1))[0]
    out = []
    for k in hit:
        rec = [0, len(paint[k]["rings"])]
        for r in paint[k]["rings"]:
            c = np.round(r * 100).astype(np.int64)
            d = np.concatenate([c[:1], np.diff(c, axis=0)])
            rec += [len(c)] + d.ravel().tolist()
        out.append(rec)
    return out


def _resample(pts: np.ndarray, step: float) -> tuple[np.ndarray, np.ndarray]:
    """Points every `step` metres along a polyline (and its vertices' arc lengths)."""
    seg = np.hypot(*np.diff(pts, axis=0).T)
    cum = np.concatenate([[0.0], np.cumsum(seg)])
    n = max(2, int(math.ceil(cum[-1] / step)) + 1)
    ss = np.linspace(0, cum[-1], n)
    return np.stack([np.interp(ss, cum, pts[:, 0]), np.interp(ss, cum, pts[:, 1])], axis=1), ss


def line_records(pts: np.ndarray, ss: np.ndarray, ok: np.ndarray, kind: int, on: float, off: float, width: float, phase0: float = 0.0) -> list[list[int]]:
    """Records [kind, on, off, width, phase, x0, z0, dx, dz, ...] (cm) of the runs of a sampled line
    where `ok`; phase = arc length of the run's start (dashes stay in step across tiles)."""
    out = []
    i, n = 0, len(pts)
    while i < n:
        if not ok[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and ok[j + 1]:
            j += 1
        if ss[j] - ss[i] >= 1.0:
            run = S.simplify_line(pts[i:j + 1], 0.02)
            c = np.round(run * 100).astype(np.int64)
            enc = np.empty_like(c)
            enc[0] = c[0]
            enc[1:] = np.diff(c, axis=0)
            out.append([kind, int(round(on * 100)), int(round(off * 100)), int(round(width * 100)), int(round((phase0 + ss[i]) * 100))] + enc.ravel().tolist())
        i = j + 1
    return out


# ---------------------------------------------------------------------------------------------
# Widths, drawn stretches and meeting points


def prepare(roads: list[Road], classes: list[dict], edges: SegHash, city: list[dict], bridges: list[dict]) -> list[tuple]:
    """Half widths and drawn stretches of every road; returns the meeting points (x, z, road a,
    road b, corner radius) where round corners join two roads."""
    t0 = time.time()
    drawn = [c["surface"] in ("paved", "gravel") for c in classes]
    hw_cls = [c["width"] / 2 for c in classes]
    cell = 200.0
    cindex: dict[tuple[int, int], list[int]] = {}
    for k, p in enumerate(city):
        b = p["box"]
        for cx in range(int(b[0] // cell), int(b[2] // cell) + 1):
            for cz in range(int(b[1] // cell), int(b[3] // cell) + 1):
                cindex.setdefault((cx, cz), []).append(k)
    tracked = 0
    owners = RoadPoints(roads, drawn)
    for k, r in enumerate(roads):
        if not drawn[r.cls]:
            continue
        hw = hw_cls[r.cls]
        prof = track_edges(r, hw, edges, k, owners) if classes[r.cls]["surface"] == "paved" and len(edges.segs) else None
        if prof is not None:
            tracked += 1
            r.resample(4.0)  # (resets the road's state)
            r.tracked = True
            ss = np.linspace(0, r.length, len(prof[0]))
            r.wl = np.interp(r.cum, ss, fill_profile(prof[0], hw))
            r.wr = np.interp(r.cum, ss, fill_profile(prof[1], hw))
        else:
            r.wl = np.full(len(r.xs), hw)
            r.wr = np.full(len(r.xs), hw)
    print(f"  edge lines tracked on {tracked} roads ({time.time() - t0:.0f} s)")
    # Ends running straight on into another road: flat caps, and the wider tapers to the narrower.
    ends: dict[tuple[int, int], list[tuple[int, int]]] = {}
    for k, r in enumerate(roads):
        if not drawn[r.cls]:
            continue
        for e in (0, 1):
            i = 0 if e == 0 else -1
            ends.setdefault((int(r.xs[i] // 2), int(r.zs[i] // 2)), []).append((k, e))

    def direction(r: Road, e: int) -> tuple[float, float]:
        """Unit direction leaving the line at end e."""
        s = min(5.0, r.length)
        x0, z0, _, _ = r.point(0 if e == 0 else r.length)
        x1, z1, _, _ = r.point(s if e == 0 else r.length - s)
        n = math.hypot(x1 - x0, z1 - z0) or 1.0
        return (x0 - x1) / n, (z0 - z1) / n

    for k, r in enumerate(roads):
        if not drawn[r.cls]:
            continue
        for e in (0, 1):
            i = 0 if e == 0 else -1
            x, z = r.xs[i], r.zs[i]
            dx, dz = direction(r, e)
            for gx in range(int(x // 2) - 1, int(x // 2) + 2):
                for gz in range(int(z // 2) - 1, int(z // 2) + 2):
                    for (k2, e2) in ends.get((gx, gz), ()):
                        if k2 == k:
                            continue
                        r2 = roads[k2]
                        j = 0 if e2 == 0 else -1
                        if math.hypot(r2.xs[j] - x, r2.zs[j] - z) > 1.0:
                            continue
                        ex, ez = direction(r2, e2)
                        if dx * ex + dz * ez < -math.cos(math.radians(30)):  # runs straight on
                            r.caps[e] = True
                            # Taper the wider to the narrower over 50 m.
                            for w_self, w_other in ((r.wl, r2.wr if e == e2 else r2.wl), (r.wr, r2.wl if e == e2 else r2.wr)):
                                target = float(w_other[j])
                                own = float(w_self[i])
                                if own > target + 0.1:
                                    L = min(50.0, 0.5 * r.length)
                                    sdist = r.cum if e == 0 else r.length - r.cum
                                    f = np.clip(1 - sdist / L, 0, 1)
                                    w_self[:] = w_self + (target - own) * (f * f * (3 - 2 * f))
    # Drawn stretches: not inside city polygons (they draw the surface), not on bridge decks.
    decks: dict[int, list[tuple[float, float]]] = {}
    byid = {r.id: r for r in roads}
    for b in bridges:
        r = byid.get(b["road"])
        if r is None:
            continue
        ss = [_project(r, x, z) for x, z in b["pts"]]
        decks.setdefault(r.id, []).append((min(ss), max(ss)))
    for r in roads:
        # Vertices at the decks' ends, so the drawn stretches end exactly there.
        if r.id in decks and drawn[r.cls]:
            r.insert([s for span in decks[r.id] for s in span])
        if not drawn[r.cls]:
            continue
        n = len(r.xs)
        keep = np.ones(n, dtype=bool)
        if city:
            for i in range(n):
                keep[i] = not covered(r.xs[i], r.zs[i], city, cindex, cell)
        cov = ~keep
        for s0, s1 in decks.get(r.id, ()):
            keep &= ~((r.cum > s0 + 0.01) & (r.cum < s1 - 0.01))
        runs = []
        i = 0
        while i < n:
            if not keep[i]:
                i += 1
                continue
            j = i
            while j + 1 < n and keep[j + 1]:
                j += 1
            runs.append((i, j))
            i = j + 1
        if city and cov.any():
            # A short stretch going on from the city survey and lying amid it (a line on the
            # verge between two surveyed carriageways) is the survey's: not drawn again.
            runs = [(a, b) for a, b in runs
                    if not (r.cum[b] - r.cum[a] < AMID_RUN
                            and ((a > 0 and cov[a - 1]) or (b < n - 1 and cov[b + 1]))
                            and all(_amid(r.xs[k], r.zs[k], city, cindex, cell) for k in range(a, b + 1)))]
        r.runs = runs
        r.decks = decks.get(r.id, [])
    # Meeting points: a road end on another road (not running straight on).
    corners = []
    seg_index: dict[tuple[int, int], list[int]] = {}
    c2 = 50.0
    for k, r in enumerate(roads):
        if not drawn[r.cls]:
            continue
        b = r.box
        for cx in range(int(b[0] // c2), int(b[2] // c2) + 1):
            for cz in range(int(b[1] // c2), int(b[3] // c2) + 1):
                seg_index.setdefault((cx, cz), []).append(k)
    name_of = [c["name"] for c in classes]
    for k, r in enumerate(roads):
        if not drawn[r.cls]:
            continue
        for e in (0, 1):
            if r.caps[e]:
                continue
            i = 0 if e == 0 else -1
            x, z = r.xs[i], r.zs[i]
            dx, dz = direction(r, e)
            for k2 in seg_index.get((int(x // c2), int(z // c2)), ()):
                if k2 == k:
                    continue
                r2 = roads[k2]
                d, s2 = _distance(r2, x, z)
                hw2 = max(float(np.interp(s2, r2.cum, r2.wl)), float(np.interp(s2, r2.cum, r2.wr)))
                if d > hw2 + 1.5:
                    continue
                if any(a - 1 <= s2 <= b + 1 for a, b in getattr(r2, "decks", [])):
                    continue  # passes over or under on a bridge
                _, _, tx, tz = r2.point(s2)
                sin = abs(dx * tz - dz * tx)
                # The side of r2 that r (ending here, leaving along (dx, dz)) comes from.
                nx, nz = tz, -tx
                if nx * -dx + nz * -dz < 0:
                    nx, nz = -nx, -nz
                rad = min(CORNER.get(name_of[r.cls], 5), CORNER.get(name_of[r2.cls], 5))
                ang = math.degrees(math.asin(min(1.0, sin)))
                if ang < TAPER_ANGLE and d <= hw2 + 0.5:
                    _taper_into(r, e, r2, s2)
                if ang < 40:
                    rad *= max(0.15, ang / 40)
                px, pz, _, _ = r2.point(s2)
                corners.append((x, z, k, k2, rad, px, pz, nx, nz))
    n_ends = len(corners)
    corners += _crossings(roads, drawn, name_of)
    print(f"  {n_ends} meeting points, {len(corners) - n_ends} crossings ({time.time() - t0:.0f} s)")
    return corners


def _taper_into(r: Road, e: int, r2: Road, s2: float) -> None:
    """Road r's end e lies on road r2 at a shallow angle (a lane opening or closing): r's half
    widths start at r2's edges there and widen to its own over TAPER metres, so that its edge
    does not jut out of r2's at once."""
    L = min(TAPER, 0.6 * r.length)
    if L < 5.0:
        return
    x, z, tx, tz = r.point(0.0 if e == 0 else r.length)
    qx, qz, ux, uz = r2.point(s2)
    o = (x - qx) * uz - (z - qz) * ux  # r's end off r2's centreline, + to r2's left (dz, -dx)
    c = tz * uz + tx * ux  # r's left normal along r2's
    if abs(c) < 0.5:
        return
    hl2 = float(np.interp(s2, r2.cum, r2.wl))
    hr2 = float(np.interp(s2, r2.cum, r2.wr))
    # How far r2's surface reaches beyond r's centreline, on r's left and right.
    if c > 0:
        allow = ((hl2 - o) / c, (hr2 + o) / c)
    else:
        allow = ((hr2 + o) / -c, (hl2 - o) / -c)
    f = np.clip((r.cum if e == 0 else r.length - r.cum) / L, 0.0, 1.0)
    f = f * f * (3.0 - 2.0 * f)
    # (A side may start a little inside the centreline, where the line starts beyond r2's edge.)
    end = 0 if e == 0 else -1
    lo = (min(1.0, r.wr[end] - 0.5), min(1.0, r.wl[end] - 0.5))
    for w, a, m in ((r.wl, allow[0], lo[0]), (r.wr, allow[1], lo[1])):
        a = max(-max(0.0, m), a)
        w[:] = np.where(w > a, a + (w - a) * f, w)
    r.caps[e] = True  # its end now lies within r2: a round one would bulge where a side is narrow


def _drawn_at(r: Road, s: float) -> bool:
    """Whether road r is drawn as a surface at arc length s (in a run, not on a deck)."""
    k = int(np.clip(np.searchsorted(r.cum, s) - 1, 0, len(r.xs) - 2))
    if not any(a <= k <= b for a, b in r.runs):
        return False
    return not any(a - 1 <= s <= b + 1 for a, b in getattr(r, "decks", []))


def _crossings(roads: list[Road], drawn: list[bool], name_of: list[str]) -> list[tuple]:
    """Where two drawn road lines cross away from their ends (a street running on through a
    junction): meeting points rounded in all four corners (no side mask: nx = nz = 0)."""
    cell = 50.0
    segs: dict[tuple[int, int], list[tuple[int, int]]] = {}
    for k, r in enumerate(roads):
        if not drawn[r.cls] or r.wl is None or not r.runs:
            continue
        for i in range(len(r.xs) - 1):
            x0, x1 = sorted((r.xs[i], r.xs[i + 1]))
            z0, z1 = sorted((r.zs[i], r.zs[i + 1]))
            for cx in range(int(x0 // cell), int(x1 // cell) + 1):
                for cz in range(int(z0 // cell), int(z1 // cell) + 1):
                    segs.setdefault((cx, cz), []).append((k, i))
    out, seen = [], set()
    for lst in segs.values():
        if len(lst) < 2:
            continue
        for u in range(len(lst)):
            ka, ia = lst[u]
            ra = roads[ka]
            ax, az = ra.xs[ia], ra.zs[ia]
            adx, adz = ra.xs[ia + 1] - ax, ra.zs[ia + 1] - az
            for v in range(u + 1, len(lst)):
                kb, ib = lst[v]
                if kb == ka:
                    continue
                rb = roads[kb]
                bx, bz = rb.xs[ib], rb.zs[ib]
                bdx, bdz = rb.xs[ib + 1] - bx, rb.zs[ib + 1] - bz
                den = adx * bdz - adz * bdx
                if abs(den) < 1e-9:
                    continue
                t = ((bx - ax) * bdz - (bz - az) * bdx) / den
                w = ((bx - ax) * adz - (bz - az) * adx) / den
                if not (0 <= t <= 1 and 0 <= w <= 1):
                    continue
                key = (min(ka, kb), max(ka, kb), round(ax + t * adx), round(az + t * adz))
                if key in seen:
                    continue
                seen.add(key)
                sa = ra.cum[ia] + t * (ra.cum[ia + 1] - ra.cum[ia])
                sb = rb.cum[ib] + w * (rb.cum[ib + 1] - rb.cum[ib])
                # Away from both lines' ends (ends are meeting points already).
                hwa = max(float(np.interp(sa, ra.cum, ra.wl)), float(np.interp(sa, ra.cum, ra.wr)))
                hwb = max(float(np.interp(sb, rb.cum, rb.wl)), float(np.interp(sb, rb.cum, rb.wr)))
                if min(sa, ra.length - sa) < hwb + 3 or min(sb, rb.length - sb) < hwa + 3:
                    continue
                if not (_drawn_at(ra, sa) and _drawn_at(rb, sb)):
                    continue
                la, lb = math.hypot(adx, adz), math.hypot(bdx, bdz)
                sin = abs(den) / (la * lb)
                ang = math.degrees(math.asin(min(1.0, sin)))
                if ang < 20:
                    continue  # merging lines, not a crossing
                rad = min(CORNER.get(name_of[ra.cls], 5), CORNER.get(name_of[rb.cls], 5))
                if ang < 40:
                    rad *= max(0.15, ang / 40)
                x, z = ax + t * adx, az + t * adz
                out.append((x, z, ka, kb, rad, x, z, 0.0, 0.0))
    return out


def _project(r: Road, x: float, z: float) -> float:
    return _distance(r, x, z)[1]


def _distance(r: Road, x: float, z: float) -> tuple[float, float]:
    """Distance from (x, z) to a road line, and the arc length of the nearest point."""
    ax, az = r.xs[:-1], r.zs[:-1]
    dx, dz = np.diff(r.xs), np.diff(r.zs)
    ll = np.maximum(dx * dx + dz * dz, 1e-12)
    t = np.clip(((x - ax) * dx + (z - az) * dz) / ll, 0, 1)
    qx, qz = ax + t * dx - x, az + t * dz - z
    d = qx * qx + qz * qz
    k = int(np.argmin(d))
    return math.sqrt(d[k]), float(r.cum[k] + t[k] * math.sqrt(ll[k]))


# ---------------------------------------------------------------------------------------------
# Terrain (level-0 tiles, as the game draws them) and road profiles


class Terrain:
    """Level-0 terrain tiles of the built region, decoded on demand."""

    def __init__(self, out_dir: Path, manifest: dict):
        self.dir = out_dir
        self.T = manifest["tiling"]["tileCells"]
        self.apron = manifest["tiling"]["apron"]
        self.res = manifest["grid"]["resolution"]
        self.path = manifest["tiling"]["path"]
        e = manifest["encoding"]
        self.scale, self.offset, self.nodata = e["scale"], e["offset"], e.get("noData", 65535)
        self.fallback = manifest.get("fallbackElevation", 0.0)
        self.tiles: dict = {}

    def tile(self, tx: int, tz: int):
        key = (tx, tz)
        if key not in self.tiles:
            f = self.dir / self.path.format(z=0, x=tx, y=tz)
            if f.exists():
                from demtiles.writer import decode_tile
                q, _, _ = decode_tile(f.read_bytes(), self.T + 1 + 2 * self.apron)
                h = q.astype(np.float64) * self.scale + self.offset
                h[q == self.nodata] = self.fallback
                self.tiles[key] = h
            else:
                self.tiles[key] = None
        return self.tiles[key]

    def at(self, x: np.ndarray, z: np.ndarray) -> np.ndarray:
        """Heights at grid points (metres; NaN where no tile)."""
        size = self.T * self.res
        out = np.full(len(x), np.nan)
        tx = np.floor(x / size).astype(np.int64)
        tz = np.floor(z / size).astype(np.int64)
        key = tx * 1_000_003 + tz
        for k in np.unique(key):
            sel = key == k
            a, b = int(tx[sel][0]), int(tz[sel][0])
            h = self.tile(a, b)
            if h is None:
                continue
            out[sel] = S.terrain_sample(h, self.apron, x[sel] / self.res - a * self.T, z[sel] / self.res - b * self.T)
        return out


def road_profiles(roads: list[Road], classes: list[dict], terrain: Terrain, bridges: list[dict]) -> None:
    """Each drawn road's height profile: the terrain along its line (whose corridor the terrain
    build flattened to the road's designed profile), every PSTEP metres, smoothed over the 10 m
    grid's facets; on its bridge decks, the deck's heights (not the ground under them). Where a
    road passes a deck's end (the deck's own road, the one going on from it, a line drawn on the
    same carriageway: within DECK_REACH of it, at about its height) the profile eases to the
    deck's height there over DECK_FADE metres, so the surface meets the deck."""
    drawn = [c["surface"] in ("paved", "gravel") for c in classes]
    for r in roads:
        r.ps = None
        if not drawn[r.cls] or r.wl is None:
            continue
        n = max(2, int(math.ceil(r.length / PSTEP)) + 1)
        ss = np.linspace(0.0, r.length, n)
        x = np.interp(ss, r.cum, r.xs)
        z = np.interp(ss, r.cum, r.zs)
        h = terrain.at(x, z)
        ok = np.isfinite(h)
        for s0, s1 in getattr(r, "decks", []):
            ok &= ~((ss > s0 - 1.0) & (ss < s1 + 1.0))
        if not ok.any():
            continue
        h = np.where(ok, h, 0.0)
        r.ps, r.ph, r.pok = ss, S.smooth_profile(h, ok, PSTEP, PSIGMA), ok.astype(np.float64)
    ends = [(b["pts"][k][0], b["pts"][k][1], b["h"][k], b["half"]) for b in bridges if len(b["pts"]) >= 2 for k in (0, -1)]
    if not ends:
        return
    E = np.array(ends)
    for r in roads:
        if getattr(r, "ps", None) is None:
            continue
        near = ((E[:, 0] > r.xs.min() - E[:, 3] - DECK_REACH) & (E[:, 0] < r.xs.max() + E[:, 3] + DECK_REACH)
                & (E[:, 1] > r.zs.min() - E[:, 3] - DECK_REACH) & (E[:, 1] < r.zs.max() + E[:, 3] + DECK_REACH))
        ok = r.pok > 0
        if not ok.any():
            continue
        base = r.ph.copy()
        for x, z, h_end, half in E[near]:
            d, s_end = _distance(r, x, z)
            if d > DECK_REACH:
                continue
            off = h_end - np.interp(s_end, r.ps[ok], base[ok])
            if abs(off) > DECK_DROP:
                continue  # passes under or over the deck
            f = np.clip(1.0 - np.abs(r.ps - s_end) / DECK_FADE, 0.0, 1.0)
            r.ph = r.ph + off * f * f * (3.0 - 2.0 * f)
    # On its own decks, the deck.
    byid = {r.id: r for r in roads if getattr(r, "ps", None) is not None}
    for b in bridges:
        r = byid.get(b["road"])
        if r is None or len(b["pts"]) < 2:
            continue
        ds = np.array([_project(r, x, z) for x, z in b["pts"]])
        o = np.argsort(ds)
        on = (r.ps > ds[o[0]] - 1.5) & (r.ps < ds[o[-1]] + 1.5)  # (with the margin left out above)
        r.ph = np.where(on, np.interp(r.ps, ds[o], b["h"][o]), r.ph)
        r.pok = np.where(on, 1.0, r.pok)


def tile_heights(tx: int, tz: int, size: float, x0: float, z0: float, drawn: np.ndarray, roads: list[Road], terrain: Terrain, sub: int):
    """The drawn surfaces' height lattice of one base tile (demtiles/surfaces.py, Heights) and the
    terrain samples to lower under them. `drawn`: the drawn surface's signed distance field (PX
    samples from x0, z0). Returns (lattice heights with H_MARGIN nodes beyond the tile, NaN
    where there is none; terrain ceilings per sample, two beyond the tile; terrain samples)."""
    n = int(round(size / HSTEP)) + 1 + 2 * H_MARGIN
    lx0, lz0 = tx * size - H_MARGIN * HSTEP, tz * size - H_MARGIN * HSTEP
    gx = lx0 + np.arange(n) * HSTEP
    gz = lz0 + np.arange(n) * HSTEP
    GX, GZ = np.meshgrid(gx, gz)
    g = S.bilinear(drawn, x0, z0, PX, GX.ravel(), GZ.ravel()).reshape(n, n)
    want = g <= H_REACH
    if not want.any():
        return None
    ids = np.full((n, n), -1, dtype=np.int64)
    rr, cc = np.nonzero(want)
    count = len(rr)
    ids[rr, cc] = np.arange(count)
    cand_node, cand_e, cand_h = [], [], []
    box = (lx0, lz0, lx0 + (n - 1) * HSTEP, lz0 + (n - 1) * HSTEP)
    for r in roads:
        if getattr(r, "ps", None) is None:
            continue
        reach = float(max(r.wl.max(), r.wr.max())) + H_EMAX
        b = r.box
        if b[2] < box[0] - reach or b[0] > box[2] + reach or b[3] < box[1] - reach or b[1] > box[3] + reach:
            continue
        e, sa = S.nearest_on_road(ids, lx0, lz0, HSTEP, r.xs, r.zs, r.wl, r.wr, r.cum, reach, count)
        k = np.nonzero(e < H_EMAX)[0]
        if not len(k):
            continue
        ok = np.interp(sa[k], r.ps, r.pok) > 0.99
        k = k[ok]
        cand_node.append(k)
        cand_e.append(e[k])
        cand_h.append(np.interp(sa[k], r.ps, r.ph))
    th = terrain.at(gx[cc], gz[rr])
    tok = np.isfinite(th)
    cand_node.append(np.nonzero(tok)[0])
    cand_e.append(np.full(int(tok.sum()), H_TERRAIN))
    cand_h.append(th[tok])
    hv = S.blend_heights(np.concatenate(cand_node), np.concatenate(cand_e), np.concatenate(cand_h), count, H_TAU)
    lat = np.full((n, n), np.nan)
    lat[rr, cc] = hv
    ceil = S.carve_ceilings(lat, g <= H_NEAR, sub, CARVE_EPS)
    m = ceil.shape[0]
    sx = (tx * size - (H_MARGIN // sub) * HSTEP * sub) + np.arange(m) * HSTEP * sub
    sz = (tz * size - (H_MARGIN // sub) * HSTEP * sub) + np.arange(m) * HSTEP * sub
    SX, SZ = np.meshgrid(sx, sz)
    ts = terrain.at(SX.ravel(), SZ.ravel()).reshape(m, m)
    return lat, ceil, ts


def encode_heights(lat: np.ndarray, ceil: np.ndarray, ts: np.ndarray, sub: int) -> list:
    """[step (cm), nodes per side, base (cm), runs, carve]. Runs: the lattice nodes of the tile
    proper (0..nodes-1 along each axis, x east, z south) in row order, [row, first column, count,
    residuals...]: each node's height (cm above base) minus its prediction from the nodes decoded
    before it (left + up - up-left where all three are there, else left, else up, else 0).
    Carve: the terrain samples to lower, [k, depth, ...]: k the sample's index in the tile's
    sample grid with its apron ((j + 1) * (tileCells + 3) + i + 1 for samples i, j = -1 ..
    tileCells + 1), delta coded, and how far it is lowered (cm)."""
    core = lat[H_MARGIN:-H_MARGIN, H_MARGIN:-H_MARGIN]
    cm = np.round(core * 100)
    fin = np.isfinite(cm)
    if not fin.any():
        return []
    base = int(np.nanmin(cm))
    v = np.where(fin, cm - base, 0).astype(np.int64)
    left = np.zeros_like(fin)
    left[:, 1:] = fin[:, :-1]
    up = np.zeros_like(fin)
    up[1:, :] = fin[:-1, :]
    ul = np.zeros_like(fin)
    ul[1:, 1:] = fin[:-1, :-1]
    vl = np.zeros_like(v)
    vl[:, 1:] = v[:, :-1]
    vu = np.zeros_like(v)
    vu[1:, :] = v[:-1, :]
    vul = np.zeros_like(v)
    vul[1:, 1:] = v[:-1, :-1]
    pred = np.where(left & up & ul, vl + vu - vul, np.where(left, vl, np.where(up, vu, 0)))
    res = v - pred
    runs: list[int] = []
    for row in range(cm.shape[0]):
        f = fin[row]
        if not f.any():
            continue
        d = np.diff(np.concatenate([[0], f.astype(np.int8), [0]]))
        for a, b in zip(np.nonzero(d == 1)[0], np.nonzero(d == -1)[0]):
            runs += [row, int(a), int(b - a)] + res[row, a:b].tolist()
    off = H_MARGIN // sub  # ceiling index of sample 0
    T = ceil.shape[0] - 1 - 2 * off
    c = ceil[off - 1 : off + T + 2, off - 1 : off + T + 2]
    t = ts[off - 1 : off + T + 2, off - 1 : off + T + 2]
    lower = np.isfinite(c) & np.isfinite(t) & (c < t - 0.005)
    ks = np.nonzero(lower.ravel())[0]
    depth = np.ceil((t.ravel()[ks] - c.ravel()[ks]) * 100).astype(np.int64)
    carve = np.empty(2 * len(ks), dtype=np.int64)
    carve[0::2] = np.diff(np.concatenate([[0], ks]))
    carve[1::2] = depth
    return [int(round(HSTEP * 100)), int(cm.shape[0]), base, runs, carve.tolist()]


# ---------------------------------------------------------------------------------------------
# Tiles


def stamp_road(field: S.Field, r: Road, reach: float, out=None, win=None) -> None:
    for a, b in r.runs:
        if b <= a:
            continue
        sl = slice(a, b + 1)
        S.stamp_ribbon(field, r.xs[sl], r.zs[sl], r.wl[sl], r.wr[sl], reach,
                       cap_start=(a == 0 and r.caps[0]) or a > 0, cap_end=(b == len(r.xs) - 1 and r.caps[1]) or b < len(r.xs) - 1,
                       out=out, win=win)


def deck_ends(bridges: list[dict]) -> list[tuple[np.ndarray, np.ndarray, float]]:
    """Per bridge end: a short stretch from the end into the deck (xs, zs) and its half width,
    within which no shoulder or sidewalk is drawn (the band would wrap round the end of the road's
    surface onto the deck)."""
    out = []
    for b in bridges:
        p = b["pts"]
        if len(p) < 2:
            continue
        for k, k1 in ((0, 1), (-1, -2)):
            t = p[k1] - p[k]
            l = float(np.hypot(*t))
            if l < 1e-6:
                continue
            q = p[k] + t / l * min(l, OUTER_BAND + 1.0)
            out.append((np.array([p[k][0], q[0]]), np.array([p[k][1], q[1]]), b["half"] + OUTER_BAND))
    return out


def build_tile(tx: int, tz: int, size: float, roads: list[Road], classes: list[dict], city: list[dict], corners: list[tuple], lines: list[dict], line_boxes: np.ndarray,
               terrain: Terrain | None = None, sub: int = 4, ends: list | None = None):
    x0, z0 = tx * size - MARGIN, tz * size - MARGIN
    span = size + 2 * MARGIN
    box = (x0, z0, x0 + span, z0 + span)
    reach = OUTER_BAND + 1.0
    fp = S.Field(x0, z0, span, PX)  # paved road lines
    fg = S.Field(x0, z0, span, PX)  # gravel road lines
    fc = S.Field(x0, z0, span, PX)  # city polygons
    surface = [c["surface"] for c in classes]
    any_road = False
    for r in roads:
        if r.wl is None or not r.runs:
            continue
        wmax = float(max(r.wl.max(), r.wr.max())) + reach
        b = r.box
        if b[2] < box[0] - wmax or b[0] > box[2] + wmax or b[3] < box[1] - wmax or b[1] > box[3] + wmax:
            continue
        stamp_road(fp if surface[r.cls] == "paved" else fg, r, reach)
        any_road = True
    here = [p["rings"] for p in city if not (p["box"][2] < box[0] or p["box"][0] > box[2] or p["box"][3] < box[1] or p["box"][1] > box[3])]
    if here:
        S.polygons_sdf(fc, here, 3.0, fc.f)
        any_road = True
    if not any_road:
        return None
    # Round corners where two roads meet.
    W = CORNER_WINDOW
    for (x, z, ka, kb, rad, px, pz, nx, nz) in corners:
        if x < box[0] - W or x > box[2] + W or z < box[1] - W or z > box[3] + W:
            continue
        win = fp.window(x - W, z - W, x + W, z + W)
        if win is None:
            continue
        sl, gx, gz = win
        da = np.full((gz.shape[0], gx.shape[1]), S.BIG, dtype=np.float32)
        db = da.copy()
        ra, rb = roads[ka], roads[kb]
        stamp_road(fp, ra, rad + 2, out=da, win=win)
        stamp_road(fp, rb, rad + 2, out=db, win=win)
        target = fg if "gravel" in (surface[ra.cls], surface[rb.cls]) else fp
        ru = S.round_union(da, db, rad)
        # Only on the side the ending road comes from (beyond the other road's centreline its end
        # cap would round into the far edge).
        if nx or nz:
            ru = np.where((gx - px) * nx + (gz - pz) * nz > 0, ru, S.BIG)
        t = np.clip((np.hypot(gx - x, gz - z) - CORNER_FADE) / (W - 1.0 - CORNER_FADE), 0.0, 1.0)
        plain = np.minimum(da, db)
        ru = np.where(ru < plain, plain - (plain - ru) * (1.0 - t * t * (3.0 - 2.0 * t)), ru)
        np.minimum(target.f[sl], ru, out=target.f[sl], casting="unsafe")
    _fill_holes(fp.f, np.minimum(fp.f, fc.f))
    fr = np.minimum(fp.f, fg.f)  # all road lines
    paved = np.minimum(fp.f, fc.f)
    gravel_shape = np.maximum(fg.f, -paved)
    outer_shape = np.maximum(fr, -fc.f)
    fd = None
    for xs, zs, half in ends or ():
        if xs.max() < box[0] - half or xs.min() > box[2] + half or zs.max() < box[1] - half or zs.min() > box[3] + half:
            continue
        if fd is None:
            fd = S.Field(x0, z0, span, PX)
        w = np.full(2, half)
        S.stamp_ribbon(fd, xs, zs, w, w, 1.0, cap_start=True, cap_end=True)
    if fd is not None:
        outer_shape = np.maximum(outer_shape, OUTER_BAND - fd.f)  # none at a deck's end
    rings_out: list[list[int]] = []
    polys_out: list[list[int]] = []
    for si, (shape, dfield, levels, core) in enumerate((
            (paved, paved, (-EDGE_BAND["paved"], 0.0), True),
            (gravel_shape, fg.f, (-EDGE_BAND["gravel"], 0.0), True),
            (outer_shape, fr, (-OUTER_UNDER, OUTER_BAND), False))):
        rings, polys = S.band_polygons(shape, levels, core)
        if not polys:
            continue
        index: dict[int, int] = {}
        for _, members in polys:
            for m in members:
                if m in index:
                    continue
                pts = (rings[m] + 0.5) * PX + np.array([x0, z0])
                pts = S.simplify_ring(pts, SIMPLIFY)
                if len(pts) < 3:
                    index[m] = -1
                    continue
                d = S.bilinear(dfield, x0, z0, PX, pts[:, 0], pts[:, 1])
                d = np.clip(np.round(d * 100), -30000, 30000).astype(np.int64)
                c = np.round(pts * 100).astype(np.int64)
                enc = np.empty((len(c), 3), dtype=np.int64)
                enc[0, :2] = c[0]
                enc[1:, :2] = np.diff(c, axis=0)
                enc[:, 2] = d
                index[m] = len(rings_out)
                rings_out.append(enc.ravel().tolist())
        for kind, members in polys:
            ids = [index[m] for m in members]
            if ids[0] < 0:
                continue
            polys_out.append([si] + [i for i in ids if i >= 0])
    if not polys_out:
        return None
    heights = []
    if terrain is not None:
        drawn_f = np.minimum(np.minimum(paved, fg.f), outer_shape - OUTER_BAND)
        th = tile_heights(tx, tz, size, x0, z0, drawn_f, roads, terrain, sub)
        if th is not None:
            heights = encode_heights(*th, sub)
    return [tx, tz, rings_out, polys_out, tile_lines(tx, tz, size, x0, z0, paved, roads, classes, lines, line_boxes), heights]


def _fill_holes(f: np.ndarray, paved: np.ndarray) -> None:
    """Paves over small holes in the paved surface (slivers between road lines), with the edge
    band around them: the field is set inside the surface there."""
    from scipy import ndimage
    band = paved > -EDGE_BAND["paved"]
    lab, n = ndimage.label(band)
    if n == 0:
        return
    sizes = np.bincount(lab.ravel(), minlength=n + 1)
    edge = np.unique(np.concatenate((lab[0], lab[-1], lab[:, 0], lab[:, -1])))
    small = sizes * PX * PX < MIN_HOLE
    small[0] = False
    small[edge] = False
    if small.any():
        f[small[lab]] = -EDGE_BAND["paved"] - 0.05


DUP_REACH = 0.2  # a painted line this close to a longer one, along it, is the same line (m)


def _duplicates(lines: list[dict], sampled: list) -> list[np.ndarray]:
    """Per sampled line, the samples lying on a longer line of the same kind, running along it
    (surveys overlap where one feature ends and the next begins, or hold a line twice)."""
    from scipy.spatial import cKDTree
    dup = [np.zeros(len(p), dtype=bool) for _, p, _ in sampled]
    if len(sampled) < 2:
        return dup
    fine, ids, dirs = [], [], []
    for n, (k, _, _) in enumerate(sampled):
        f, _ = _resample(lines[k]["pts"], 0.2)
        d = np.gradient(f, axis=0)
        d /= np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-9)[:, None]
        fine.append(f)
        dirs.append(d)
        ids.append(np.full(len(f), n))
    fine_a, ids_a, dirs_a = np.concatenate(fine), np.concatenate(ids), np.concatenate(dirs)
    tree = cKDTree(fine_a)
    length = np.array([float(np.hypot(*np.diff(lines[k]["pts"], axis=0).T).sum()) for k, _, _ in sampled])
    kind = np.array([lines[k]["kind"] for k, _, _ in sampled])
    for n, (k, pts, _) in enumerate(sampled):
        d = np.gradient(pts, axis=0)
        d /= np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-9)[:, None]
        for i, near in enumerate(tree.query_ball_point(pts, DUP_REACH)):
            for j in near:
                m = ids_a[j]
                if m == n or kind[m] != kind[n] or (length[m], m) < (length[n], n):
                    continue
                if abs(float(d[i] @ dirs_a[j])) > 0.95:
                    dup[n][i] = True
                    break
    return dup


def tile_lines(tx, tz, size, x0, z0, paved, roads, classes, lines, line_boxes) -> list[list[int]]:
    """Marking lines and kerbs on a tile: surveyed ones where they lie on the paved surface, and
    generated ones on paved roads with none surveyed (centre, edge and lane lines of the class's
    scheme, where they still lie along this road's own edge or middle)."""
    bx0, bz0, bx1, bz1 = tx * size - 2, tz * size - 2, (tx + 1) * size + 2, (tz + 1) * size + 2
    F = lambda pts: S.bilinear(paved, x0, z0, PX, pts[:, 0], pts[:, 1])
    inbox = lambda pts: (pts[:, 0] >= bx0) & (pts[:, 0] <= bx1) & (pts[:, 1] >= bz0) & (pts[:, 1] <= bz1)
    out = []
    hit = np.nonzero((line_boxes[:, 2] >= bx0) & (line_boxes[:, 0] <= bx1) & (line_boxes[:, 3] >= bz0) & (line_boxes[:, 1] <= bz1))[0] if len(lines) else []
    sampled = [(k, *_resample(lines[k]["pts"], 1.0)) for k in hit]
    dup = _duplicates(lines, sampled)
    for (k, pts, ss), d in zip(sampled, dup):
        ln = lines[k]
        ok = inbox(pts) & ~d
        if ln["kind"] == 0:
            ok &= F(pts) < 0.2
        out += line_records(pts, ss, ok, ln["kind"], ln["on"], ln["off"], ln["width"])
    names = [c["name"] for c in classes]
    for r in roads:
        scheme = SCHEME.get(names[r.cls])
        if not scheme or r.tracked or r.wl is None or not r.runs:
            continue
        b = r.box
        if b[2] < bx0 - 10 or b[0] > bx1 + 10 or b[3] < bz0 - 10 or b[1] > bz1 + 10:
            continue
        for a, e in r.runs:
            if e <= a:
                continue
            seg = slice(a, e + 1)
            base = np.stack([r.xs[seg], r.zs[seg]], axis=1)
            cum = r.cum[seg]
            pts, ss = _resample(base, 1.0)
            ss = ss + cum[0]
            wl = np.interp(ss, r.cum, r.wl)
            wr = np.interp(ss, r.cum, r.wr)
            ok0 = inbox(pts)
            if not ok0.any():
                continue
            hw = 0.5 * (wl + wr)
            specs = []  # (offsets left, on, off, kind: 0 centre, 1 edge, 2 lane)
            if scheme in ("full", "centre"):
                specs.append((np.zeros_like(ss), 3, 9, 0))
            if scheme == "wide":
                specs += [(np.full_like(ss, 0.18), 0, 0, 0), (np.full_like(ss, -0.18), 0, 0, 0),
                          (0.5 * wl, 3, 9, 2), (-0.5 * wr, 3, 9, 2)]
            if scheme in ("full", "wide", "solid", "lanes"):
                specs += [(wl - EDGE_INSET, 0, 0, 1), (-(wr - EDGE_INSET), 0, 0, 1)]
            if scheme in ("centre", "edges"):
                specs += [(wl - EDGE_INSET, 3, 3, 1), (-(wr - EDGE_INSET), 3, 3, 1)]
            if scheme == "lanes":
                hw_cls = classes[r.cls]["width"] / 2
                lanes = max(1, int(math.floor(0.5 * hw_cls + 0.5)))
                for q in range(1, lanes):
                    f = q / lanes
                    specs.append((-(wr - EDGE_INSET) + f * (wl + wr - 2 * EDGE_INSET), 3, 9, 2))
            for off_l, on, off, kind in specs:
                lp = offset_line(pts, off_l)
                fv = F(lp)
                ok = ok0 & (fv < -0.05)
                if kind == 1:
                    ok &= fv > -(EDGE_INSET + 0.2)  # still along the surface's edge
                else:
                    ok &= fv > -(np.maximum(wl, wr) + 0.6)  # not in a crossing's wider surface
                out += line_records(lp, ss - ss[0], ok, 0, on, off, LINE_WIDTH, phase0=float(ss[0]))
    return out


_STATE: dict = {}


def _init_worker(state: dict) -> None:
    _STATE.update(state)


def _work(t: tuple[int, int]):
    g = _STATE
    if "terrain" not in g:
        g["terrain"] = Terrain(g["out_dir"], g["manifest"])
    tr = g["terrain"]
    if len(tr.tiles) > 64:
        tr.tiles.clear()
    return t, build_tile(t[0], t[1], g["size"], g["roads"], g["classes"], g["city"], g["corners"], g["lines"], g["line_boxes"],
                         tr, int(round(g["manifest"]["grid"]["resolution"] / HSTEP)), g["ends"])


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("region", help="Region JSON file (already built)")
    ap.add_argument("--cache", default=str(ROOT / "data" / "cache"))
    ap.add_argument("--tiles", nargs=4, type=int, metavar=("TX0", "TZ0", "TX1", "TZ1"), help="Only these base tiles (inclusive)")
    ap.add_argument("--jobs", type=int, default=max(1, (os.cpu_count() or 2) - 2), help="Worker processes")
    args = ap.parse_args()
    region = json.loads(Path(args.region).read_text(encoding="utf-8"))
    out_dir = ROOT / region.get("output", f"public/terrain/{region['name']}")
    manifest_path = out_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    grid, tiling = manifest["grid"], manifest["tiling"]
    classes = manifest["roads"]["classes"]
    size = tiling["tileCells"] * grid["resolution"]
    t0 = time.time()
    roads, bridges = load_roads(out_dir, manifest["roots"])
    edges = SegHash(load_edge_lines(out_dir, manifest["roots"]))
    city = load_city_polygons(Path(args.cache), grid)
    if args.tiles:
        # Only what can reach the requested tiles.
        t = args.tiles
        area = (t[0] * size - 500, t[1] * size - 500, (t[2] + 1) * size + 500, (t[3] + 1) * size + 500)
        hit = lambda b: b[2] >= area[0] and b[0] <= area[2] and b[3] >= area[1] and b[1] <= area[3]
        roads = [r for r in roads if hit(r.box)]
        city = [c for c in city if hit(c["box"])]
    print(f"{len(roads)} roads, {len(bridges)} bridges, {len(edges.segs)} edge-line segments, {len(city)} city polygons ({time.time() - t0:.0f} s)")
    corners = prepare(roads, classes, edges, city, bridges)
    road_profiles(roads, classes, Terrain(out_dir, manifest), bridges)
    print(f"  road profiles ({time.time() - t0:.0f} s)")
    lines = load_marking_lines(out_dir, manifest["roots"]) + load_city_lines(Path(args.cache), grid)
    if args.tiles:
        lines = [ln for ln in lines if hit(ln["box"])]
    line_boxes = np.array([ln["box"] for ln in lines]) if lines else np.zeros((0, 4))
    paint = load_city_paint(Path(args.cache), grid)
    paint_boxes = np.array([p["box"] for p in paint]) if paint else np.zeros((0, 4))
    print(f"  {len(lines)} surveyed lines and kerbs")
    # Base tiles per root.
    levels = tiling["levels"]
    per_root = 2 ** (levels - 1)
    tiles = set()
    for r in roads:
        if r.wl is None or not r.runs:
            continue
        b = r.box
        for tx in range(int(b[0] // size), int(b[2] // size) + 1):
            for tz in range(int(b[1] // size), int(b[3] // size) + 1):
                tiles.add((tx, tz))
    for p in city:
        b = p["box"]
        for tx in range(int(b[0] // size), int(b[2] // size) + 1):
            for tz in range(int(b[1] // size), int(b[3] // size) + 1):
                tiles.add((tx, tz))
    if args.tiles:
        a = args.tiles
        tiles = {t for t in tiles if a[0] <= t[0] <= a[2] and a[1] <= t[1] <= a[3]}
    roots_with = {(r[0], r[1]) for r in manifest["roots"]}
    results: list = []
    empty: list = []
    todo = [t for t in sorted(tiles) if (t[0] // per_root, t[1] // per_root) in roots_with]
    state = dict(size=size, roads=roads, classes=classes, city=city, corners=corners, lines=lines, line_boxes=line_boxes, ends=deck_ends(bridges),
                 out_dir=out_dir, manifest=manifest)
    done = 0

    def collect(t, res):
        nonlocal done
        done += 1
        if res:
            results.append(res[:5] + [tile_paint(t[0], t[1], size, paint, paint_boxes)] + res[5:])
        else:
            empty.append(t)
        if done % 50 == 0:
            print(f"  {done}/{len(todo)} tiles ({time.time() - t0:.0f} s)")

    if args.jobs > 1 and len(todo) > 4:
        with Pool(args.jobs, initializer=_init_worker, initargs=(state,)) as pool:
            for t, res in pool.imap_unordered(_work, todo, chunksize=2):
                collect(t, res)
    else:
        _init_worker(state)
        for t in todo:
            collect(*_work(t))
    sdir = out_dir / "surfaces"
    sdir.mkdir(exist_ok=True)
    if not args.tiles:
        for path in sdir.glob("*.bin"):
            path.unlink()
    total = 0
    for t in results:
        path = sdir / f"{t[0]}_{t[1]}.bin"
        path.write_bytes(gzip.compress(json.dumps(t[2:], separators=(",", ":")).encode("utf-8"), 9, mtime=0))
        total += path.stat().st_size
    for t in empty:
        (sdir / f"{t[0]}_{t[1]}.bin").unlink(missing_ok=True)
    tiles_out = sorted([int(v) for v in path.stem.split("_")] for path in sdir.glob("*.bin"))
    print(f"  {len(results)} tiles written, {total // 1024} KiB; {len(tiles_out)} in all")
    manifest["surfaces"] = {
        "path": "surfaces/{x}_{y}.bin",
        "baseSize": size,
        "tiles": tiles_out,
        "surfaces": SURFACES,
        "sources": [{
            "dataset": "Reykjavíkurborg: Samgönguflákar (surveyed road surfaces, LUKR)",
            "attribution": "Road surfaces © Reykjavíkurborg, Landupplýsingar LUKR",
            "license": "Used with permission",
            "url": "https://reykjavik.is/upplysingar-um-gagnauttekt-lukr",
        }],
        "built": datetime.date.today().isoformat(),
    }
    manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"done ({time.time() - t0:.0f} s)")


if __name__ == "__main__":
    main()
