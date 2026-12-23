"""Roads: vector road centrelines → flattened corridors in the base grid + per-root-tile road files.

Road lines come from WFS services (Vegagerðin's road network and register of roads in nature),
are classified by attribute rules (pipeline/roads/*.json), reprojected to the target CRS, joined
where consecutive sections of one class meet end to end, and simplified.

Corridor flattening: the DEM already contains the roads, but at 10 m spacing their surface is
noisy across and along the road (embankments, ditches and cuttings are blurred into it). For
classes with `flatten`, classes are processed in order (major roads first):

1. A vertical profile is sampled along the centreline from the current grid (which already
   holds the corridors of more major roads, so minor roads meet them at junctions) and fitted
   with a robust Whittaker smoother: least squares with a penalty on the second difference,
   whose strength is set by the class's `wavelength` (bumps shorter than that are removed, like
   a road's vertical curves). The fit is iteratively reweighted, more strongly for DEM points
   below the profile (ditches, gullies) than above it. Line ends are pinned to the grid.
2. Every sample within half the width + `shoulder` + `cover` × sample spacing takes the profile
   height, so every triangle the car can touch on the road is level across and smooth along it.
   Beyond, the corridor blends back into the DEM over `blend` metres, widened to `slope` × the
   height change for deep cuts and high fills (natural embankment slopes).
3. Where the profile is more than `max_change` from the DEM at the centreline (bridges, gorges)
   the correction fades out, so the terrain never moves far from the official surface.
4. Samples in the flat zone of a more major road keep that road's surface.

The function also returns a "roadside" field (≤ 0 within each class's `roadside` verge width
beyond the road edge, and on cut and fill slopes), used to give road verges a gravel material.

Road files (format: gzip of compact JSON, `roads/{x}_{y}.bin`, one per root tile that has roads):

    {"names": [...], "roads": [{"id": 3, "c": class, "n": name index or -1,
                                "p": [x0, z0, dx1, dz1, ...]}]}

Coordinates are integer decimetres relative to the grid origin (x east, z south), delta coded.
A road appears in every root tile its bounding box overlaps (whole polyline; the game clips it).
"""

from __future__ import annotations

import gzip
import hashlib
import json
import math
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from pyproj import CRS, Transformer
from scipy.linalg import solveh_banded

from .grid import RegionGrid

ROADS_PATH = "roads/{x}_{y}.bin"


@dataclass
class RoadClass:
    name: str
    surface: str
    """paved | gravel | track"""
    width: float
    """Driven surface width in metres (ribbon width)."""
    flatten: bool = True
    shoulder: float = 1.0
    """Extra flat margin beyond each edge (metres)."""
    cover: float = 1.0
    """Further flat margin in units of the sample spacing, so grid triangles under the road are level."""
    blend: float = 12.0
    """Minimum distance over which the corridor blends back into the DEM (metres)."""
    slope: float = 2.0
    """Blend width per metre of height change (cut and fill slopes, run/rise)."""
    wavelength: float = 200.0
    """Profile smoothing: bumps shorter than about this (metres) are removed."""
    max_change: float = 8.0
    """Where the profile is further than this from the DEM (metres), it is not applied."""
    roadside: float = 0.0
    """Width (metres) of the gravel verge beyond the driven edge in the land cover (0 = none)."""


@dataclass
class RoadLayer:
    type_name: str
    rules: list[dict]
    """Ordered rules: {"match": {FIELD: [values...]}, "class": name or null}. First match wins."""
    name_field: str | None = None


@dataclass
class RoadsConfig:
    dataset: str
    attribution: str
    license: str
    license_url: str
    url: str
    wfs_url: str
    crs: str
    page_size: int
    layers: list[RoadLayer]
    classes: list[RoadClass]
    simplify_m: float = 0.3
    join_tolerance_m: float = 0.5
    roadside_material: str | None = None
    """Land-cover material for road verges and cut/fill slopes (None = leave the land cover)."""
    roadside_keep: tuple[str, ...] = ("none", "water", "urban")
    """Materials never replaced by the verge material."""
    roadside_cut_fill_m: float = 1.5
    """Samples whose height changed by more than this count as cut or fill slope (verge)."""


@dataclass
class Road:
    cls: int
    name: str
    xy: np.ndarray
    """(n, 2) float64 in the target CRS."""
    ids: list[str] = field(default_factory=list)


def load_roads(path: str | Path) -> RoadsConfig:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    classes = [RoadClass(**c) for c in raw["classes"]]
    names = [c.name for c in classes]
    layers = []
    for layer in raw["layers"]:
        for rule in layer["rules"]:
            if rule["class"] is not None and rule["class"] not in names:
                raise ValueError(f"Unknown road class {rule['class']!r} in {path}")
        layers.append(RoadLayer(type_name=layer["typeName"], rules=layer["rules"], name_field=layer.get("nameField")))
    w = raw["wfs"]
    return RoadsConfig(
        dataset=raw["dataset"],
        attribution=raw["attribution"],
        license=raw["license"],
        license_url=raw["license_url"],
        url=raw["url"],
        wfs_url=w["url"],
        crs=w["crs"],
        page_size=int(w.get("page_size", 5000)),
        layers=layers,
        classes=classes,
        simplify_m=float(raw.get("simplify_m", 0.3)),
        join_tolerance_m=float(raw.get("join_tolerance_m", 0.5)),
        roadside_material=raw.get("roadside", {}).get("material"),
        roadside_keep=tuple(raw.get("roadside", {}).get("keep", ("none", "water", "urban"))),
        roadside_cut_fill_m=float(raw.get("roadside", {}).get("cut_fill_m", 1.5)),
    )


# --- Fetching ------------------------------------------------------------------------------------


def _fetch_layer(cfg: RoadsConfig, type_name: str, bbox: tuple[float, float, float, float], cache_dir: Path) -> list[dict]:
    """All features of a layer intersecting `bbox` (in the service CRS), paged and cached."""
    key = hashlib.sha1(repr((cfg.wfs_url, type_name, cfg.crs, [round(b) for b in bbox])).encode()).hexdigest()[:12]
    path = cache_dir / f"roads-{type_name.replace(':', '_')}-{key}.json"
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    features: list[dict] = []
    start = 0
    while True:
        query = urllib.parse.urlencode(
            {
                "service": "WFS",
                "version": "2.0.0",
                "request": "GetFeature",
                "typeNames": type_name,
                "outputFormat": "application/json",
                "srsName": cfg.crs,
                "bbox": f"{bbox[0]:.0f},{bbox[1]:.0f},{bbox[2]:.0f},{bbox[3]:.0f},{cfg.crs}",
                "count": cfg.page_size,
                "startIndex": start,
            }
        )
        print(f"  fetching {type_name} features from {start}")
        req = urllib.request.Request(f"{cfg.wfs_url}?{query}", headers={"User-Agent": "hringurinn-terrain-pipeline"})
        with urllib.request.urlopen(req, timeout=300) as res:
            data = res.read()
        try:
            page = json.loads(data)
        except json.JSONDecodeError as e:
            raise RuntimeError(f"WFS did not return JSON: {data[:300]!r}") from e
        batch = page.get("features", [])
        features.extend(batch)
        if len(batch) < cfg.page_size:
            break
        start += len(batch)
    cache_dir.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".part")
    tmp.write_text(json.dumps(features), encoding="utf-8")
    tmp.replace(path)
    return features


def _classify(rules: list[dict], props: dict) -> str | None:
    for rule in rules:
        if all(str(props.get(k)) in [str(v) for v in vals] for k, vals in rule.get("match", {}).items()):
            return rule["class"]
    return None


def _lines(geom: dict | None) -> list[list]:
    if not geom:
        return []
    if geom["type"] == "LineString":
        return [geom["coordinates"]]
    if geom["type"] == "MultiLineString":
        return geom["coordinates"]
    return []


# --- Geometry helpers ----------------------------------------------------------------------------


def _simplify(xy: np.ndarray, tol: float) -> np.ndarray:
    """Douglas–Peucker (iterative)."""
    n = len(xy)
    if n < 3 or tol <= 0:
        return xy
    keep = np.zeros(n, dtype=bool)
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        p, q = xy[a], xy[b]
        d = q - p
        seg = xy[a + 1 : b] - p
        length = math.hypot(*d)
        if length < 1e-9:
            dist = np.hypot(seg[:, 0], seg[:, 1])
        else:
            dist = np.abs(seg[:, 0] * d[1] - seg[:, 1] * d[0]) / length
        k = int(np.argmax(dist))
        if dist[k] > tol:
            m = a + 1 + k
            keep[m] = True
            stack.append((a, m))
            stack.append((m, b))
    return xy[keep]


def _join(roads: list[Road], tol: float) -> list[Road]:
    """Join roads of the same class and name whose ends meet where exactly two ends meet."""

    def key(p: np.ndarray) -> tuple[int, int]:
        return (int(round(p[0] / tol)), int(round(p[1] / tol)))

    alive = list(roads)
    changed = True
    while changed:
        changed = False
        ends: dict[tuple[int, int], list[tuple[int, int]]] = {}
        for i, r in enumerate(alive):
            if r is None:
                continue
            ends.setdefault(key(r.xy[0]), []).append((i, 0))
            ends.setdefault(key(r.xy[-1]), []).append((i, 1))
        for node in ends.values():
            if len(node) != 2:
                continue
            (i, ei), (j, ej) = node
            if i == j or alive[i] is None or alive[j] is None:
                continue
            a, b = alive[i], alive[j]
            if a.cls != b.cls or a.name != b.name:
                continue
            # Orient so that a ends where b starts.
            ax = a.xy if ei == 1 else a.xy[::-1]
            bx = b.xy if ej == 0 else b.xy[::-1]
            alive[i] = Road(a.cls, a.name, np.vstack([ax, bx[1:]]), a.ids + b.ids)
            alive[j] = None
            changed = True
            break  # endpoint table is stale; rebuild
    return [r for r in alive if r is not None]


def _densify(xy: np.ndarray, step: float) -> tuple[np.ndarray, np.ndarray]:
    """Points every <= `step` metres along the polyline, and their arc length."""
    seg = np.diff(xy, axis=0)
    seg_len = np.hypot(seg[:, 0], seg[:, 1])
    s = np.concatenate([[0.0], np.cumsum(seg_len)])
    n = max(2, int(math.ceil(s[-1] / step)) + 1)
    t = np.linspace(0.0, s[-1], n)
    x = np.interp(t, s, xy[:, 0])
    y = np.interp(t, s, xy[:, 1])
    return np.stack([x, y], axis=1), t


def _whittaker(d: np.ndarray, lam: float, w0: np.ndarray, below: float, above: float, iters: int = 5) -> np.ndarray:
    """Robust Whittaker smoother: minimises sum w (p - d)^2 + lam sum (second difference of p)^2,
    reweighting residuals (Cauchy weights, scale `below` for d < p and `above` for d > p)."""
    n = len(d)
    if n < 5 or lam <= 0:
        return d.copy()
    main = np.full(n, 6.0)
    main[[0, -1]] = 1.0
    main[[1, -2]] = 5.0
    off1 = np.full(n - 1, -4.0)
    off1[[0, -1]] = -2.0
    ab = np.zeros((3, n))
    ab[1, 1:] = lam * off1
    ab[0, 2:] = lam
    w = w0.copy()
    p = d
    for _ in range(iters):
        ab[2] = w + lam * main
        p = solveh_banded(ab, w * d)
        r = d - p
        w = w0 / (1.0 + (r / np.where(r < 0, below, above)) ** 2)
    return p


# --- Region roads --------------------------------------------------------------------------------


def fetched_on(cfg: RoadsConfig, cache_dir: Path) -> str:
    """Date (YYYY-MM-DD) of the oldest cached road download, for the attribution."""
    import datetime

    times = [p.stat().st_mtime for p in cache_dir.glob("roads-*.json")]
    return datetime.date.fromtimestamp(min(times)).isoformat() if times else datetime.date.today().isoformat()


def _clip(xy: np.ndarray, rect: tuple[float, float, float, float]) -> list[np.ndarray]:
    """Parts of a polyline inside `rect` (min_x, min_y, max_x, max_y), Liang–Barsky per segment."""
    x0, y0, x1, y1 = rect
    inside = (xy[:, 0] >= x0) & (xy[:, 0] <= x1) & (xy[:, 1] >= y0) & (xy[:, 1] <= y1)
    if inside.all():
        return [xy]
    parts: list[np.ndarray] = []
    cur: list[np.ndarray] = []
    for k in range(len(xy) - 1):
        p, q = xy[k], xy[k + 1]
        d = q - p
        t0, t1 = 0.0, 1.0
        ok = True
        for dp, lo, hi, pp in ((d[0], x0, x1, p[0]), (d[1], y0, y1, p[1])):
            if abs(dp) < 1e-12:
                if pp < lo or pp > hi:
                    ok = False
                    break
                continue
            ta, tb = (lo - pp) / dp, (hi - pp) / dp
            if ta > tb:
                ta, tb = tb, ta
            t0, t1 = max(t0, ta), min(t1, tb)
            if t0 > t1:
                ok = False
                break
        if not ok:
            if len(cur) >= 2:
                parts.append(np.array(cur))
            cur = []
            continue
        a, b = p + t0 * d, p + t1 * d
        if not cur:
            cur = [a]
        elif t0 > 0:  # re-entered: start a new part
            if len(cur) >= 2:
                parts.append(np.array(cur))
            cur = [a]
        cur.append(b)
        if t1 < 1:
            if len(cur) >= 2:
                parts.append(np.array(cur))
            cur = []
    if len(cur) >= 2:
        parts.append(np.array(cur))
    return [q for q in parts if np.hypot(*(q[-1] - q[0])) > 1e-6 or len(q) > 2]


def world_roads(cfg: RoadsConfig, crs, rect: tuple[float, float, float, float], cache_dir: Path) -> list[Road]:
    """Fetch, classify, reproject, join, clip to `rect` (projected min_x, min_y, max_x, max_y) and
    simplify the roads of the whole world. The result is the same for every root tile, so road
    profiles (fitted along whole lines) and road ids agree across root tiles."""
    src_crs = CRS.from_user_input(cfg.crs)
    to_src = Transformer.from_crs(crs, src_crs, always_xy=True)
    to_dst = Transformer.from_crs(src_crs, crs, always_xy=True)
    min_x, min_y, max_x, max_y = rect
    edge = np.linspace(0, 1, 17)
    xs = np.concatenate([min_x + edge * (max_x - min_x), np.full(17, max_x), max_x - edge * (max_x - min_x), np.full(17, min_x)])
    ys = np.concatenate([np.full(17, min_y), min_y + edge * (max_y - min_y), np.full(17, max_y), max_y - edge * (max_y - min_y)])
    sx, sy = to_src.transform(xs, ys)
    bbox = (min(sx) - 1000, min(sy) - 1000, max(sx) + 1000, max(sy) + 1000)

    class_index = {c.name: i for i, c in enumerate(cfg.classes)}
    roads: list[Road] = []
    for layer in cfg.layers:
        feats = _fetch_layer(cfg, layer.type_name, bbox, cache_dir)
        kept = 0
        for f in feats:
            props = f.get("properties") or {}
            cls = _classify(layer.rules, props)
            if cls is None:
                continue
            name = str(props.get(layer.name_field) or "") if layer.name_field else ""
            for line in _lines(f.get("geometry")):
                c = np.asarray(line, dtype=np.float64)
                if len(c) < 2:
                    continue
                x, y = to_dst.transform(c[:, 0], c[:, 1])
                xy = np.stack([x, y], axis=1)
                # Drop repeated points.
                d = np.hypot(*np.diff(xy, axis=0).T)
                xy = xy[np.concatenate([[True], d > 1e-3])]
                if len(xy) >= 2:
                    roads.append(Road(class_index[cls], name, xy, [str(f.get("id", ""))]))
                    kept += 1
        print(f"  {layer.type_name}: {len(feats)} features, {kept} lines kept")

    roads = _join(roads, cfg.join_tolerance_m)
    out = []
    for r in roads:
        for part in _clip(r.xy, rect):
            xy = _simplify(part, cfg.simplify_m)
            if len(xy) >= 2:
                out.append(Road(r.cls, r.name, xy, r.ids))
    return out


# --- Corridor rebuild ----------------------------------------------------------------------------
#
# The rebuild is split so that it can run on one root tile at a time and still give identical
# results where root tiles overlap:
# - `road_profile` fits a road's whole vertical profile once (world level), sampling the surface
#   through a callback;
# - `apply_class` applies all profiles of one class to one window. Every sample's new value depends
#   only on its own position and height and on the (shared) profiles, processed in a fixed order,
#   so a sample gets the same value in every window that contains it.

CHUNK = 64  # densified segments per distance computation


@dataclass
class Profile:
    pts: np.ndarray
    """(n, 2) points every res/4 along the road (projected)."""
    h: np.ndarray
    """Profile height at each point."""
    keep: np.ndarray
    """0..1: how much of the profile is applied (fades out where it leaves the DEM)."""
    reach: float
    """Furthest distance from the centreline that the corridor can change (metres)."""
    boxes: np.ndarray
    """(chunks, 4) bounding box (min_x, min_y, max_x, max_y) of each chunk, grown by `reach`."""


def road_profile(rc: RoadClass, road: Road, res: float, sample) -> Profile:
    """Profile of one road: `sample(pts)` returns the current surface height at (n, 2) points."""
    hw = rc.width / 2
    inner = hw + rc.shoulder + rc.cover * res
    step = res / 4
    pts, _ = _densify(road.xy, step)
    if rc.flatten:
        dem = sample(pts)
        w0 = np.ones(len(pts))
        w0[:3] = w0[-3:] = 50.0  # pin the ends (junctions) to the current surface
        lam = (rc.wavelength / (2 * math.pi * step)) ** 4
        prof = _whittaker(dem, lam, w0, below=1.0, above=2.5)
        keep = np.clip(1.0 - (np.abs(prof - dem) - rc.max_change) / 2.0, 0.0, 1.0)
        reach = inner + rc.blend + rc.slope * rc.max_change
    else:
        prof = np.zeros(len(pts))
        keep = np.zeros(len(pts))
        reach = hw + rc.roadside
    if rc.roadside > 0:
        reach = max(reach, hw + rc.roadside)
    boxes = []
    for s0 in range(0, len(pts) - 1, CHUNK):
        p = pts[s0 : s0 + CHUNK + 1]
        boxes.append((p[:, 0].min() - reach, p[:, 1].min() - reach, p[:, 0].max() + reach, p[:, 1].max() + reach))
    return Profile(pts, prof, keep, reach, np.array(boxes).reshape(-1, 4))


def class_touches(profiles: list[Profile], bounds: tuple[float, float, float, float]) -> bool:
    x0, y0, x1, y1 = bounds
    for pr in profiles:
        b = pr.boxes
        if np.any((b[:, 2] >= x0) & (b[:, 0] <= x1) & (b[:, 3] >= y0) & (b[:, 1] <= y1)):
            return True
    return False


def apply_class(cur: np.ndarray, locked: np.ndarray, roadside: np.ndarray, grid: RegionGrid, pad: int, rc: RoadClass, profiles: list[Profile]) -> None:
    """Apply the corridors of one class to a window (arrays updated in place; see module doc).

    Window element [b, a] lies at X = origin_x + (a - pad) * res, Y = origin_y - (b - pad) * res.
    """
    res = grid.resolution
    rows, cols = cur.shape
    hw = rc.width / 2
    inner = hw + rc.shoulder + rc.cover * res
    wx0, wy1 = grid.origin_x - pad * res, grid.origin_y + pad * res
    wx1, wy0 = wx0 + (cols - 1) * res, wy1 - (rows - 1) * res
    acc_p = acc_w = max_w = None
    for pr in profiles:
        b = pr.boxes
        hits = np.nonzero((b[:, 2] >= wx0) & (b[:, 0] <= wx1) & (b[:, 3] >= wy0) & (b[:, 1] <= wy1))[0]
        for ck in hits:
            s0 = int(ck) * CHUNK
            p = pr.pts[s0 : s0 + CHUNK + 1]
            h = pr.h[s0 : s0 + CHUNK + 1]
            kp = pr.keep[s0 : s0 + CHUNK + 1]
            a, bb = p[:-1], p[1:]
            reach = pr.reach
            i0 = max(0, int(math.floor((p[:, 0].min() - reach - grid.origin_x) / res)) + pad)
            i1 = min(cols - 1, int(math.ceil((p[:, 0].max() + reach - grid.origin_x) / res)) + pad)
            j0 = max(0, int(math.floor((grid.origin_y - p[:, 1].max() - reach) / res)) + pad)
            j1 = min(rows - 1, int(math.ceil((grid.origin_y - p[:, 1].min() + reach) / res)) + pad)
            if i1 < i0 or j1 < j0:
                continue
            ii, jj = np.meshgrid(np.arange(i0, i1 + 1), np.arange(j0, j1 + 1))
            ii, jj = ii.ravel(), jj.ravel()
            sx = grid.origin_x + (ii - pad) * res
            sy = grid.origin_y - (jj - pad) * res
            ab = bb - a
            ab2 = np.maximum((ab**2).sum(axis=1), 1e-12)
            t = ((sx[:, None] - a[None, :, 0]) * ab[None, :, 0] + (sy[:, None] - a[None, :, 1]) * ab[None, :, 1]) / ab2[None, :]
            t = np.clip(t, 0.0, 1.0)
            dx = sx[:, None] - (a[None, :, 0] + t * ab[None, :, 0])
            dy = sy[:, None] - (a[None, :, 1] + t * ab[None, :, 1])
            d2 = dx * dx + dy * dy
            k = np.argmin(d2, axis=1)
            idx = np.arange(len(sx))
            dist = np.sqrt(d2[idx, k])
            tk = t[idx, k]
            if rc.roadside > 0:
                np.minimum.at(roadside, (jj, ii), (dist - hw - rc.roadside).astype(roadside.dtype))
            if not rc.flatten:
                continue
            ph = h[k] * (1 - tk) + h[k + 1] * tk
            kk = kp[k] * (1 - tk) + kp[k + 1] * tk
            dev = np.abs(ph - cur[jj, ii])
            blend = np.minimum(np.maximum(rc.blend, rc.slope * dev), rc.blend + rc.slope * rc.max_change)
            x = np.clip((inner + blend - dist) / blend, 0.0, 1.0)
            w = x * x * (3 - 2 * x) * kk
            sel = w > 0
            if not sel.any():
                continue
            if acc_p is None:
                acc_p, acc_w, max_w = np.zeros(cur.shape), np.zeros(cur.shape), np.zeros(cur.shape)
            rr, cc, ws, ps = jj[sel], ii[sel], w[sel], ph[sel]
            # Where corridors of this class overlap (switchbacks, junctions, parallel
            # carriageways) the nearest road dominates: a few metres decide.
            wk = ws * np.exp(-dist[sel] / 2.0)
            np.add.at(acc_p, (rr, cc), wk * ps)
            np.add.at(acc_w, (rr, cc), wk)
            np.maximum.at(max_w, (rr, cc), ws)
    if acc_p is None:
        return
    m = acc_w > 0
    eff = max_w[m] * (1.0 - locked[m])  # more major roads keep their surface
    cur[m] += eff * (acc_p[m] / acc_w[m] - cur[m])
    # Only a road's flat zone (and just beyond) is protected from later classes; on its embankment
    # slopes a crossing minor road's own surface wins.
    np.maximum(locked, np.clip((max_w - 0.85) / 0.15, 0.0, 1.0).astype(locked.dtype), out=locked)


def finish_roadside(cur: np.ndarray, base: np.ndarray, roadside: np.ndarray, cut_fill_m: float) -> None:
    """Cut and fill slopes (height changed by more than `cut_fill_m`) count as verge."""
    roadside[np.abs(cur - base) > cut_fill_m] = -1.0


def bilinear(a: np.ndarray, grid: RegionGrid, pad: int, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Bilinear sample of a window array (see apply_class) at projected points."""
    rows, cols = a.shape
    res = grid.resolution
    fi = np.clip((x - grid.origin_x) / res + pad, 0, cols - 1.001)
    fj = np.clip((grid.origin_y - y) / res + pad, 0, rows - 1.001)
    i, j = fi.astype(int), fj.astype(int)
    u, v = fi - i, fj - j
    return a[j, i] * (1 - u) * (1 - v) + a[j, i + 1] * u * (1 - v) + a[j + 1, i] * (1 - u) * v + a[j + 1, i + 1] * u * v


def apply_roadside(fine: np.ndarray, roadside: np.ndarray, material: int, keep: list[int]) -> int:
    """Set `material` on the fine material lattice (half the base spacing, see landcover.py) where
    the linearly upsampled roadside field is <= 0, except on `keep` materials. Returns the count."""
    up = np.empty(fine.shape, dtype=np.float32)
    up[::2, ::2] = roadside
    up[1::2, ::2] = 0.5 * (roadside[:-1] + roadside[1:])
    up[:, 1::2] = 0.5 * (up[:, :-2:2] + up[:, 2::2])
    mask = (up <= 0) & ~np.isin(fine, keep)
    fine[mask] = material
    return int(mask.sum())


def write_root_roads(roads: list[Road], frame: RegionGrid, rx: int, ry: int, out_dir: Path, margin_m: float = 50.0) -> int:
    """Write the road file of root tile (rx, ry): every road whose bounding box overlaps the root
    tile grown by `margin_m` (whole lines; the game clips them per tile). Coordinates are relative
    to the frame origin. Returns the file size in bytes (0 = no roads, no file)."""
    size = frame.root_cells * frame.resolution
    x0 = frame.origin_x + rx * size - margin_m
    x1 = x0 + size + 2 * margin_m
    y1 = frame.origin_y - ry * size + margin_m
    y0 = y1 - size - 2 * margin_m
    names: list[str] = []
    name_index: dict[str, int] = {}
    items = []
    for idx, r in enumerate(roads):
        if r.xy[:, 0].max() < x0 or r.xy[:, 0].min() > x1 or r.xy[:, 1].max() < y0 or r.xy[:, 1].min() > y1:
            continue
        q = np.rint(np.stack([(r.xy[:, 0] - frame.origin_x) * 10, (frame.origin_y - r.xy[:, 1]) * 10], axis=1)).astype(np.int64)
        keep = np.concatenate([[True], np.any(np.diff(q, axis=0) != 0, axis=1)])
        q = q[keep]
        if len(q) < 2:
            continue
        d = np.vstack([q[:1], np.diff(q, axis=0)])
        n = -1
        if r.name:
            if r.name not in name_index:
                name_index[r.name] = len(names)
                names.append(r.name)
            n = name_index[r.name]
        items.append({"id": idx, "c": r.cls, "n": n, "p": d.ravel().tolist()})
    if not items:
        return 0
    data = gzip.compress(json.dumps({"names": names, "roads": items}, separators=(",", ":"), ensure_ascii=False).encode(), 9, mtime=0)
    path = out_dir / ROADS_PATH.format(x=rx, y=ry)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data)


def roads_manifest(cfg: RoadsConfig, downloaded: str) -> dict:
    """The manifest's `roads` block (which root tiles have a road file is in the root list)."""
    return {
        "dataset": cfg.dataset,
        "attribution": cfg.attribution,
        "license": cfg.license,
        "licenseUrl": cfg.license_url,
        "url": cfg.url,
        "downloaded": downloaded,
        "path": ROADS_PATH,
        "units": "decimetres from the grid origin, x east, z south, delta coded",
        "classes": [{"name": c.name, "surface": c.surface, "width": c.width} for c in cfg.classes],
    }
