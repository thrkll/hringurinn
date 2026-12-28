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
   below the profile (ditches, gullies) than above it, or the other way round for town streets
   (`fit_below`, `fit_above`: roofs and trees). It is solved under the class's `max_grade`. Line
   ends are pinned to the grid.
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
Optional "walls" (retaining walls, wall_lines): {"r": road id, "k": +1 cut / -1 fill, "p": [face
x, z (dm), top (cm), cap far edge x, z (dm), ...]}, delta coded.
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
    fit_below: float = 1.0
    fit_above: float = 2.5
    """Robust fit: residual scales (metres) for surface samples below and above the profile.
    The smaller one is discounted more: ditches (below) on open roads, roofs and trees (above)
    in towns."""
    max_grade: float = 0.0
    """Design limit on the profile's grade (rise per metre; 0 = none). The fit is solved under it,
    so a step or ramp in the surface model becomes a ramp no steeper than the class allows."""
    roadside: float = 0.0
    """Width (metres) of the gravel verge beyond the driven edge in the land cover (0 = none)."""
    wall_height: float = 0.0
    """Retaining walls (0 = none): where the ground beyond the flat zone (wall_probes) lies more than
    this (metres) above or below the road, that side of the corridor ends in a one-cell step instead
    of a cut or fill slope, and a wall is drawn there (set_walls, wall_lines; where they may stand:
    RoadsConfig.walls_urban_only)."""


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
    walls_urban_only: bool = True
    """Retaining walls only in built-up areas: within walls_building_m of a building footprint
    (the bare-ground footprints; without them, no walls). Rural cuttings stay slopes."""
    walls_building_m: float = 60.0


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
        walls_urban_only=bool(raw.get("walls", {}).get("urban_only", True)),
        walls_building_m=float(raw.get("walls", {}).get("building_m", 60.0)),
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


# A line turning by more than about 135 degrees within REVERSAL_LEG_M metres turns back on itself:
# no road does (a hairpin bends over tens of metres), so such a join is two roads, not one.
REVERSAL_LEG_M = 5.0
REVERSAL_COS = 0.7


def _leaving(r: Road, e: int, leg: float = REVERSAL_LEG_M) -> np.ndarray:
    """Unit direction away from end e (0 start, 1 end) of a road, over its first `leg` metres or so."""
    xy = r.xy if e == 0 else r.xy[::-1]
    d = np.hypot(*np.diff(xy, axis=0).T).cumsum()
    k = min(int(np.searchsorted(d, leg)) + 1, len(xy) - 1)
    v = xy[k] - xy[0]
    n = float(np.hypot(*v))
    return v / n if n > 0 else v


def _join(roads: list[Road], tol: float, directed: set[int] | None = None) -> list[Road]:
    """Join roads of the same class and name whose ends meet where exactly two ends meet.

    Such meetings link each road to at most one other road per end, so the links form simple
    chains (and rings): each is walked once from a free end (linear time). Roads of `directed`
    classes (one-way carriageways) are linked only end to start, and keep their direction. Two
    roads leaving their meeting point in about the same direction are not linked: the line would
    turn back on itself (the two carriageways of a divided road where they meet)."""

    def key(p: np.ndarray) -> tuple[int, int]:
        return (int(round(p[0] / tol)), int(round(p[1] / tol)))


    ends: dict[tuple[int, int], list[tuple[int, int]]] = {}
    for i, r in enumerate(roads):
        ends.setdefault(key(r.xy[0]), []).append((i, 0))
        ends.setdefault(key(r.xy[-1]), []).append((i, 1))
    link: dict[tuple[int, int], tuple[int, int]] = {}
    for node in ends.values():
        if len(node) != 2:
            continue
        (i, ei), (j, ej) = node
        if i == j or roads[i].cls != roads[j].cls or roads[i].name != roads[j].name:
            continue
        if directed and roads[i].cls in directed and ei == ej:
            continue
        if float(_leaving(roads[i], ei) @ _leaving(roads[j], ej)) > REVERSAL_COS:
            continue
        link[i, ei] = (j, ej)
        link[j, ej] = (i, ei)

    used = [False] * len(roads)

    def walk(i: int, enter: int) -> Road:
        """The chain starting at road i, entered at its end `enter` (0 start, 1 end)."""
        pieces: list[np.ndarray] = []
        ids: list[str] = []
        cur = i
        while True:
            used[cur] = True
            xy = roads[cur].xy if enter == 0 else roads[cur].xy[::-1]
            pieces.append(xy if not pieces else xy[1:])
            ids += roads[cur].ids
            nxt = link.get((cur, 1 - enter))
            if nxt is None or used[nxt[0]]:
                break
            cur, enter = nxt
        return Road(roads[i].cls, roads[i].name, np.vstack(pieces), ids)

    out = []
    for i in range(len(roads)):
        if not used[i] and ((i, 0) not in link or (i, 1) not in link):
            # A directed chain is walked from its start (its links all run end to start).
            if directed and roads[i].cls in directed and (i, 0) in link:
                continue
            out.append(walk(i, 0 if (i, 0) not in link else 1))
    for i in range(len(roads)):  # rings: no free end
        if not used[i]:
            out.append(walk(i, 0))
    return out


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


def _whittaker(d: np.ndarray, lam: float, w0: np.ndarray, below: float, above: float, iters: int = 5,
               max_step: float = 0.0) -> np.ndarray:
    """Robust Whittaker smoother: minimises sum w (p - d)^2 + lam sum (second difference of p)^2,
    reweighting residuals (Cauchy weights, scale `below` for d < p and `above` for d > p). With
    `max_step` > 0 the last fit is solved subject to |p[i+1] - p[i]| <= max_step (_limit_steps)."""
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
    if max_step > 0 and np.abs(np.diff(p)).max() > max_step:
        p = _limit_steps(d, w, lam, max_step, ab, main)
    return p


def _limit_steps(d: np.ndarray, w: np.ndarray, lam: float, g: float, ab: np.ndarray, main: np.ndarray,
                 iters: int = 500, tol: float = 1e-3) -> np.ndarray:
    """min sum w (p - d)^2 + lam sum (second difference)^2 subject to |first difference| <= g, by
    ADMM (Boyd et al. 2011) with the constraint split off: every iteration is one banded solve."""
    n = len(d)
    rho = math.sqrt(lam) + 1.0
    m1 = np.full(n, 2.0)
    m1[[0, -1]] = 1.0
    ab = ab.copy()
    ab[2] = w + lam * main + rho * m1
    ab[1, 1:] -= rho
    z = np.clip(np.diff(d), -g, g)
    u = np.zeros(n - 1)
    p = d
    for _ in range(iters):
        v = z - u
        rhs = w * d
        rhs[:-1] -= rho * v
        rhs[1:] += rho * v
        p = solveh_banded(ab, rhs)
        dp = np.diff(p)
        z = np.clip(dp + u, -g, g)
        r = dp - z
        u += r
        if np.abs(r).max() < tol:
            break
    return p


# --- Region roads --------------------------------------------------------------------------------


def fetched_on(cfg: RoadsConfig, cache_dir: Path) -> str:
    """Date (YYYY-MM-DD) of the oldest cached road download, for the attribution."""
    import datetime

    times = [p.stat().st_mtime for p in cache_dir.glob("roads-*.json") if not p.name.startswith("roads-osm-")]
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


# --- OpenStreetMap streets (a supplement) --------------------------------------------------------


@dataclass
class CarriagewayConfig:
    """Divided roads as OpenStreetMap maps them: two one-way carriageways (see osm-streets.json)."""

    highway: set[str]
    """Highway values whose one-way ways are carriageways."""
    implied: set[str]
    """Highway values that are one-way unless tagged otherwise (motorway)."""
    classes: list[str]
    """Carriageway class by lane count: [one lane, two, three or more]."""
    default_lanes: dict[str, int]
    max_offset_m: float = 40.0
    """A carriageway lies at most this far to either side of the register's centreline."""
    min_gap_m: float = 1.5
    """The two carriageways lie at least this far apart (else they have merged)."""
    max_angle_deg: float = 30.0
    min_run_m: float = 60.0
    """Shorter stretches of the register's line with carriageways on both sides are kept (at the
    line's ends, those shorter than a quarter of this)."""
    close_gap_m: float = 80.0
    """Shorter gaps between such stretches (junctions, bridges) are replaced as well."""
    snap_m: float = 80.0
    """A cut end of the register's line moves to the node where the carriageways meet, if one is this near."""
    blend_m: float = 60.0
    """...bending the line over this distance."""
    step_m: float = 4.0


@dataclass
class StreetsConfig:
    dataset: str
    attribution: str
    license: str
    license_url: str
    url: str
    overpass_urls: list[str]
    highway: dict[str, str]
    unpaved_class: str
    unpaved: set[str]
    default_unpaved: set[str]
    skip: dict[str, list[str]]
    margin_m: float
    min_run_m: float
    step_m: float
    classes: list[RoadClass]
    simplify_m: float = 0.3
    join_tolerance_m: float = 0.5
    extract: str | None = None
    """URL of an .osm.pbf extract to read instead of querying Overpass (see osmpbf.py)."""
    downloaded: str = ""
    """Date of the data (set when the streets are read)."""
    keep_bridges: bool = False
    keep_tunnels_m: float = 0.0
    """Keep tunnels (tunnel=yes, below ground) up to this long: underpasses, which the bridges
    step covers with a deck on each road crossing over them (demtiles/bridges.py)."""
    """Keep streets on bridges (the region draws bridges: demtiles/bridges.py); tunnels are always left out."""
    roundabout_highway: set[str] = field(default_factory=set)
    """Highway values whose `junction=roundabout` ways are taken whole as roundabout rings."""
    roundabout_classes: list[str] = field(default_factory=list)
    """Ring class by lane count: [one lane, two or more]."""
    keep_whole: set[str] = field(default_factory=set)
    """Classes never cut against the public roads (ramps: the register has none, and a ramp runs
    beside its main road before it joins it)."""
    carriageways: CarriagewayConfig | None = None


def load_streets(path: str | Path) -> StreetsConfig:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    classes = [RoadClass(**c) for c in raw["classes"]]
    names = {c.name for c in classes}
    rb = raw.get("roundabouts", {})
    cw = raw.get("carriageways")
    for cls in [*raw["highway"].values(), raw["unpaved_class"], *rb.get("classes", []), *(cw["classes"] if cw else [])]:
        if cls not in names:
            raise ValueError(f"Unknown street class {cls!r} in {path}")
    d = raw["dedupe"]
    return StreetsConfig(
        dataset=raw["dataset"], attribution=raw["attribution"], license=raw["license"], license_url=raw["license_url"],
        url=raw["url"], overpass_urls=[raw["overpass"], *raw.get("overpass_mirrors", [])], highway=raw["highway"], unpaved_class=raw["unpaved_class"],
        unpaved=set(raw["unpaved"]), default_unpaved=set(raw.get("default_unpaved", [])), skip=raw.get("skip", {}),
        margin_m=float(d["margin_m"]), min_run_m=float(d["min_run_m"]), step_m=float(d["step_m"]), classes=classes,
        simplify_m=float(raw.get("simplify_m", 0.3)), join_tolerance_m=float(raw.get("join_tolerance_m", 0.5)),
        extract=raw.get("extract"), keep_bridges=bool(raw.get("keep_bridges", False)),
        keep_tunnels_m=float(raw.get("keep_tunnels_m", 0.0)),
        roundabout_highway=set(rb.get("highway", [])), roundabout_classes=list(rb.get("classes", [])),
        keep_whole=set(d.get("keep_whole", [])),
        carriageways=CarriagewayConfig(
            highway=set(cw["highway"]), implied=set(cw.get("implied", [])), classes=list(cw["classes"]),
            default_lanes=dict(cw.get("default_lanes", {})),
            **{k: float(cw[k]) for k in ("max_offset_m", "min_gap_m", "max_angle_deg", "min_run_m", "close_gap_m", "snap_m", "blend_m", "step_m") if k in cw},
        ) if cw else None,
    )


def overpass_tiled(urls: list[str], template: str, bbox: tuple[float, float, float, float], cache_dir: Path,
                   prefix: str, tile_deg: tuple[float, float] = (0.25, 0.125)) -> dict:
    """Overpass query `template` (with {bbox} as south,west,north,east) over `bbox` (west, south,
    east, north), split into tiles of `tile_deg` (lon, lat) so each query stays small. Each tile is
    cached; elements are merged by type and id. Returns {"elements": [...], "osm3s": first tile's}."""
    import time

    w, s_, e, n = bbox
    nx, ny = max(1, math.ceil((e - w) / tile_deg[0])), max(1, math.ceil((n - s_) / tile_deg[1]))
    seen: set[tuple[str, int]] = set()
    elements: list[dict] = []
    meta: dict = {}
    for j in range(ny):
        for i in range(nx):
            tw, ts = w + i * (e - w) / nx, s_ + j * (n - s_) / ny
            te, tn = tw + (e - w) / nx, ts + (n - s_) / ny
            query = template.replace("{bbox}", f"{ts:.5f},{tw:.5f},{tn:.5f},{te:.5f}")
            key = hashlib.sha1(query.encode()).hexdigest()[:16]
            path = cache_dir / f"{prefix}-{key}.json"
            if path.exists():
                data = json.loads(path.read_text(encoding="utf-8"))
            else:
                print(f"  fetching {prefix} tile {j * nx + i + 1}/{nx * ny} from Overpass ...")
                data = json.loads(overpass(urls, query, timeout=400))
                time.sleep(3)  # a polite pause: the public servers allow few requests per minute
                cache_dir.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".part")
                tmp.write_text(json.dumps(data), encoding="utf-8")
                tmp.replace(path)
            meta = meta or data.get("osm3s", {})
            for el in data.get("elements", []):
                k = (el.get("type", ""), el.get("id", 0))
                if k not in seen:
                    seen.add(k)
                    elements.append(el)
    return {"elements": elements, "osm3s": meta}


def _fetch_osm_streets(cfg: StreetsConfig, bbox: tuple[float, float, float, float], cache_dir: Path) -> list[dict]:
    """Highway ways in a lon/lat bbox (west, south, east, north) with geometry: from the local
    extract if one is configured, else from Overpass (cached per tile). Sets cfg.downloaded."""
    if cfg.extract:
        from . import osmpbf

        path = osmpbf.extract(cfg.extract, cache_dir)
        cfg.downloaded = osmpbf.timestamp(path)
        kinds_set = set(cfg.highway) | (cfg.carriageways.highway if cfg.carriageways else set())
        rings = cfg.roundabout_highway
        return osmpbf.query(path, lambda t: t.get("highway") in kinds_set or (t.get("highway") in rings and _is_ring(t)), bbox)
    import datetime

    cfg.downloaded = datetime.date.today().isoformat()
    kinds = "|".join(sorted(set(cfg.highway) | (cfg.carriageways.highway if cfg.carriageways else set())))
    template = f'[out:json][timeout:300];way["highway"~"^({kinds})$"]({{bbox}});out tags geom;'
    data = overpass_tiled(cfg.overpass_urls, template, bbox, cache_dir, "roads-osm-streets")
    return [el for el in data["elements"] if el.get("type") == "way" and el.get("geometry")]


def overpass(urls: list[str], query: str, timeout: int, tries: int = 3) -> str:
    """POST an Overpass query, trying each server in turn (busy servers answer 429, 502 or 504)."""
    import time
    import urllib.error

    last: Exception | None = None
    for attempt in range(tries):
        for url in urls:
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": query}).encode(),
                                             headers={"User-Agent": "hringurinn-terrain-pipeline"})
                with urllib.request.urlopen(req, timeout=timeout) as res:
                    return res.read().decode("utf-8")
            except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as e:
                print(f"    {url}: {e}; trying again")
                last = e
        time.sleep(30 * (attempt + 1))
    raise RuntimeError(f"Overpass failed: {last}")


def _is_ring(tags: dict) -> bool:
    return tags.get("junction") in ("roundabout", "circular")


def _street_class(cfg: StreetsConfig, tags: dict) -> str | None:
    hw = tags.get("highway", "")
    if cfg.roundabout_classes and hw in cfg.roundabout_highway and _is_ring(tags):
        if tags.get("tunnel", "no") != "no":
            return None
        try:
            lanes = int(str(tags.get("lanes", "1")).split(";")[0])
        except ValueError:
            lanes = 1
        return cfg.roundabout_classes[min(len(cfg.roundabout_classes) - 1, 1 if lanes >= 2 else 0)]
    if hw not in cfg.highway:
        return None
    for k, values in cfg.skip.items():
        if tags.get(k) in values:
            return None
    if (tags.get("bridge", "no") != "no" and not cfg.keep_bridges) or tags.get("tunnel", "no") != "no" or tags.get("covered") == "yes":
        return None
    surface = tags.get("surface")
    if surface in cfg.unpaved or (surface is None and hw in cfg.default_unpaved):
        return cfg.unpaved_class
    return cfg.highway[hw]


def _drop_duplicates(xy: np.ndarray, tree, half: np.ndarray, cfg: StreetsConfig, exempt: np.ndarray | None = None) -> list[np.ndarray]:
    """Parts of a street that do not run along an existing road (see osm-streets.json); stretches
    within the arc-length spans `exempt` ((n, 2) from, to) are never cut."""
    pts, s = _densify(xy, cfg.step_m)
    d, k = tree.query(pts, distance_upper_bound=float(half.max()) + cfg.margin_m)
    near = np.zeros(len(pts), dtype=bool)
    ok = np.isfinite(d)
    near[ok] = d[ok] < half[k[ok]] + cfg.margin_m
    if exempt is not None:
        for a, b in exempt:
            near[(s >= a) & (s <= b)] = False
    if not near.any():
        return [xy]
    # A short way lying along the road for most of its length is a piece of a copy (OSM splits
    # ways at bridges, so a bridge way is short), not a crossing.
    if s[-1] < 2 * cfg.min_run_m and near.mean() >= 0.8:
        return []
    # Runs of near points longer than min_run_m are duplicates; shorter ones are crossings.
    drop = np.zeros(len(pts), dtype=bool)
    i = 0
    while i < len(pts):
        if not near[i]:
            i += 1
            continue
        j = i
        while j + 1 < len(pts) and near[j + 1]:
            j += 1
        if s[j] - s[i] > cfg.min_run_m:
            drop[i : j + 1] = True
        i = j + 1
    if not drop.any():
        return [xy]
    # Where a street leaves a public road, let it reach back to the road's middle (no gap).
    grow = int(math.ceil(cfg.margin_m / cfg.step_m)) + 1
    kept = ~drop
    for _ in range(grow):
        kept[:-1] |= kept[1:] & near[:-1]
        kept[1:] |= kept[:-1] & near[1:]
    drop = ~kept
    parts = []
    i = 0
    while i < len(pts):
        if drop[i]:
            i += 1
            continue
        j = i
        while j + 1 < len(pts) and not drop[j + 1]:
            j += 1
        if s[j] - s[i] > 2 * cfg.step_m:
            # Keep the original vertices inside [s_i, s_j], with the cut points at the ends.
            seg = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])
            inner = xy[(seg > s[i]) & (seg < s[j])]
            parts.append(np.vstack([pts[i], inner, pts[j]]))
        i = j + 1
    return parts


def _paired_carriageways(lines: list[np.ndarray], cw: CarriagewayConfig, share: float = 0.5, offset: float = 25.0) -> set[int]:
    """Indices of one-way lines (drawn in their direction of travel) of which at least `share`
    runs beside another line travelling the other way (within `offset`, parallel within
    max_angle_deg): the two carriageways of a divided road, not one-way streets a block apart."""
    from scipy.spatial import cKDTree

    if len(lines) < 2:
        return set()
    pts, dirs, own = [], [], []
    for i, xy in enumerate(lines):
        p, _ = _densify(xy, cw.step_m)
        d = np.gradient(p, axis=0)
        pts.append(p)
        dirs.append(d / np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-9)[:, None])
        own.append(np.full(len(p), i))
    P, D, O = np.concatenate(pts), np.concatenate(dirs), np.concatenate(own)
    tree = cKDTree(P)
    cos = math.cos(math.radians(cw.max_angle_deg))
    out = set()
    for i in range(len(lines)):
        sel = np.nonzero(O == i)[0]
        hits = tree.query_ball_point(P[sel], offset)
        beside = [any(O[h] != i and float(D[h] @ D[k]) <= -cos for h in hs) for k, hs in zip(sel, hits)]
        if np.mean(beside) >= share:
            out.add(i)
    return out


def _oneway(cw: CarriagewayConfig, tags: dict) -> int:
    """1 if a way is a carriageway drawn along its direction of travel, -1 if against it, else 0."""
    hw = tags.get("highway", "")
    if hw not in cw.highway or _is_ring(tags):
        return 0
    ow = tags.get("oneway")
    if ow in ("yes", "true", "1"):
        return 1
    if ow == "-1":
        return -1
    return 1 if ow is None and hw in cw.implied else 0


def _carriageway_class(cfg: StreetsConfig, tags: dict) -> str | None:
    cw = cfg.carriageways
    assert cw is not None
    if (tags.get("bridge", "no") != "no" and not cfg.keep_bridges) or tags.get("tunnel", "no") != "no" or tags.get("covered") == "yes":
        return None
    if tags.get("surface") in cfg.unpaved:
        return cfg.unpaved_class
    try:
        lanes = int(str(tags.get("lanes", "")).split(";")[0])
    except ValueError:
        lanes = cw.default_lanes.get(tags.get("highway", ""), 1)
    return cw.classes[max(0, min(len(cw.classes) - 1, lanes - 1))]


def _unit(v: np.ndarray) -> np.ndarray:
    n = np.hypot(v[:, 0], v[:, 1])
    return v / np.maximum(n, 1e-9)[:, None]


def _piece(xy: np.ndarray, a: float, b: float) -> tuple[np.ndarray, np.ndarray]:
    """The part of a polyline between arc lengths a < b (original vertices inside, interpolated
    ends), and the arc length of each of its points."""
    seg = _arc(xy)
    inner = (seg > a) & (seg < b)
    sa = np.array([a, *seg[inner], b])
    pts = np.stack([np.interp(sa, seg, xy[:, 0]), np.interp(sa, seg, xy[:, 1])], axis=1)
    return pts, sa


def _crossings(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Arc lengths along polyline `a` where it crosses polyline `b`."""
    p, r = a[:-1], np.diff(a, axis=0)
    q, t = b[:-1], np.diff(b, axis=0)
    den = r[:, None, 0] * t[None, :, 1] - r[:, None, 1] * t[None, :, 0]
    qp = q[None, :, :] - p[:, None, :]
    with np.errstate(divide="ignore", invalid="ignore"):
        u = (qp[..., 0] * t[None, :, 1] - qp[..., 1] * t[None, :, 0]) / den
        v = (qp[..., 0] * r[:, None, 1] - qp[..., 1] * r[:, None, 0]) / den
    hit = (np.abs(den) > 1e-12) & (u >= 0) & (u <= 1) & (v >= 0) & (v <= 1)
    i, _ = np.nonzero(hit)
    seg = _arc(a)
    return seg[i] + u[hit] * np.hypot(r[i, 0], r[i, 1])


def replace_divided(existing: list[Road], cways: list[np.ndarray], cw: CarriagewayConfig) -> tuple[list[Road], list[np.ndarray]]:
    """Where OpenStreetMap maps a road of `existing` (the register's centrelines) as two one-way
    carriageways (`cways`, each drawn in its direction of travel), the carriageways replace it.

    A stretch of a register line is replaced where there is a carriageway on either side of it,
    abeam and parallel, the one on the right running along the line and the one on the left
    against it (traffic drives on the right), at least `min_gap_m` apart. Short gaps between such
    stretches are closed and short stretches ignored. A cut end moves to the node where the
    carriageways meet (the line bends there over `blend_m`), so the single road runs on into the
    two carriageways; a road ending between the carriageways (a side road surveyed to the
    centreline) is cut back to the carriageway it crosses last.

    Returns the new lines, and per carriageway the arc lengths of its points beside a replaced
    stretch (those parts are never cut as duplicates of the register's line)."""
    from scipy.spatial import cKDTree

    if not cways:
        return existing, []
    step = cw.step_m
    cos_max = math.cos(math.radians(cw.max_angle_deg))
    P, D, rec, arc = [], [], [], []
    for k, xy in enumerate(cways):
        p, t = _densify(xy, step)
        P.append(p)
        D.append(_unit(np.gradient(p, axis=0)))
        rec.append(np.full(len(p), k))
        arc.append(t)
    Pa, Da, Ra, Sa = np.concatenate(P), np.concatenate(D), np.concatenate(rec), np.concatenate(arc)
    tree = cKDTree(Pa)
    used = np.zeros(len(Pa), dtype=bool)

    def pair_at(pt: np.ndarray, t: np.ndarray, lst) -> tuple[int, int, float, float] | None:
        """The nearest carriageway point on the right running along t and on the left running
        against it, abeam of pt, with their offsets to the right."""
        lst = np.asarray(lst, dtype=np.int64)
        if len(lst) == 0:
            return None
        q = Pa[lst] - pt
        along = q @ t
        lat = q[:, 0] * t[1] - q[:, 1] * t[0]
        c = Da[lst] @ t
        abeam = np.abs(along) <= 1.5 * step
        f = abeam & (c > cos_max) & (lat > -2.0)
        b = abeam & (c < -cos_max) & (lat < 2.0)
        if not f.any() or not b.any():
            return None
        fi = np.flatnonzero(f)[np.argmin(np.abs(lat[f]))]
        bi = np.flatnonzero(b)[np.argmin(np.abs(lat[b]))]
        if lat[fi] - lat[bi] < cw.min_gap_m:
            return None
        return int(lst[fi]), int(lst[bi]), float(lat[fi]), float(lat[bi])

    # Nodes where the two carriageways meet: one way ends where another starts, heading back the
    # way it came (a lane change splits a carriageway into ways running on in the same direction).
    def key(pt: np.ndarray) -> tuple[int, int]:
        return (int(round(pt[0] * 2)), int(round(pt[1] * 2)))

    starts: dict[tuple[int, int], list[np.ndarray]] = {}
    for xy in cways:
        starts.setdefault(key(xy[0]), []).append(_unit((xy[1] - xy[0])[None])[0])
    meets = []
    for xy in cways:
        k = key(xy[-1])
        arrive = _unit((xy[-1] - xy[-2])[None])[0]
        if any(float(d @ arrive) < -0.5 for d in starts.get(k, [])):
            meets.append(xy[-1])
    meet_tree = cKDTree(np.array(meets)) if meets else None

    out: list[Road] = []
    replaced = 0.0
    cut_roads = 0
    for road in existing:
        p, s = _densify(road.xy, step)
        d0, _ = tree.query(p, distance_upper_bound=cw.max_offset_m)
        near = np.flatnonzero(np.isfinite(d0))
        if len(near) == 0:
            out.append(road)
            continue
        t = _unit(np.gradient(p, axis=0))
        paired = np.zeros(len(p), dtype=bool)
        hits: list[tuple[int, int, int]] = []
        for i, lst in zip(near, tree.query_ball_point(p[near], cw.max_offset_m)):
            pr = pair_at(p[i], t[i], lst)
            if pr is not None:
                paired[i] = True
                hits.append((i, pr[0], pr[1]))
        if not paired.any():
            out.append(road)
            continue
        # Close short gaps between paired runs, then drop short runs.
        idx = np.flatnonzero(paired)
        for a, b in zip(idx[:-1], idx[1:]):
            if b - a > 1 and s[b] - s[a] <= cw.close_gap_m:
                paired[a:b] = True
        runs = []
        i = 0
        while i < len(p):
            if not paired[i]:
                i += 1
                continue
            j = i
            while j + 1 < len(p) and paired[j + 1]:
                j += 1
            # A run reaching an end of the line counts from a quarter of the length: the register
            # splits a road into short lines at junctions and bridges, and such a line lying
            # wholly between the carriageways would otherwise be drawn as a third road there.
            if s[j] - s[i] >= cw.min_run_m or ((i == 0 or j == len(p) - 1) and s[j] - s[i] >= cw.min_run_m / 4):
                runs.append((i, j))
            i = j + 1
        if not runs:
            out.append(road)
            continue
        keep = np.ones(len(p), dtype=bool)
        for i, j in runs:
            keep[i : j + 1] = False
            replaced += s[j] - s[i]
        for i, fi, bi in hits:
            if not keep[i]:
                used[fi] = used[bi] = True
        cut_roads += 1
        # The kept stretches, with their cut ends moved to where the carriageways meet.
        i = 0
        while i < len(p):
            if not keep[i]:
                i += 1
                continue
            j = i
            while j + 1 < len(p) and keep[j + 1]:
                j += 1
            a, b = s[i], s[j]
            moves = []
            for end, cut in ((0, i > 0), (1, j < len(p) - 1)):
                if not cut or meet_tree is None:
                    continue
                at = p[j] if end else p[i]
                dn, k = meet_tree.query(at, distance_upper_bound=cw.snap_m)
                if not np.isfinite(dn):
                    continue
                node = meet_tree.data[k]
                lo, hi = (max(0, j - int(cw.snap_m / step) - 1), min(len(p), j + int(cw.snap_m / step) + 2)) if end else \
                         (max(0, i - int(cw.snap_m / step) - 1), min(len(p), i + int(cw.snap_m / step) + 2))
                m = lo + int(np.argmin(np.hypot(*(p[lo:hi] - node).T)))
                if end:
                    b = s[m]
                else:
                    a = s[m]
                moves.append((end, node - p[m]))
            if b - a > 2 * step:
                pts, sa = _piece(road.xy, a, b)
                for end, delta in moves:
                    w = np.clip(1.0 - ((b - sa) if end else (sa - a)) / cw.blend_m, 0.0, 1.0)
                    pts = pts + w[:, None] * delta[None, :]
                out.append(Road(road.cls, road.name, pts, road.ids))
            i = j + 1

    # Roads ending between the carriageways of a replaced stretch end on the one they cross last.
    rec_used = np.zeros(len(cways), dtype=bool)
    rec_used[np.unique(Ra[used])] = True
    trimmed = 0
    for r in out:
        for end in (0, 1):
            xy = r.xy if end else r.xy[::-1]
            pt = xy[0]
            _, ci = tree.query(pt)
            if not rec_used[Ra[ci]]:
                continue
            pr = pair_at(pt, Da[ci], tree.query_ball_point(pt, cw.max_offset_m))
            if pr is None or not (pr[3] < 0 < pr[2]):
                continue
            # Arc lengths (from this end) where the line crosses a carriageway near it.
            near = set(Ra[tree.query_ball_point(pt, cw.max_offset_m + cw.blend_m)].tolist())
            best = None
            for c in near:
                xs = _crossings(xy, cways[c])
                xs = xs[xs <= cw.max_offset_m + cw.blend_m]
                if len(xs) and (best is None or xs.min() < best):
                    best = float(xs.min())
            if best is None or best >= _arc(xy)[-1] - 2 * step:
                continue
            pts, _ = _piece(xy, best, float(_arc(xy)[-1]))
            r.xy = pts if end else pts[::-1]
            trimmed += 1
    print(f"  divided roads: {replaced / 1000:.1f} km of {cut_roads} register lines replaced by OSM carriageways "
          f"({rec_used.sum()} of {len(cways)} carriageway ways); {trimmed} road ends cut back from a median")
    used_arcs = []
    for k in range(len(cways)):
        u = Sa[(Ra == k) & used]
        # Spans [from, to] of used points, joined across gaps of up to close_gap_m.
        spans = []
        for x in u:
            if spans and x - spans[-1][1] <= cw.close_gap_m:
                spans[-1][1] = x
            else:
                spans.append([x, x])
        used_arcs.append(np.array([[a - step, b + step] for a, b in spans]).reshape(-1, 2))
    return out, used_arcs


def offset_merges(roads: list[Road], carriageway_classes: set[int], widths: dict[int, float], skip: set[int],
                  max_angle_deg: float = 35.0, blend_m: float = 40.0, step_m: float = 2.0) -> int:
    """Moves the end of a road meeting a one-way carriageway at a shallow angle (a ramp merging or
    splitting off: OSM ends it on the carriageway's centreline) out to that carriageway's edge on the
    road's side, bending it back over `blend_m`, so the two lie side by side where they meet (an
    acceleration or deceleration lane) instead of one on top of the other. Returns the number of
    ends moved. Roads of `skip` classes (roundabout rings) and closed lines stay."""
    from scipy.spatial import cKDTree

    segs = [(r, k) for r in roads if r.cls in carriageway_classes for k in range(len(r.xy) - 1)]
    if not segs:
        return 0
    mids = np.array([(r.xy[k] + r.xy[k + 1]) / 2 for r, k in segs])
    lens = np.array([float(np.hypot(*(r.xy[k + 1] - r.xy[k]))) for r, k in segs])
    tree = cKDTree(mids)
    reach = float(lens.max()) / 2 + 1.0
    cos_max = math.cos(math.radians(max_angle_deg))
    moved = 0
    for r in roads:
        if r.cls in carriageway_classes or r.cls in skip or len(r.xy) < 2 or float(np.hypot(*(r.xy[0] - r.xy[-1]))) < 0.5:
            continue
        for end in (0, 1):
            xy = r.xy if end == 0 else r.xy[::-1]
            e = xy[0]
            best = None
            for i in tree.query_ball_point(e, reach):
                c, k = segs[i]
                a, b = c.xy[k], c.xy[k + 1]
                d = b - a
                t = float(np.clip(np.dot(e - a, d) / max(float(np.dot(d, d)), 1e-12), 0.0, 1.0))
                dist = float(np.hypot(*(a + t * d - e)))
                if dist < 1.0 and (best is None or dist < best[0]):
                    best = (dist, c, d / max(float(np.hypot(*d)), 1e-9), a + t * d)
            if best is None:
                continue
            _, c, tdir, foot = best
            arc = _arc(xy)
            if arc[-1] < 2 * blend_m / 3:
                continue
            ahead = min(30.0, arc[-1] / 2)
            q = np.array([np.interp(ahead, arc, xy[:, 0]), np.interp(ahead, arc, xy[:, 1])])
            u = (q - e) / max(float(np.hypot(*(q - e))), 1e-9)
            if abs(float(np.dot(u, tdir))) < cos_max:
                continue
            # The side the road leaves to (x east, y north: left of tdir is (-ty, tx)).
            left = np.array([-tdir[1], tdir[0]])
            side = 1.0 if float(np.dot(q - foot, left)) > 0 else -1.0
            shift = left * side * widths[c.cls] / 2 + (foot - e)
            pts, sa = _densify(xy, step_m)
            w = np.clip(1.0 - sa / blend_m, 0.0, 1.0)
            w = w * w * (3 - 2 * w)
            near = sa < blend_m
            keep = (_arc(xy) > blend_m)
            new = np.vstack([pts[near] + w[near, None] * shift[None, :], xy[keep]])
            r.xy = new if end == 0 else new[::-1]
            moved += 1
    return moved


def osm_streets(cfg: StreetsConfig, crs, rect: tuple[float, float, float, float], cache_dir: Path,
                existing: list[Road], existing_widths: list[float], class_offset: int) -> tuple[list[Road], list[Road]]:
    """Fetch, classify, project, deduplicate against `existing` roads, join, clip and simplify the
    OSM streets of the world. Classes are numbered from `class_offset` (after the main source's).
    Where OSM maps a road of `existing` as two carriageways, they replace it (replace_divided).
    Returns the (new) existing roads and the streets."""
    from scipy.spatial import cKDTree

    to_ll = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    to_dst = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    min_x, min_y, max_x, max_y = rect
    lon, lat = to_ll.transform([min_x, max_x, min_x, max_x], [min_y, min_y, max_y, max_y])
    ways = _fetch_osm_streets(cfg, (min(lon) - 0.01, min(lat) - 0.01, max(lon) + 0.01, max(lat) + 0.01), cache_dir)

    # Project every way; one-way carriageways are drawn in their direction of travel.
    items: list[tuple[dict, dict, np.ndarray, int]] = []
    for w in ways:
        tags = w.get("tags", {})
        g = w["geometry"]
        x, y = to_dst.transform([p["lon"] for p in g], [p["lat"] for p in g])
        xy = np.stack([x, y], axis=1)
        if len(xy) < 2 or xy[:, 0].max() < min_x or xy[:, 0].min() > max_x or xy[:, 1].max() < min_y or xy[:, 1].min() > max_y:
            continue
        d = np.hypot(*np.diff(xy, axis=0).T)
        xy = xy[np.concatenate([[True], d > 1e-3])]
        if len(xy) < 2:
            continue
        if (tags.get("tunnel") == "yes" and float(d.sum()) <= cfg.keep_tunnels_m and tags.get("covered") != "yes"
                and tags.get("highway") != "service"):
            # Perhaps an underpass: kept as a road if another road crosses over it (below).
            tags = {**{k: v for k, v in tags.items() if k != "tunnel"}, "_underpass": "yes"}
        ow = _oneway(cfg.carriageways, tags) if cfg.carriageways else 0
        if ow < 0:
            xy = xy[::-1]
        items.append((w, tags, xy, ow))

    # An underpass is kept only where a road (not in a tunnel itself) crosses over it; a short
    # tunnel under a building (a passage through a mall) is left out as before.
    under = [n for n, it in enumerate(items) if it[1].get("_underpass")]
    if under:
        boxes = np.array([[it[2][:, 0].min(), it[2][:, 1].min(), it[2][:, 0].max(), it[2][:, 1].max()] for it in items])
        drop = set()
        for n in under:
            xy = items[n][2]
            b = boxes[n]
            cand = np.nonzero((boxes[:, 0] <= b[2]) & (boxes[:, 2] >= b[0]) & (boxes[:, 1] <= b[3]) & (boxes[:, 3] >= b[1]))[0]
            if not any(m != n and not items[m][1].get("_underpass") and items[m][1].get("tunnel", "no") == "no"
                       and len(_crossings(items[m][2], xy)) for m in cand):
                drop.add(n)
        items = [it for n, it in enumerate(items) if n not in drop]
        print(f"  underpasses: {len(under) - len(drop)} short tunnels kept as roads ({len(drop)} with no road over them left out)")

    used_arcs: dict[int, np.ndarray] = {}
    if cfg.carriageways:
        cand = [n for n, it in enumerate(items) if it[3] != 0 and _carriageway_class(cfg, it[1]) is not None]
        existing, arcs = replace_divided(existing, [items[n][2] for n in cand], cfg.carriageways)
        used_arcs = {n: a for n, a in zip(cand, arcs) if len(a)}
        # A divided street the register leaves out (its carriageways only in OSM) is drawn one-way
        # wide (by lanes) too, not as two two-way streets a few metres apart, overlapping.
        paired = {cand[k] for k in _paired_carriageways([items[n][2] for n in cand], cfg.carriageways)} - set(used_arcs)
        print(f"  carriageways: {len(paired)} one-way ways of divided streets outside the register drawn one-way wide")
    else:
        paired = set()

    pts, half = [], []
    for r in existing:
        p, _ = _densify(r.xy, cfg.step_m)
        pts.append(p)
        half.append(np.full(len(p), existing_widths[r.cls] / 2))
    tree = cKDTree(np.concatenate(pts)) if pts else None
    half_arr = np.concatenate(half) if half else np.zeros(0)

    class_index = {c.name: class_offset + i for i, c in enumerate(cfg.classes)}
    roads: list[Road] = []
    kept = cut = 0
    for n, (w, tags, xy, ow) in enumerate(items):
        exempt = used_arcs.get(n)
        cls = _carriageway_class(cfg, tags) if exempt is not None or n in paired else _street_class(cfg, tags)
        if cls is None:
            continue
        # Roundabout rings are taken whole: the register runs its road along part of a ring
        # (cut_at_rings removes that part), and the rest of the ring is only in OSM.
        whole = cls in cfg.roundabout_classes or cls in cfg.keep_whole
        parts = _drop_duplicates(xy, tree, half_arr, cfg, exempt) if tree is not None and not whole else [xy]
        if len(parts) != 1 or len(parts[0]) != len(xy):
            cut += 1
        for part in parts:
            roads.append(Road(class_index[cls], tags.get("name", ""), part, [f"osm:{w['id']}"]))
            kept += 1
    print(f"  OSM streets: {len(ways)} ways, {kept} lines kept ({cut} cut where they run along a public road)")
    directed = {class_index[c] for c in cfg.carriageways.classes} if cfg.carriageways else set()
    roads = _join(roads, cfg.join_tolerance_m, directed)
    if directed:
        widths = {class_index[c.name]: c.width for c in cfg.classes}
        print(f"  merges: {offset_merges(roads, directed, widths, {class_index[c] for c in cfg.roundabout_classes})} road ends moved to the edge of the carriageway they join")
    out = []
    for r in roads:
        for part in _clip(r.xy, rect):
            xy = _simplify(part, cfg.simplify_m)
            if len(xy) >= 2:
                out.append(Road(r.cls, r.name, xy, r.ids))
    return existing, out


def _inside(pts: np.ndarray, poly: np.ndarray) -> np.ndarray:
    """Points inside a closed polygon (even-odd rule)."""
    x, y = pts[:, 0][:, None], pts[:, 1][:, None]
    ax, ay, bx, by = poly[:-1, 0][None], poly[:-1, 1][None], poly[1:, 0][None], poly[1:, 1][None]
    cross = ((ay > y) != (by > y)) & (x < (bx - ax) * (y - ay) / np.where(by == ay, 1e-12, by - ay) + ax)
    return (cross.sum(axis=1) % 2) == 1


def cut_at_rings(roads: list[Road], streets: list[Road], ring_classes: set[int], widths: list[float],
                 margin_m: float = 2.0, min_run_m: float = 6.0, step_m: float = 1.0) -> list[Road]:
    """Cuts the stretches of `roads` that run along a roundabout ring of `streets` (classes
    `ring_classes`, half widths from `widths`) or cross its island, so each road approaching a
    roundabout ends on the ring and the ring is drawn once, as a ring."""
    from scipy.spatial import cKDTree

    rings = [r for r in streets if r.cls in ring_classes]
    if not rings:
        return roads
    pts, half = [], []
    for r in rings:
        p, _ = _densify(r.xy, step_m)
        pts.append(p)
        half.append(np.full(len(p), widths[r.cls] / 2))
    tree = cKDTree(np.concatenate(pts))
    half_arr = np.concatenate(half)
    closed = [r.xy for r in rings if len(r.xy) > 3 and np.hypot(*(r.xy[0] - r.xy[-1])) < 0.5]
    boxes = [(c.min(axis=0), c.max(axis=0)) for c in closed]
    reach = float(half_arr.max()) + margin_m
    # Roads end inside the ring's carriageway, most of the way to its centreline.
    grow = int(math.ceil((margin_m + 0.8 * float(half_arr.min())) / step_m)) + 1
    out: list[Road] = []
    cut = 0
    for r in roads:
        p, s = _densify(r.xy, step_m)
        d, k = tree.query(p, distance_upper_bound=reach)
        near = np.zeros(len(p), dtype=bool)
        ok = np.isfinite(d)
        near[ok] = d[ok] < half_arr[k[ok]] + margin_m
        island = np.zeros(len(p), dtype=bool)
        for poly, (lo, hi) in zip(closed, boxes):
            box = (p[:, 0] >= lo[0]) & (p[:, 0] <= hi[0]) & (p[:, 1] >= lo[1]) & (p[:, 1] <= hi[1])
            if box.any():
                island[box] |= _inside(p[box], poly)
        if not near.any() and not island.any():
            out.append(r)
            continue
        drop = island.copy()
        i = 0
        while i < len(p):  # runs along a ring longer than min_run_m
            if not near[i]:
                i += 1
                continue
            j = i
            while j + 1 < len(p) and near[j + 1]:
                j += 1
            if s[j] - s[i] > min_run_m or island[i : j + 1].any():
                drop[i : j + 1] = True
            i = j + 1
        if not drop.any():
            out.append(r)
            continue
        cut += 1
        kept = ~drop
        for _ in range(grow):  # reach into the ring's carriageway (not the island)
            kept[:-1] |= kept[1:] & near[:-1] & ~island[:-1]
            kept[1:] |= kept[:-1] & near[1:] & ~island[1:]
        i = 0
        while i < len(p):
            if not kept[i]:
                i += 1
                continue
            j = i
            while j + 1 < len(p) and kept[j + 1]:
                j += 1
            if s[j] - s[i] > 2 * step_m:
                inner = r.xy[(_arc(r.xy) > s[i]) & (_arc(r.xy) < s[j])]
                out.append(Road(r.cls, r.name, np.vstack([p[i], inner, p[j]]), r.ids))
            i = j + 1
    print(f"  roundabouts: {len(rings)} ring lines ({len(closed)} closed); {cut} roads cut where they run along a ring or cross its island")
    return out


def _arc(xy: np.ndarray) -> np.ndarray:
    return np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])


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
    deck: np.ndarray | None = None
    """True at points on a bridge span (no corridor and no verge there)."""
    dip: np.ndarray | None = None
    """True at points where the profile dips under a deck (road_profile `ceilings`): cut_under
    lowers the ground to it there after all corridors."""
    wall: np.ndarray | None = None
    """(n, 2) int8 per point, left and right side: +1 a retaining wall holding the ground above the
    road (cut), -1 holding the road above the ground (fill), 0 none (set_walls)."""


def road_profile(rc: RoadClass, road: Road, res: float, sample, spans: list | None = None,
                 ceilings: list[tuple[float, float, float]] | None = None, grade: float = 0.08) -> Profile:
    """Profile of one road: `sample(pts)` returns the current surface height at (n, 2) points.
    On bridge `spans` (demtiles/bridges.py) the profile holds the deck heights and the corridor is
    not applied; the spans' deck heights are updated to the fitted profile, so deck and road meet
    (not on decks of a structure of several, whose heights are solved together). Under a deck
    (`ceilings`: arc length, highest road height, half length; demtiles/bridges.py underpasses)
    the profile stays below the ceiling, coming down to it at `grade` and applied in full there,
    so the road dips under the bridge."""
    hw = rc.width / 2
    inner = hw + rc.shoulder + rc.cover * res
    step = res / 4
    pts, t = _densify(road.xy, step)
    dipped = None
    deck = np.zeros(len(pts), dtype=bool)
    for sp in spans or []:
        deck |= (t >= sp.s0) & (t <= sp.s1)
    if rc.flatten:
        dem = sample(pts)
        w0 = np.ones(len(pts))
        w0[:3] = w0[-3:] = 50.0  # pin the ends (junctions) to the current surface
        for sp in spans or []:
            on = (t >= sp.s0) & (t <= sp.s1)
            dem[on] = np.interp(t[on], sp.s, sp.h)
            w0[on] = 50.0
        lam = (rc.wavelength / (2 * math.pi * step)) ** 4
        prof = _whittaker(dem, lam, w0, below=rc.fit_below, above=rc.fit_above, max_step=rc.max_grade * step)
        keep = np.clip(1.0 - (np.abs(prof - dem) - rc.max_change) / 2.0, 0.0, 1.0)
        if ceilings:
            cap = np.full(len(t), np.inf)
            under = np.zeros(len(t), dtype=bool)
            for sc, top, half in ceilings:
                cap = np.minimum(cap, top + grade * np.maximum(0.0, np.abs(t - sc) - half))
                under |= np.abs(t - sc) <= half
            # Under a deck or through a tunnel the corridor applies in full even where the smoothed
            # profile already passes below the cap: there the DEM holds the structure above (a
            # tunnel's roof), which the road must not ride over.
            held = under & ~deck & (prof < dem - rc.max_change)
            keep[held] = 1.0
            if held.any():
                dipped = held.copy()
            low = (prof > cap) & ~deck
            if low.any():
                # Smooth the corners of the dip a little, then keep it under the cap.
                dip = np.minimum(prof, cap)
                k = max(1, int(round(4.0 / step)))
                pad = np.concatenate([np.full(k, dip[0]), dip, np.full(k, dip[-1])])
                dip = np.minimum(np.convolve(pad, np.ones(2 * k + 1) / (2 * k + 1), mode="valid"), cap)
                changed = (dip < prof - 0.02) & ~deck
                prof = np.where(changed, dip, prof)
                keep[changed] = 1.0
                dipped = changed if dipped is None else (dipped | changed)
        keep[deck] = 0.0
        for sp in spans or []:
            if getattr(sp, "shared", False):
                continue
            sp.h = np.interp(sp.s, t, prof)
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
    return Profile(pts, prof, keep, reach, np.array(boxes).reshape(-1, 4), deck if deck.any() else None,
                   dipped if dipped is not None and dipped.any() else None)


# --- Retaining walls ------------------------------------------------------------------------------

WALL_MIN_RUN_M = 12.0
"""Shortest wall (metres); gaps shorter than WALL_GAP_M within a wall are closed."""
WALL_GAP_M = 6.0
WALL_OUT_STEP = 2
"""Wall vertices every this many profile points (res/4 apart) in the road files."""


def _left_normals(pts: np.ndarray) -> np.ndarray:
    d = np.gradient(pts, axis=0)
    d /= np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-9)[:, None]
    return np.column_stack([-d[:, 1], d[:, 0]])


def _wall_dists(rc: RoadClass, res: float) -> tuple[float, float, float]:
    """Road edge (with shoulder), flat zone edge and the step's outer edge (metres from the centre)."""
    inner = rc.width / 2 + rc.shoulder + rc.cover * res
    return rc.width / 2 + rc.shoulder, inner, inner + res


def _wall_probe_dists(rc: RoadClass, res: float) -> tuple[float, float]:
    """Just beyond the one-cell step and one cell further out (clear of the samples the step's
    blend touches, which the bilinear surface still leans on)."""
    outer = _wall_dists(rc, res)[2]
    return outer + 1.0, outer + res + 1.0


def wall_probes(rc: RoadClass, pr: Profile, res: float) -> np.ndarray:
    """(4n, 2) points beyond the one-cell step on each side, where the ground is compared with the
    road: left near, right near, left far, right far (_wall_ground takes the higher of each pair)."""
    nl = _left_normals(pr.pts)
    return np.concatenate([pr.pts + nl * o * s for o in _wall_probe_dists(rc, res) for s in (1, -1)])


def _wall_ground(ground: np.ndarray, n: int) -> np.ndarray:
    """(2, n) ground beside the road (left, right) from the heights at wall_probes: the higher of
    the two probes, so a cut wall's cap is not below the ground behind it and a fill wall is only
    drawn where the ground stays low."""
    g = ground.reshape(2, 2, n)
    return np.fmax(g[0], g[1])


def building_index(rings: list[np.ndarray], spacing: float = 10.0):
    """A KD-tree of points along building footprint rings (every `spacing` metres or closer), for
    near_buildings; None without footprints."""
    from scipy.spatial import cKDTree
    pts = []
    for r in rings:
        r = np.asarray(r, dtype=np.float64)[:, :2]
        if len(r) < 2:
            pts.append(r)
            continue
        pts.append(_densify(r, spacing)[0])
    return cKDTree(np.concatenate(pts)) if pts else None


def near_buildings(index, pts: np.ndarray, dist: float) -> np.ndarray:
    """(n,) bool: points within `dist` metres of a footprint in `index` (building_index)."""
    if index is None:
        return np.zeros(len(pts), dtype=bool)
    d, _ = index.query(pts, k=1, distance_upper_bound=dist)
    return np.isfinite(d)


def _clean_runs(m: np.ndarray, gap: int, run: int) -> np.ndarray:
    """Closes gaps of up to `gap` points between runs and drops runs shorter than `run` points."""
    m = m.copy()
    idx = np.flatnonzero(np.diff(np.concatenate([[0], m.astype(np.int8), [0]])))
    starts, ends = idx[::2], idx[1::2]
    for e, s in zip(ends[:-1], starts[1:]):
        if s - e <= gap:
            m[e:s] = True
    idx = np.flatnonzero(np.diff(np.concatenate([[0], m.astype(np.int8), [0]])))
    for s, e in zip(idx[::2], idx[1::2]):
        if e - s < run:
            m[s:e] = False
    return m


def _wall_ok(rc: RoadClass, pr: Profile, res: float) -> np.ndarray:
    """Points where a wall may stand: the corridor applied in full, off decks and dips and their
    approaches, away from the line's ends (junctions) and from bends too tight for the step's
    outer edge."""
    step = res / 4
    n = len(pr.pts)
    ok = pr.keep > 0.95
    margin = int(math.ceil(_wall_dists(rc, res)[2] / step))
    for flag in (pr.deck, pr.dip):
        if flag is not None and flag.any():
            # ("same" would return the kernel's length on a line shorter than it.)
            near = np.convolve(flag.astype(float), np.ones(2 * margin + 1))[margin : margin + n] > 0
            ok &= ~near
    ok[:margin] = ok[-margin:] = False
    nl = _left_normals(pr.pts)
    turn = np.hypot(np.gradient(nl[:, 0]), np.gradient(nl[:, 1])) / step  # curvature (1/m)
    ok &= turn * _wall_dists(rc, res)[2] < 0.5
    return ok


def set_walls(rc: RoadClass, pr: Profile, res: float, ground: np.ndarray, allowed: np.ndarray | None = None) -> None:
    """Marks the retaining walls of one road (Profile.wall) from the current surface at
    wall_probes (before the class's corridors are applied, which narrow the blend there).
    `allowed`: (n,) bool, points where walls may stand at all (e.g. near_buildings)."""
    if rc.wall_height <= 0 or not rc.flatten:
        return
    step = res / 4
    n = len(pr.pts)
    d = _wall_ground(ground, n) - pr.h[None, :]
    ok = _wall_ok(rc, pr, res)
    if allowed is not None:
        ok &= allowed
    w = np.zeros((n, 2), dtype=np.int8)
    gap, run = int(WALL_GAP_M / step), int(WALL_MIN_RUN_M / step)
    for side in (0, 1):
        for sign in (1, -1):
            m = _clean_runs(ok & np.isfinite(d[side]) & (sign * d[side] >= rc.wall_height), gap, run) & ok
            w[m & (w[:, side] == 0), side] = sign
    pr.wall = w if w.any() else None


def wall_lines(rc: RoadClass, pr: Profile, res: float, ground: np.ndarray) -> list[tuple[int, np.ndarray]]:
    """The walls of one road after every corridor (`ground`: the final surface at wall_probes):
    those still holding at least 3/4 of the class's wall height (another road may have filled the
    step). Each: kind (+1 cut, -1 fill) and (m, 5) vertices: wall face x, y, top height, and the
    far edge x, y of the wall's top (a level cap over the step at the top height, back to the road
    edge for fill, out over the cut's step for a cut)."""
    if pr.wall is None:
        return []
    step = res / 4
    n = len(pr.pts)
    edge, inner, outer = _wall_dists(rc, res)
    g = _wall_ground(ground, n)
    d = g - pr.h[None, :]
    far = _wall_probe_dists(rc, res)[1]
    nl = _left_normals(pr.pts)
    gap, run = int(WALL_GAP_M / step), int(WALL_MIN_RUN_M / step)
    out = []
    for side in (0, 1):
        nrm = nl if side == 0 else -nl
        for sign in (1, -1):
            m = (pr.wall[:, side] == sign) & np.isfinite(d[side]) & (sign * d[side] >= 0.75 * rc.wall_height)
            m = _clean_runs(m, gap, run) & (pr.wall[:, side] == sign)
            idx = np.flatnonzero(np.diff(np.concatenate([[0], m.astype(np.int8), [0]])))
            for s, e in zip(idx[::2], idx[1::2]):
                k = np.unique(np.concatenate([np.arange(s, e, WALL_OUT_STEP), [e - 1]]))
                p, nn = pr.pts[k], nrm[k]
                if sign < 0:
                    face, back, top = p + nn * outer, p + nn * (inner - 1.0), pr.h[k] + 0.05
                else:
                    face, back, top = p + nn * edge, p + nn * far, g[side, k]
                out.append((sign, np.column_stack([face, top, back])))
    return out


def cut_under(cur: np.ndarray, locked: np.ndarray, grid: RegionGrid, pad: int, cuts: list[tuple[Profile, float]],
              abutments: list[tuple[np.ndarray, np.ndarray, float, float]], wall: float = 2.0) -> int:
    """Lowers the window's ground to the dips of roads passing under decks (Profile.dip; `cuts`:
    profile and half width of the flat zone each), after all corridors, which blend where
    corridors overlap and so could fill a dip near the upper road's abutments: within the flat
    zone to the profile, beyond it rising at `wall` (m per m, like an underpass's retaining walls)
    where no other road's corridor holds the ground (`locked`). Only ever lowers, and never below
    an abutment's height on the road leaving it (`abutments`: end point, outward direction, half
    width, height): a short deck's approach stays at its level, the cut ending in a wall under the
    deck's end. Returns the number of samples lowered."""
    res = grid.resolution
    rows, cols = cur.shape
    lowered = 0
    reach_beyond = 10.0
    for pr, half in cuts:
        sel = np.nonzero(pr.dip)[0]
        if not len(sel):
            continue
        # The dipped stretches, each with a point of margin either side.
        idx = np.unique(np.clip(np.concatenate([sel - 1, sel, sel + 1]), 0, len(pr.pts) - 1))
        p, h = pr.pts[idx], pr.h[idx]
        reach = half + 6.0 / wall
        x0, y0 = p.min(axis=0) - reach
        x1, y1 = p.max(axis=0) + reach
        i0 = max(0, int(math.floor((x0 - grid.origin_x) / res)) + pad)
        i1 = min(cols - 1, int(math.ceil((x1 - grid.origin_x) / res)) + pad)
        j0 = max(0, int(math.floor((grid.origin_y - y1) / res)) + pad)
        j1 = min(rows - 1, int(math.ceil((grid.origin_y - y0) / res)) + pad)
        if i1 < i0 or j1 < j0:
            continue
        ii, jj = np.meshgrid(np.arange(i0, i1 + 1), np.arange(j0, j1 + 1))
        ii, jj = ii.ravel(), jj.ravel()
        q = np.column_stack([grid.origin_x + (ii - pad) * res, grid.origin_y - (jj - pad) * res])
        d2 = ((q[:, None, :] - p[None, :, :]) ** 2).sum(axis=2)
        k = np.argmin(d2, axis=1)
        dist = np.sqrt(d2[np.arange(len(q)), k])
        target = h[k] + np.maximum(0.0, dist - half) * wall
        hit = (dist <= reach) & ((dist <= half) | (locked[jj, ii] < 0.5))
        for a, u, hw, ha in abutments:
            if abs(a[0] - (x0 + x1) / 2) > (x1 - x0) / 2 + reach_beyond + hw or abs(a[1] - (y0 + y1) / 2) > (y1 - y0) / 2 + reach_beyond + hw:
                continue
            along = (q - a) @ u
            lat = np.abs((q[:, 0] - a[0]) * u[1] - (q[:, 1] - a[1]) * u[0])
            zone = (along > -0.5 * res) & (along < reach_beyond) & (lat <= hw)
            target = np.where(zone, np.maximum(target, ha), target)
        rr, cc, tg = jj[hit], ii[hit], target[hit]
        before = cur[rr, cc].copy()
        np.minimum.at(cur, (rr, cc), tg)
        lowered += int((cur[rr, cc] < before - 0.05).sum())
    return lowered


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
            dk = pr.deck[s0 : s0 + CHUNK + 1] if pr.deck is not None else None
            dp = pr.dip[s0 : s0 + CHUNK + 1] if pr.dip is not None else None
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
                verge = dist - hw - rc.roadside
                if dk is not None:
                    verge[dk[k] & dk[k + 1]] = 1e6  # no verge under a bridge deck
                np.minimum.at(roadside, (jj, ii), verge.astype(roadside.dtype))
            if not rc.flatten:
                continue
            ph = h[k] * (1 - tk) + h[k + 1] * tk
            kk = kp[k] * (1 - tk) + kp[k + 1] * tk
            dev = np.abs(ph - cur[jj, ii])
            blend = np.minimum(np.maximum(rc.blend, rc.slope * dev), rc.blend + rc.slope * rc.max_change)
            if pr.wall is not None:
                # A retaining wall on this side: the corridor ends in a one-cell step (wall_lines).
                left = (ab[k, 0] * (sy - a[k, 1]) - ab[k, 1] * (sx - a[k, 0])) > 0
                wl = pr.wall[s0 : s0 + CHUNK + 1]
                on = np.where(left, (wl[k, 0] != 0) | (wl[k + 1, 0] != 0), (wl[k, 1] != 0) | (wl[k + 1, 1] != 0))
                blend = np.where(on, res, blend)
            if dp is not None:
                # Dipping under a deck: walls a cell wide (as an underpass's retaining walls), not
                # embankment slopes, which would dig into the upper road's approach beyond a deck
                # often little longer than the lower road is wide.
                blend = np.where(dp[k] | dp[k + 1], res, blend)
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


def write_root_roads(roads: list[Road], frame: RegionGrid, rx: int, ry: int, out_dir: Path, margin_m: float = 50.0,
                     spans: dict | None = None, out_step_m: float = 4.0, walls: dict | None = None) -> int:
    """Write the road file of root tile (rx, ry): every road whose bounding box overlaps the root
    tile grown by `margin_m` (whole lines; the game clips them per tile), and the bridge spans
    (demtiles/bridges.py) and retaining walls (wall_lines, by road) of those roads. Coordinates are
    relative to the frame origin. Returns
    the file size in bytes (0 = no roads, no file)."""
    size = frame.root_cells * frame.resolution
    x0 = frame.origin_x + rx * size - margin_m
    x1 = x0 + size + 2 * margin_m
    y1 = frame.origin_y - ry * size + margin_m
    y0 = y1 - size - 2 * margin_m
    names: list[str] = []
    name_index: dict[str, int] = {}
    items = []
    bridges = []
    wall_items = []

    def name_of(name: str) -> int:
        if not name:
            return -1
        if name not in name_index:
            name_index[name] = len(names)
            names.append(name)
        return name_index[name]

    for idx, r in enumerate(roads):
        if r.xy[:, 0].max() < x0 or r.xy[:, 0].min() > x1 or r.xy[:, 1].max() < y0 or r.xy[:, 1].min() > y1:
            continue
        q = np.rint(np.stack([(r.xy[:, 0] - frame.origin_x) * 10, (frame.origin_y - r.xy[:, 1]) * 10], axis=1)).astype(np.int64)
        keep = np.concatenate([[True], np.any(np.diff(q, axis=0) != 0, axis=1)])
        q = q[keep]
        if len(q) < 2:
            continue
        d = np.vstack([q[:1], np.diff(q, axis=0)])
        n = name_of(r.name)
        items.append({"id": idx, "c": r.cls, "n": n, "p": d.ravel().tolist()})
        for sp in (spans or {}).get(idx, []):
            bridges.append(_bridge_item(sp, frame, out_step_m, name_of))
        for kind, v in (walls or {}).get(idx, []):
            # Face x, z (dm), top (cm), cap's far edge x, z (dm), delta coded.
            q = np.rint(np.column_stack([(v[:, 0] - frame.origin_x) * 10, (frame.origin_y - v[:, 1]) * 10, v[:, 2] * 100,
                                         (v[:, 3] - frame.origin_x) * 10, (frame.origin_y - v[:, 4]) * 10])).astype(np.int64)
            wall_items.append({"r": idx, "k": int(kind), "p": np.vstack([q[:1], np.diff(q, axis=0)]).ravel().tolist()})
    if not items:
        return 0
    out = {"names": names, "roads": items}
    if bridges:
        out["bridges"] = bridges
    if wall_items:
        out["walls"] = wall_items
    data = gzip.compress(json.dumps(out, separators=(",", ":"), ensure_ascii=False).encode(), 9, mtime=0)
    path = out_dir / ROADS_PATH.format(x=rx, y=ry)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data)


def _bridge_item(sp, frame: RegionGrid, step: float, name_of) -> dict:
    """A span in a road file: road id, kind, material, deck width (dm), name, and deck centreline
    points every `step` m as x, z (decimetres from the frame origin) and height (centimetres),
    delta coded."""
    n = max(2, int(math.ceil((sp.s1 - sp.s0) / step)) + 1)
    s = np.linspace(sp.s0, sp.s1, n)
    x = np.interp(s, sp.s, sp.pts[:, 0])
    y = np.interp(s, sp.s, sp.pts[:, 1])
    h = np.interp(s, sp.s, sp.h)
    q = np.rint(np.stack([(x - frame.origin_x) * 10, (frame.origin_y - y) * 10, h * 100], axis=1)).astype(np.int64)
    d = np.vstack([q[:1], np.diff(q, axis=0)])
    item = {"r": sp.road, "k": sp.kind, "m": sp.material, "w": int(round(sp.width * 10)), "n": name_of(sp.name), "p": d.ravel().tolist()}
    # The structure (decks that touch, demtiles/bridges.py structures()): its id, the edge
    # stretches lying on another of its decks (side +1 left / -1 right, from, to in decimetres
    # from the span's start) and the ends lying on another deck (bit 1 start, bit 2 end).
    if getattr(sp, "group", -1) >= 0:
        item["g"] = int(sp.group)
    if getattr(sp, "open", None):
        item["o"] = [int(v) for side, a, b in sp.open for v in (side, round(a * 10), round(b * 10))]
    ends = (0 if sp.abut[0] else 1) | (0 if sp.abut[1] else 2) if hasattr(sp, "abut") else 0
    if ends:
        item["e"] = ends
    return item


def roads_manifest(cfg: RoadsConfig, downloaded: str, streets: StreetsConfig | None = None, streets_downloaded: str = "") -> dict:
    """The manifest's `roads` block (which root tiles have a road file is in the root list). The
    main source's credit is at the top level; `sources` lists every source (with the streets).
    `cfg.classes` holds every class, the streets' included."""
    classes = cfg.classes
    sources = [{"dataset": cfg.dataset, "attribution": cfg.attribution, "license": cfg.license, "licenseUrl": cfg.license_url,
                "url": cfg.url, "downloaded": downloaded}]
    if streets:
        sources.append({"dataset": streets.dataset, "attribution": streets.attribution, "license": streets.license,
                        "licenseUrl": streets.license_url, "url": streets.url, "downloaded": streets_downloaded})
    return {
        "sources": sources,
        "dataset": cfg.dataset,
        "attribution": cfg.attribution,
        "license": cfg.license,
        "licenseUrl": cfg.license_url,
        "url": cfg.url,
        "downloaded": downloaded,
        "path": ROADS_PATH,
        "units": "decimetres from the grid origin, x east, z south, delta coded",
        "classes": [{"name": c.name, "surface": c.surface, "width": c.width} for c in classes],
    }
