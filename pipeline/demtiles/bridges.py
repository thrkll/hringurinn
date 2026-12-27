"""Bridges: spans on the road lines, deck profiles, and the terrain under the decks.

ÍslandsDEM mostly contains the bridge decks: a road crosses a river on an earth dam, and where the
deck was filtered out (some long bridges, overpasses) the road dips into the gap. This module
turns bridges into real spans:

1. **Spans.** OpenStreetMap bridge ways (highway ways tagged bridge=*, from the Geofabrik extract)
   mark each bridge from abutment to abutment. A way belongs to a road line when nearly all of it
   lies within the road's half width + `match_m` of the line; the span is the stretch of the line
   it covers. Vegagerðin's bridge register (points with name, length, width and structure) adds
   the structure type and the deck width to the span it lies on; register bridges with no OSM
   way get a span of their length centred on their point. Footbridges, culverts and old bridges
   (SERLYSING G, R, X) are skipped.
2. **Deck profile.** A straight line between the abutments (the DEM just beyond each end), raised
   towards the DEM inside the span where the DEM holds the deck higher (a crest), at most `crest`
   × the distance to the nearer end. The road's corridor profile takes these heights on the span.
3. **The ground under the deck.** Before any corridor is applied, every sample under a span
   (across the deck and `side_margin_m` beyond each edge) is lowered to the line between the
   ground beside the deck on either side, so rivers run on under the bridge and a lower road
   passes beneath at its own level, and at least `clearance_m` below the deck mid-span (fading
   in from the abutments; samples within one grid cell of an end only come down to the deck). Samples are only ever lowered. After the corridors, each deck is
   tilted to meet the road surface just beyond both ends, and the ground under it is kept clear
   once more. Corridors are not applied on
   spans; the game draws the deck and makes it solid (src/terrain/bridges.ts).

Spans are written with the road lines (`bridges` in roads/{x}_{y}.bin): deck centreline points
every `out_step_m` with their heights.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from pyproj import CRS, Transformer

from .roads import Road, _densify, _fetch_layer

KINDS = ["girder", "slab", "arch", "suspension", "truss"]
MATERIALS = ["concrete", "steel", "timber"]


@dataclass
class BridgesConfig:
    dataset: str
    attribution: str
    license: str
    license_url: str
    url: str
    wfs_url: str
    crs: str
    page_size: int
    type_name: str
    osm_dataset: str
    osm_attribution: str
    osm_license: str
    osm_license_url: str
    osm_url: str
    extract: str
    highways: list[str]
    skip: list[str]
    structures: dict[str, str]
    materials: dict[str, str]
    min_length_m: float = 4.0
    register_min_length_m: float = 10.0
    match_m: float = 3.0
    match_share: float = 0.8
    match_drift_m: float = 1.5
    match_drift: float = 0.15
    register_match_m: float = 15.0
    side_margin_m: float = 4.0
    deck_edge_m: float = 1.0
    crest: float = 0.04
    width_slack_m: float = 4.0
    clearance_m: float = 1.5
    step_m: float = 2.0
    out_step_m: float = 4.0
    match_angle_deg: float = 30.0
    join_m: float = 0.5
    tunnel_max_m: float = 300.0
    tunnel_margin_m: float = 3.0
    underpass_merge_m: float = 10.0
    under_reach_m: float = 25.0
    underpass_clearance_m: float = 5.0
    underpass_grade: float = 0.08
    downloaded: str = ""
    osm_downloaded: str = ""


def load_bridges(path: str | Path) -> BridgesConfig:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    reg, osm = raw["register"], raw["osm"]
    for v in raw["structures"].values():
        if v not in KINDS:
            raise ValueError(f"Unknown bridge kind {v!r} in {path}")
    for v in raw["materials"].values():
        if v not in MATERIALS:
            raise ValueError(f"Unknown bridge material {v!r} in {path}")
    return BridgesConfig(
        dataset=reg["dataset"], attribution=reg["attribution"], license=reg["license"], license_url=reg["license_url"], url=reg["url"],
        wfs_url=reg["wfs"]["url"], crs=reg["wfs"]["crs"], page_size=int(reg["wfs"].get("page_size", 5000)), type_name=reg["type_name"],
        osm_dataset=osm["dataset"], osm_attribution=osm["attribution"], osm_license=osm["license"], osm_license_url=osm["license_url"],
        osm_url=osm["url"], extract=osm["extract"], highways=list(osm["highways"]), skip=list(reg.get("skip", [])),
        structures=raw["structures"], materials=raw["materials"],
        **{k: float(v) for k, v in raw.get("params", {}).items()},
    )


@dataclass
class Span:
    road: int
    """Index into the world's road list."""
    s0: float
    s1: float
    width: float
    """Deck width, parapet to parapet (m)."""
    kind: int
    material: int
    name: str
    pts: np.ndarray | None = None
    """(n, 2) deck centreline points every step_m from s0 to s1 (projected)."""
    s: np.ndarray | None = None
    """Arc length along the road at each point."""
    h: np.ndarray | None = None
    """Deck height at each point."""
    left: np.ndarray | None = None
    right: np.ndarray | None = None
    """Ground height beside the deck on the left and right of the road's direction."""
    layer: int = 1
    """OSM layer of the deck (0 for a road crossing an underpass); decks touch only on one layer."""
    group: int = -1
    """Index of the first span of the structure this deck belongs to (structures(): decks that
    touch, as at an interchange whose ramps join on the bridge)."""
    abut: tuple[bool, bool] = (True, True)
    """Whether the start and the end are abutments (False: the road runs on onto another deck of
    the structure, as a ramp joining on the bridge, so the end has no abutment wall and no height
    of its own)."""
    shared: bool = False
    """Whether the structure has several decks."""
    open: list[tuple[int, float, float]] | None = None
    """Edge stretches lying on another deck of the structure (no kerb or railing there): side
    (+1 left, -1 right of the road's direction), from, to (metres from s0)."""


# --- Sources -------------------------------------------------------------------------------------


def _osm_ways(cfg: BridgesConfig, crs, rect: tuple[float, float, float, float], cache_dir: Path,
              kind: str = "bridge") -> list[tuple[np.ndarray, dict, int]]:
    """Highway ways tagged `kind` (bridge or tunnel) in `rect` (projected), from the OSM extract
    (cached as JSON): geometry, tags and way id."""
    from . import osmpbf

    to_ll = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    to_dst = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    lon, lat = to_ll.transform([rect[0], rect[2], rect[0], rect[2]], [rect[1], rect[1], rect[3], rect[3]])
    bbox = (min(lon) - 0.01, min(lat) - 0.01, max(lon) + 0.01, max(lat) + 0.01)
    key = hashlib.sha1(repr((cfg.extract, [round(b, 3) for b in bbox], sorted(cfg.highways))).encode()).hexdigest()[:12]
    path = cache_dir / f"osm-{kind}s-{key}.json"
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
    else:
        pbf = osmpbf.extract(cfg.extract, cache_dir)
        hw = set(cfg.highways)
        ways = osmpbf.query(pbf, lambda t: t.get("highway") in hw and t.get(kind, "no") != "no", bbox)
        data = {"timestamp": osmpbf.timestamp(pbf), "ways": [{"id": w["id"], "tags": w["tags"], "geometry": w["geometry"]} for w in ways]}
        tmp = path.with_suffix(".part")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        tmp.replace(path)
    cfg.osm_downloaded = data["timestamp"]
    out = []
    for w in data["ways"]:
        x, y = to_dst.transform([p["lon"] for p in w["geometry"]], [p["lat"] for p in w["geometry"]])
        out.append((np.column_stack([x, y]), w["tags"], int(w["id"])))
    return out


def _register(cfg: BridgesConfig, crs, rect: tuple[float, float, float, float], cache_dir: Path) -> list[dict]:
    """Register bridges in `rect`: position (projected), length, width, kind, material, name."""
    import datetime

    src = CRS.from_user_input(cfg.crs)
    to_src = Transformer.from_crs(crs, src, always_xy=True)
    to_dst = Transformer.from_crs(src, crs, always_xy=True)
    sx, sy = to_src.transform([rect[0], rect[2], rect[0], rect[2]], [rect[1], rect[1], rect[3], rect[3]])
    bbox = (min(sx) - 500, min(sy) - 500, max(sx) + 500, max(sy) + 500)
    feats = _fetch_layer(SimpleNamespace(wfs_url=cfg.wfs_url, crs=cfg.crs, page_size=cfg.page_size), cfg.type_name, bbox, cache_dir)
    stamps = [p.stat().st_mtime for p in cache_dir.glob(f"roads-{cfg.type_name.replace(':', '_')}-*.json")]
    cfg.downloaded = datetime.date.fromtimestamp(min(stamps)).isoformat() if stamps else datetime.date.today().isoformat()
    out = []
    for f in feats:
        p = f.get("properties") or {}
        g = f.get("geometry") or {}
        if g.get("type") != "Point" or p.get("SERLYSING") in cfg.skip:
            continue
        x, y = to_dst.transform(*g["coordinates"][:2])
        width = p.get("HEILDARBREIDD") or 0
        if not width and p.get("AKBRAUTARBR"):
            width = p["AKBRAUTARBR"] + 2 * 0.5
        out.append({
            "x": x, "y": y, "length": float(p.get("LENGDBRUAR") or 0), "width": float(width),
            "kind": KINDS.index(cfg.structures.get(str(p.get("GERD_VIRKIS")), "girder")),
            "material": MATERIALS.index(cfg.materials.get(str(p.get("EFNI_VIRKIS")), "concrete")),
            "name": str(p.get("BRUARHEITI") or "").strip(),
        })
    return out


# --- Spans ---------------------------------------------------------------------------------------


def _project(xy: np.ndarray, cum: np.ndarray, pts: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Distance from each point to the polyline `xy`, the arc length of its projection, and the
    signed side (+ left of the direction of travel)."""
    a, b = xy[:-1], xy[1:]
    d = b - a
    l2 = np.maximum((d**2).sum(axis=1), 1e-12)
    t = ((pts[:, None, 0] - a[None, :, 0]) * d[None, :, 0] + (pts[:, None, 1] - a[None, :, 1]) * d[None, :, 1]) / l2[None, :]
    t = np.clip(t, 0.0, 1.0)
    qx = a[None, :, 0] + t * d[None, :, 0]
    qy = a[None, :, 1] + t * d[None, :, 1]
    dist2 = (pts[:, None, 0] - qx) ** 2 + (pts[:, None, 1] - qy) ** 2
    k = np.argmin(dist2, axis=1)
    i = np.arange(len(pts))
    s = cum[k] + t[i, k] * np.sqrt(l2[k])
    cross = d[k, 0] * (pts[:, 1] - a[k, 1]) - d[k, 1] * (pts[:, 0] - a[k, 0])
    return np.sqrt(dist2[i, k]), s, np.sign(cross)


def _along(xy: np.ndarray, cum: np.ndarray, s: np.ndarray) -> np.ndarray:
    """Points at arc lengths `s` on a polyline, carried on straight past its ends (a deck ending
    where its line ends, as at an interchange whose lines OSM splits at every junction: the
    ground beyond it lies on the road running on, not at the line's end)."""
    s = np.asarray(s, dtype=float)
    out = np.column_stack([np.interp(s, cum, xy[:, 0]), np.interp(s, cum, xy[:, 1])])
    for sel, a, b, base in ((s < 0, xy[0], xy[1], 0.0), (s > cum[-1], xy[-1], xy[-2], float(cum[-1]))):
        if sel.any():
            u = (a - b) / max(float(np.hypot(*(a - b))), 1e-9)
            out[sel] = a + np.abs(s[sel] - base)[:, None] * u
    return out


def _cum(xy: np.ndarray) -> np.ndarray:
    return np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])


def _layer(tags: dict, default: int) -> int:
    try:
        return int(round(float(str(tags.get("layer", default)).split(";")[0])))
    except ValueError:
        return default


def _cross(a: np.ndarray, b: np.ndarray) -> list[tuple[float, float, float]]:
    """Where polyline `a` crosses polyline `b`: arc length along a, along b, and the sine of the
    angle between them."""
    p, r = a[:-1], np.diff(a, axis=0)
    q, t = b[:-1], np.diff(b, axis=0)
    den = r[:, None, 0] * t[None, :, 1] - r[:, None, 1] * t[None, :, 0]
    qp = q[None, :, :] - p[:, None, :]
    with np.errstate(divide="ignore", invalid="ignore"):
        u = (qp[..., 0] * t[None, :, 1] - qp[..., 1] * t[None, :, 0]) / den
        v = (qp[..., 0] * r[:, None, 1] - qp[..., 1] * r[:, None, 0]) / den
    hit = (np.abs(den) > 1e-12) & (u >= 0) & (u <= 1) & (v >= 0) & (v <= 1)
    ca, cb = _cum(a), _cum(b)
    la, lb = np.hypot(r[:, 0], r[:, 1]), np.hypot(t[:, 0], t[:, 1])
    out = []
    for i, j in zip(*np.nonzero(hit)):
        sin = abs(float(den[i, j])) / max(float(la[i] * lb[j]), 1e-12)
        out.append((float(ca[i] + u[i, j] * la[i]), float(cb[j] + v[i, j] * lb[j]), sin))
    return out


def find_spans(roads: list[Road], widths: list[float], cfg: BridgesConfig, crs, rect: tuple[float, float, float, float], cache_dir: Path) -> list[Span]:
    """The bridge spans on `roads` (widths: driven width per class)."""
    from scipy.spatial import cKDTree

    ways = _osm_ways(cfg, crs, rect, cache_dir)
    register = _register(cfg, crs, rect, cache_dir)
    dense, owner = [], []
    cums = [_cum(r.xy) for r in roads]
    for i, r in enumerate(roads):
        p, _ = _densify(r.xy, 2.0)
        dense.append(p)
        owner.append(np.full(len(p), i))
    tree = cKDTree(np.concatenate(dense))
    owners = np.concatenate(owner)
    reach = max(widths) / 2 + cfg.match_m

    # A street line knows the OSM ways it was made of: a bridge way belongs to its own line(s).
    # Other lines (Vegagerðin's, or a street whose bridge stretch the dedupe cut) match by place
    # and direction, so a short bridge way crossing over a road is never taken for a piece of it.
    by_osm: dict[str, list[int]] = {}
    for i, r in enumerate(roads):
        for rid in r.ids:
            if rid.startswith("osm:"):
                by_osm.setdefault(rid, []).append(i)
    cos_match = math.cos(math.radians(cfg.match_angle_deg))

    def tangent(ri: int, s: np.ndarray) -> np.ndarray:
        cum, xy = cums[ri], roads[ri].xy
        a, b = np.clip(s - 1.0, 0, cum[-1]), np.clip(s + 1.0, 0, cum[-1])
        d = np.column_stack([np.interp(b, cum, xy[:, 0]) - np.interp(a, cum, xy[:, 0]), np.interp(b, cum, xy[:, 1]) - np.interp(a, cum, xy[:, 1])])
        return d / np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-9)[:, None]

    found: dict[int, list[list[float]]] = {}  # road → [s0, s1, layer] ranges
    by_id = 0
    for xy, tags, wid in ways:
        if len(xy) < 2 or xy[:, 0].max() < rect[0] or xy[:, 0].min() > rect[2] or xy[:, 1].max() < rect[1] or xy[:, 1].min() > rect[3]:
            continue
        layer = _layer(tags, 1)
        pts, _ = _densify(xy, 2.0)
        wdir = np.gradient(pts, axis=0)
        wdir /= np.maximum(np.hypot(wdir[:, 0], wdir[:, 1]), 1e-9)[:, None]
        own = by_osm.get(f"osm:{wid}")
        if own:
            by_id += 1
            cand = own
        else:
            cand = set()
            for hits in tree.query_ball_point(pts, reach):
                cand.update(int(owners[h]) for h in hits)
        for ri in cand:
            r = roads[ri]
            dist, s, side = _project(r.xy, cums[ri], pts)
            ok = dist <= widths[r.cls] / 2 + cfg.match_m
            if own:
                # Its own line, perhaps one of several parts: the stretch it covers.
                if not ok.any():
                    continue
            else:
                ok &= np.abs((tangent(ri, s) * wdir).sum(axis=1)) >= cos_match
                if ok.mean() < cfg.match_share:
                    continue
                # A way along the line keeps its offset from it; one drifting off (a slip road's
                # bridge leaving over a road that passes under it) is another road's.
                off = (dist * side)[ok]
                if float(off.max() - off.min()) > cfg.match_drift_m + cfg.match_drift * float(s[ok].max() - s[ok].min()):
                    continue
            s0, s1 = float(s[ok].min()), float(s[ok].max())
            if s1 - s0 >= cfg.min_length_m or (own and s1 - s0 >= 0.5):
                found.setdefault(ri, []).append([s0, s1, layer])

    mapped = {k: [list(g) for g in v] for k, v in found.items()}  # the bridges as OSM maps them

    # Underpasses: OSM often maps a short underpass as the lower road's tunnel (layer -1) rather
    # than the upper road's bridge. The lower road is kept (osm-streets.json keep_tunnels_m); each
    # road crossing over it gets a deck across the lower road's width.
    tunnels = [t for t in _osm_ways(cfg, crs, rect, cache_dir, "tunnel")
               if t[1].get("tunnel") == "yes" and t[1].get("highway") != "service" and _layer(t[1], -1) < 0 and len(t[0]) >= 2
               and float(np.hypot(*np.diff(t[0], axis=0).T).sum()) <= cfg.tunnel_max_m]
    under = 0
    for xy, tags, wid in tunnels:
        own = set(by_osm.get(f"osm:{wid}", []))
        half_t = max((widths[roads[i].cls] / 2 for i in own), default=4.0)
        pts, _ = _densify(xy, 2.0)
        cand = set()
        for hits in tree.query_ball_point(pts, reach):
            cand.update(int(owners[h]) for h in hits)
        tl = float(np.hypot(*np.diff(xy, axis=0).T).sum())
        for ri in cand - own:
            r = roads[ri]
            for sa, sb, sin in _cross(r.xy, xy):
                if sb < 1.0 or sb > tl - 1.0 or sa < 1.0 or sa > cums[ri][-1] - 1.0:
                    continue  # at the portals, or the upper road's own end
                if roads[ri].name and roads[ri].name == tags.get("name") and sin < 0.5:
                    continue  # the same road running on beside its tunnel
                L = (half_t + cfg.tunnel_margin_m) / max(sin, 0.3)
                found.setdefault(ri, []).append([max(0.0, sa - L), min(float(cums[ri][-1]), sa + L), 0])
                under += 1

    # Decks with a road passing under them reach at least `under_reach_m` beyond its edges: the
    # terrain grid is coarse (10 m), and the lower road's dip and the upper road's approach must
    # lie on different samples, or the approach sinks into the dip at the deck's end.
    extended = 0
    spill: list[tuple[int, np.ndarray, np.ndarray, float, int]] = []  # road, end point, outward, length, layer
    for ri, ranges in found.items():
        xy = roads[ri].xy
        for rg in ranges:
            lo, hi = max(0.0, rg[0] - 30.0), min(float(cums[ri][-1]), rg[1] + 30.0)
            seg = np.column_stack([np.interp(np.linspace(lo, hi, max(2, int((hi - lo) / 2.0) + 1)), cums[ri], xy[:, k]) for k in (0, 1)])
            cand = set()
            for hits in tree.query_ball_point(seg, 2.0):
                cand.update(int(owners[h]) for h in hits)
            # Crossings under the deck as mapped, not under its lengthened part (which would chain
            # on over a road crossing at grade beyond it).
            r0, r1 = rg[0], rg[1]
            for rj in cand - {ri}:
                for sa, sb, sin in _cross(xy, roads[rj].xy):
                    if not (r0 + 0.5 <= sa <= r1 - 0.5) or sb < 1.0 or sb > cums[rj][-1] - 1.0:
                        continue  # not under this deck, or a road ending at this one (a junction)
                    if any(o[0] - 1.0 <= sb <= o[1] + 1.0 for o in found.get(rj, [])):
                        continue  # on a deck of its own there
                    need = min((widths[roads[rj].cls] / 2 + cfg.under_reach_m) / max(sin, 0.3), 60.0)
                    a, b = max(0.0, sa - need), min(float(cums[ri][-1]), sa + need)
                    if a < rg[0] - 0.5 or b > rg[1] + 0.5:
                        extended += 1
                        rg[0], rg[1] = min(rg[0], a), max(rg[1], b)
                    # Past an end of the line (OSM splits an interchange at every node): on along
                    # the line running straight on from there.
                    for over, end, nxt in ((need - sa, 0, 1), (sa + need - float(cums[ri][-1]), -1, -2)):
                        if over > 0.5:
                            spill.append((ri, xy[end], xy[end] - xy[nxt], over, rg[2]))
    for ri, at, out, over, lay in spill:
        out = out / max(float(np.hypot(*out)), 1e-9)
        for rj in {int(owners[h]) for h in tree.query_ball_point(at, 1.0)} - {ri}:
            xj = roads[rj].xy
            for end, nxt in ((0, 1), (-1, -2)):
                d = xj[nxt] - xj[end]
                if np.hypot(*(xj[end] - at)) > 1.0 or float(d @ out) < math.cos(math.radians(45)) * float(np.hypot(*d)):
                    continue
                L = float(cums[rj][-1])
                found.setdefault(rj, []).append([0.0, min(over, L), lay] if end == 0 else [max(0.0, L - over), L, lay])
                extended += 1

    # Road ends (junction nodes) with the direction leading away from the node: slip roads leaving
    # decks, and deck ends pulled back from junctions below.
    ends_xy = np.array([r.xy[e] for r in roads for e in (0, -1)])
    ends_dir = np.array([r.xy[n] - r.xy[e] for r in roads for e, n in ((0, 1), (-1, -2))], dtype=float)
    ends_dir /= np.maximum(np.hypot(ends_dir[:, 0], ends_dir[:, 1]), 1e-9)[:, None]
    ends_tree = cKDTree(ends_xy)

    # A slip road leaving a deck (or joining it) part-way along: OSM often draws the slip road's own
    # bridge into the main road's way, so its line starts on the deck with nothing to carry it.
    # Its line would drop to the ground under the deck (cut down for the road passing under) and
    # climb back beside the deck's edge. It gets a deck as far as the main road's runs on in its
    # direction, which ends where the main deck's does, on the same embankment. Only an end on the
    # main road's line or one joining nothing: a road ending at a junction below is not a slip road.
    branched = 0
    for ri, ranges in [(k, [list(v) for v in vs]) for k, vs in found.items()]:
        r = roads[ri]
        hw = widths[r.cls] / 2 + cfg.deck_edge_m
        for a, b, lay in ranges:
            if b - a < 3.0:
                continue
            ss = np.linspace(a + 1.0, b - 1.0, max(2, int((b - a) / 2.0)))
            pts = np.column_stack([np.interp(ss, cums[ri], r.xy[:, 0]), np.interp(ss, cums[ri], r.xy[:, 1])])
            for h in sorted({h for hs in ends_tree.query_ball_point(pts, hw) for h in hs}):
                rj, end = h // 2, (0 if h % 2 == 0 else -1)
                if rj == ri:
                    continue
                xj, L = roads[rj].xy, float(cums[rj][-1])
                d_on, s_on, _ = _project(r.xy, cums[ri], xj[end][None, :])
                sj, sj_end = float(s_on[0]), (0.0 if end == 0 else L)
                if float(d_on[0]) > hw or not (a - 1.0 <= sj <= b + 1.0):
                    continue
                at_end = not (a + 1.0 < sj < b - 1.0)
                if any(o[0] - 1.0 <= sj_end <= o[1] + 1.0 for o in found.get(rj, [])):
                    continue  # on a deck of its own
                if float(d_on[0]) > 1.0 and any(int(owners[q]) not in (ri, rj) for q in tree.query_ball_point(xj[end], 1.5)):
                    # Meets another road there: one below, unless its last metres run along
                    # inside the deck's footprint (the same slip road drawn twice).
                    ts = np.arange(0.0, 10.5, 1.0)
                    q = np.column_stack([np.interp(ts if end == 0 else L - ts, cums[rj], xj[:, k]) for k in (0, 1)])
                    if L < 10.0 or not (_project(r.xy, cums[ri], q)[0] <= hw).all():
                        continue
                far = min(6.0, L)
                q = np.array([np.interp(far if end == 0 else L - far, cums[rj], xj[:, k]) for k in (0, 1)]) - xj[end]
                c = float(q @ tangent(ri, np.array([sj]))[0]) / max(float(np.hypot(*q)), 1e-9)
                if abs(c) < math.cos(math.radians(40)):
                    continue  # a side road, not a slip road
                over = (b - sj) if c > 0 else (sj - a)
                if over < cfg.min_length_m:
                    continue
                over = min(over / max(abs(c), 0.5), L)
                if at_end:
                    # Merging where the deck ends (beside a short piece spilled onto the main line):
                    # on a deck only while it lies within the main deck's footprint.
                    ts = np.arange(0.0, over + 0.5, 1.0)
                    q = np.column_stack([np.interp(ts if end == 0 else L - ts, cums[rj], xj[:, k]) for k in (0, 1)])
                    inside = _project(r.xy, cums[ri], q)[0] <= hw + 1.0
                    over = float(ts[np.argmin(inside)] if not inside.all() else ts[-1])
                    if over < cfg.min_length_m:
                        continue
                found.setdefault(rj, []).append([0.0, over, lay] if end == 0 else [L - over, L, lay])
                branched += 1

    trimmed = 0

    def bridged_node(ri: int, sj: float) -> bool:
        """Whether arc length sj is an end of road ri, on its bridge as mapped, where another road
        whose bridge as mapped reaches the node starts or ends (OSM splits a bridge at every node)."""
        L = float(cums[ri][-1])
        if 0.5 < sj < L - 0.5 or not any(o[0] - 0.5 <= sj <= o[1] + 0.5 for o in mapped.get(ri, [])):
            return False
        for h in ends_tree.query_ball_point(roads[ri].xy[0 if sj <= 0.5 else -1], 1.0):
            rk = h // 2
            sk = 0.0 if h % 2 == 0 else float(cums[rk][-1])
            if rk != ri and any(o[0] - 0.5 <= sk <= o[1] + 0.5 for o in mapped.get(rk, [])):
                return True
        return False

    spans: list[Span] = []
    for ri, ranges in found.items():
        ranges.sort()
        merged = [list(ranges[0])]
        for a, b, lay in ranges[1:]:
            # Underpass decks a median apart (the lower road's two carriageways) make one deck.
            if a <= merged[-1][1] + (cfg.underpass_merge_m if lay == 0 or merged[-1][2] == 0 else 2.0):
                merged[-1][1] = max(merged[-1][1], b)
                merged[-1][2] = max(merged[-1][2], lay)
            else:
                merged.append([a, b, lay])
        r = roads[ri]
        half = widths[r.cls] / 2 + cfg.deck_edge_m
        # A side road joining near a deck's end, on it or just beyond (OSM splits a bridge way at
        # the junction, and lengthening carries a deck to its line's end) would end inside, or
        # brush, the deck's footprint, its last metres on ground carved under the deck, and meet
        # the deck's edge as a wall: the deck ends short of the junction, which lies on the ground
        # held beyond the abutment.
        line = _densify(r.xy, 1.0)[0]
        joins: list[tuple[float, float, int]] = []  # arc length on this line, sine of the angle, side road
        for h in sorted({h for hs in ends_tree.query_ball_point(line, 1.0) for h in hs}):
            rj = h // 2
            if rj == ri:
                continue
            _, sj, _ = _project(r.xy, cums[ri], ends_xy[h : h + 1])
            sj = float(sj[0])
            tg = tangent(ri, np.array([sj]))[0]
            sj_end = 0.0 if h % 2 == 0 else float(cums[rj][-1])
            if any(o[0] - 1.0 <= sj_end <= o[1] + 1.0 for o in found.get(rj, [])):
                continue  # a ramp joining on the bridge: a deck of its own there
            joins.append((sj, abs(float(tg[0] * ends_dir[h, 1] - tg[1] * ends_dir[h, 0])), rj))
        # This line ending on another that runs through the node (a roundabout's ring).
        for e, sj in ((0, 0.0), (-1, float(cums[ri][-1]))):
            for rj in {int(owners[h]) for h in tree.query_ball_point(r.xy[e], 2.0)} - {ri}:  # points 2 m apart
                xj = roads[rj].xy
                if min(np.hypot(*(xj[0] - r.xy[e])), np.hypot(*(xj[-1] - r.xy[e]))) <= 1.0:
                    continue  # ends there too: found above
                d_on, s_on, _ = _project(xj, cums[rj], r.xy[e][None, :])
                if float(d_on[0]) > 1.0:
                    continue
                if any(o[0] - 1.0 <= float(s_on[0]) <= o[1] + 1.0 for o in found.get(rj, [])):
                    continue
                # Never the line running on, however shallow the angle (a carriageway merging
                # into a roundabout's ring).
                tg, tj = tangent(ri, np.array([sj]))[0], tangent(rj, s_on)[0]
                joins.append((sj, max(0.5, abs(float(tg[0] * tj[1] - tg[1] * tj[0]))), rj))
        for sj, sin, rj in joins:
            if sin < 0.5:
                continue  # the road running on, not a side road
            if any(o[0] + 0.5 < sj < o[1] - 0.5 for o in mapped.get(ri, [])) or bridged_node(ri, sj):
                continue  # on the bridge as mapped: a road passing under it, not a junction
            cos = math.sqrt(max(0.0, 1.0 - sin * sin))
            clear = min(15.0, (widths[roads[rj].cls] / 2 + 1.0) / sin + half * cos / sin + 1.0)
            for m in merged:
                # A deck left shorter than min_length_m (a piece spilled onto the line running on
                # from a junction) goes: the length check below drops it.
                if m[0] - clear < sj < m[0] + clear:
                    m[0] = min(sj + clear, m[1])
                    trimmed += 1
                elif m[1] - clear < sj < m[1] + clear:
                    m[1] = max(sj - clear, m[0])
                    trimmed += 1
        for a, b, lay in merged:
            if b - a >= cfg.min_length_m:
                # An underpass (layer 0) is a slab or frame: a girder's depth would hang into the gap.
                spans.append(Span(ri, a, b, widths[r.cls] + 2 * cfg.deck_edge_m, KINDS.index("slab") if lay == 0 else 0, 0, r.name, layer=int(lay)))

    # Register attributes; register bridges without an OSM way get a span of their own.
    by_road: dict[int, list[Span]] = {}
    for sp in spans:
        by_road.setdefault(sp.road, []).append(sp)
    used = 0
    fallback = 0
    for b in register:
        pt = np.array([[b["x"], b["y"]]])
        best_span = None  # (score, span)
        best_road = None  # (distance, road index, s)
        for ri in {int(owners[h]) for h in tree.query_ball_point(pt[0], reach + cfg.register_match_m)}:
            r = roads[ri]
            dist, s, _ = _project(r.xy, cums[ri], pt)
            dist0, s0 = float(dist[0]), float(s[0])
            if dist0 > widths[r.cls] / 2 + cfg.register_match_m:
                continue
            for sp in by_road.get(ri, []):
                gap = max(sp.s0 - s0, s0 - sp.s1, 0.0)
                if gap <= 20.0 and (best_span is None or dist0 + gap < best_span[0]):
                    best_span = (dist0 + gap, sp)
            if dist0 <= widths[r.cls] / 2 + 5.0 and (best_road is None or dist0 < best_road[0]):
                best_road = (dist0, ri, s0)
        if best_span is not None:
            sp = best_span[1]
        elif best_road is not None and b["length"] >= cfg.register_min_length_m:
            _, ri, sc = best_road
            s0, s1 = max(0.0, sc - b["length"] / 2), min(float(cums[ri][-1]), sc + b["length"] / 2)
            if s1 - s0 < cfg.min_length_m:
                continue
            sp = Span(ri, s0, s1, widths[roads[ri].cls] + 2 * cfg.deck_edge_m, 0, 0, roads[ri].name)
            spans.append(sp)
            by_road.setdefault(ri, []).append(sp)
            fallback += 1
        else:
            continue
        sp.kind, sp.material = b["kind"], b["material"]
        if b["name"]:
            sp.name = b["name"]
        if b["width"] >= 2.5:
            # Some register widths count a footway or a twin deck: keep near the road's width.
            sp.width = min(b["width"], sp.width + cfg.width_slack_m)
        used += 1
    print(f"  bridges: {len(ways)} OSM bridge ways ({by_id} on their own street line), {len(register)} register bridges ({used} matched, "
          f"{fallback} without an OSM way), {under} decks over {len(tunnels)} underpasses, {extended} lengthened over a road, {branched} onto slip roads, {trimmed} ends pulled back from a junction; {len(spans)} spans, {sum(sp.s1 - sp.s0 for sp in spans) / 1000:.1f} km")
    for sp in spans:
        r = roads[sp.road]
        sp.s = np.linspace(sp.s0, sp.s1, max(2, int(math.ceil((sp.s1 - sp.s0) / cfg.step_m)) + 1))
        cum = cums[sp.road]
        sp.pts = np.column_stack([np.interp(sp.s, cum, r.xy[:, 0]), np.interp(sp.s, cum, r.xy[:, 1])])
    return spans


def _normals(sp: Span) -> np.ndarray:
    d = np.gradient(sp.pts, axis=0)
    d /= np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-9)[:, None]
    return np.column_stack([-d[:, 1], d[:, 0]])  # left of the direction of travel (y north)


def span_samples(spans: list[Span], roads: list[Road], cfg: BridgesConfig) -> list[np.ndarray]:
    """Points to sample on the uncarved surface for deck_profiles (one array per span)."""
    out = []
    for sp in spans:
        r = roads[sp.road]
        cum = _cum(r.xy)
        ep = _along(r.xy, cum, np.concatenate([sp.s0 - np.linspace(1, 8, 4), sp.s1 + np.linspace(1, 8, 4)]))
        nrm = _normals(sp)
        d = sp.width / 2 + cfg.side_margin_m
        side = [sp.pts + nrm * sgn * (d + extra) for sgn in (1, -1) for extra in (0.0, 4.0, 8.0)]
        out.append(np.vstack([sp.pts, ep, *side]))
    return out


def _on_deck(sp: Span, pts: np.ndarray, inset: float = 0.05, ends: bool = False) -> tuple[np.ndarray, np.ndarray]:
    """Whether each point lies on span `sp`'s deck (within its half width less `inset`, between
    its ends; with `ends`, also within 1 m of an end of its centreline, where two decks meet end to
    end), and its distance from the deck's centreline."""
    dist, s, _ = _project(sp.pts, sp.s - sp.s0, pts)
    length = sp.s1 - sp.s0
    on = (dist <= sp.width / 2 - inset) & (s > 1e-6) & (s < length - 1e-6)
    if ends:
        on |= dist <= 1.0
    return on, dist


def structures(spans: list[Span], cfg: BridgesConfig, lines: list[tuple[np.ndarray, float]] | None = None) -> int:
    """Groups decks that touch on one layer into structures (an interchange whose ramps join on
    the bridge, a ramp splitting off a bridge, carriageways sharing a deck): sets each span's
    `group`, which of its ends are abutments (`abut`: an end lying on another deck of the
    structure is not), and the stretches of its edges lying on another deck, or on the carriageway
    of another deck's road running alongside beyond that deck (`lines`: each road's line and half
    width; two carriageways closer than their decks are wide, one deck running on past the other)
    (`open`: no kerb or railing there). Returns the number of structures with more than one deck."""
    from scipy.spatial import cKDTree

    if not spans:
        return 0
    allpts = np.concatenate([sp.pts for sp in spans])
    owner = np.concatenate([np.full(len(sp.pts), i) for i, sp in enumerate(spans)])
    tree = cKDTree(allpts)
    reach = max(sp.width for sp in spans) / 2
    parent = list(range(len(spans)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i, sp in enumerate(spans):
        for k, hits in enumerate(tree.query_ball_point(sp.pts, sp.width / 2 + reach + cfg.join_m)):
            for h in hits:
                j = int(owner[h])
                if j == i or spans[j].layer != sp.layer or find(i) == find(j):
                    continue
                if np.hypot(*(sp.pts[k] - allpts[h])) <= (sp.width + spans[j].width) / 2 + cfg.join_m:
                    parent[find(i)] = find(j)
    members: dict[int, list[int]] = {}
    for i in range(len(spans)):
        members.setdefault(find(i), []).append(i)
    multi = 0
    for group in members.values():
        first = min(group)
        for i in group:
            spans[i].group = first
            spans[i].shared = len(group) > 1
            spans[i].abut = (True, True)
            spans[i].open = []
        if len(group) < 2:
            continue
        multi += 1
        for i in group:
            sp = spans[i]
            others = [spans[j] for j in group if j != i]
            # An end is an abutment unless the road runs on onto another deck of the structure:
            # look 1.5 m beyond it along the deck's own direction, and 4 m further (decks of two
            # carriageways side by side, overlapping, that end together both have abutments).
            t0 = sp.pts[1] - sp.pts[0]
            t1 = sp.pts[-1] - sp.pts[-2]
            u0, u1 = t0 / max(np.hypot(*t0), 1e-9), t1 / max(np.hypot(*t1), 1e-9)
            on_end = np.ones(2, dtype=bool)
            for dist in (1.5, 5.5):
                beyond = np.array([sp.pts[0] - u0 * dist, sp.pts[-1] + u1 * dist])
                on = np.zeros(2, dtype=bool)
                for o in others:
                    on |= _on_deck(o, beyond, inset=-0.25)[0]
                on_end &= on
            sp.abut = (not bool(on_end[0]), not bool(on_end[1]))
            nrm = _normals(sp)
            for side in (1, -1):
                edge = sp.pts + nrm * side * (sp.width / 2 - 0.25)
                inside = np.zeros(len(edge), dtype=bool)
                for o in others:
                    inside |= _on_deck(o, edge)[0]
                    if lines is not None and o.road != sp.road:
                        xy, hw = lines[o.road]
                        d, s_o, _ = _project(xy, _cum(xy), edge)
                        # Alongside (not a road crossing under the deck): the edge's direction
                        # parallel to the other road's within 30 degrees.
                        cum_o = _cum(xy)
                        a, b = np.clip(s_o - 1.0, 0, cum_o[-1]), np.clip(s_o + 1.0, 0, cum_o[-1])
                        t = np.column_stack([np.interp(b, cum_o, xy[:, 0]) - np.interp(a, cum_o, xy[:, 0]), np.interp(b, cum_o, xy[:, 1]) - np.interp(a, cum_o, xy[:, 1])])
                        t /= np.maximum(np.hypot(t[:, 0], t[:, 1]), 1e-9)[:, None]
                        tn = np.column_stack([nrm[:, 1], -nrm[:, 0]])
                        inside |= (d < hw) & (np.abs((t * tn).sum(axis=1)) > math.cos(math.radians(30)))
                # Runs of edge points on another deck, widened by half a step either way.
                k = 0
                rel = sp.s - sp.s0
                while k < len(inside):
                    if not inside[k]:
                        k += 1
                        continue
                    e = k
                    while e + 1 < len(inside) and inside[e + 1]:
                        e += 1
                    lo = rel[k] - (cfg.step_m / 2 if k > 0 else 1.0)
                    hi = rel[e] + (cfg.step_m / 2 if e < len(inside) - 1 else 1.0)
                    sp.open.append((side, max(-1.0, lo), min(rel[-1] + 1.0, hi)))
                    k = e + 1
    return multi


def _laplacian(spans: list[Span], group: list[int]):
    """The weighted graph over the deck points of one structure: neighbours along each deck, and
    each point lying on another deck tied to that deck's nearest point. Returns (offsets, L)
    with L the sparse graph Laplacian."""
    from scipy.sparse import coo_matrix

    offs = np.cumsum([0] + [len(spans[i].pts) for i in group])
    rows, cols, wts = [], [], []
    for gi, i in enumerate(group):
        sp = spans[i]
        n = len(sp.pts)
        ds = np.maximum(np.diff(sp.s), 1e-3)
        a = offs[gi] + np.arange(n - 1)
        rows += [a, a + 1]
        cols += [a + 1, a]
        wts += [1.0 / ds, 1.0 / ds]
        for gj, j in enumerate(group):
            if gj == gi:
                continue
            o = spans[j]
            on, _ = _on_deck(o, sp.pts, inset=-0.5, ends=True)
            if not on.any():
                continue
            _, so, _ = _project(o.pts, o.s - o.s0, sp.pts[on])
            near = np.clip(np.rint(np.interp(so, o.s - o.s0, np.arange(len(o.pts)))).astype(int), 0, len(o.pts) - 1)
            src = offs[gi] + np.nonzero(on)[0]
            dst = offs[gj] + near
            rows += [src, dst]
            cols += [dst, src]
            wts += [np.ones(len(src)), np.ones(len(src))]
    r, c, w = np.concatenate(rows), np.concatenate(cols), np.concatenate(wts)
    N = int(offs[-1])
    W = coo_matrix((w, (r, c)), shape=(N, N)).tocsr()
    deg = np.asarray(W.sum(axis=1)).ravel()
    from scipy.sparse import diags

    return offs, (diags(deg) - W).tocsr()


def _harmonic(L, fixed: np.ndarray, values: np.ndarray) -> np.ndarray:
    """Values on every node of graph Laplacian L: `values` at the `fixed` nodes, and in between the
    harmonic interpolation (each free node the weighted mean of its neighbours; on a single chain
    of points, linear in arc length)."""
    from scipy.sparse.linalg import spsolve

    N = L.shape[0]
    out = np.zeros(N)
    out[fixed] = values
    free = np.setdiff1d(np.arange(N), fixed)
    if len(free):
        A = L[free][:, free]
        rhs = -L[free][:, fixed] @ values
        out[free] = np.atleast_1d(spsolve(A.tocsc(), rhs))
    return out


def _groups(spans: list[Span]) -> list[list[int]]:
    g: dict[int, list[int]] = {}
    for i, sp in enumerate(spans):
        g.setdefault(sp.group, []).append(i)
    return list(g.values())


def deck_profiles(spans: list[Span], samples: list[np.ndarray], cfg: BridgesConfig, lines: list[tuple[np.ndarray, float]] | None = None) -> None:
    """Deck heights and the ground beside each span, from the uncarved surface sampled at
    span_samples' points. The decks of one structure (structures()) are solved together: heights
    are fixed at its abutments (the DEM just beyond each) and interpolated harmonically over all
    its decks, so a ramp joining on the bridge meets the deck at the deck's height, and no end
    lying on the bridge takes the height of the road below."""
    print(f"  bridges: {structures(spans, cfg, lines)} structures of several decks (interchanges, ramps on bridges)")
    abut_h: list[tuple[float, float]] = []
    smooth_h: list[np.ndarray] = []
    for sp, h in zip(spans, samples):
        n = len(sp.pts)
        deck, ends, side = h[:n], h[n : n + 8], h[n + 8 :].reshape(6, n)
        abut_h.append((float(np.median(ends[:4])), float(np.median(ends[4:]))))
        k = 2
        padded = np.concatenate([np.full(k, deck[0]), deck, np.full(k, deck[-1])])
        smooth_h.append(np.median(np.lib.stride_tricks.sliding_window_view(padded, 2 * k + 1), axis=1))
        sp.left = side[:3].min(axis=0)
        sp.right = side[3:].min(axis=0)
    for group in _groups(spans):
        offs, L = _laplacian(spans, group)
        fixed, vals, fixed_pts, ends = [], [], [], []
        for gi, i in enumerate(group):
            sp = spans[i]
            for e, node in ((0, offs[gi]), (1, offs[gi + 1] - 1)):
                if sp.abut[e]:
                    fixed.append(int(node))
                    vals.append(abut_h[i][e])
                    fixed_pts.append(sp.pts[0 if e == 0 else -1])
                    ends.append((i, e))
        if len(group) > 1 and ends:
            vals = _tie(spans, ends, vals)
        if not fixed:  # no abutment found: each deck from its own ends
            for gi, i in enumerate(group):
                fixed += [int(offs[gi]), int(offs[gi + 1] - 1)]
                vals += list(abut_h[i])
                fixed_pts += [spans[i].pts[0], spans[i].pts[-1]]
        fixed_a = np.array(fixed)
        order = np.unique(fixed_a, return_index=True)[1]
        lin = _harmonic(L, fixed_a[order], np.array(vals)[order])
        fp = np.array(fixed_pts)
        for gi, i in enumerate(group):
            sp = spans[i]
            base = lin[offs[gi]:offs[gi + 1]]
            # A crest where the DEM holds the deck higher, at most `crest` × the distance to the
            # nearest abutment.
            near = np.min(np.hypot(sp.pts[:, None, 0] - fp[None, :, 0], sp.pts[:, None, 1] - fp[None, :, 1]), axis=1)
            sp.h = base + np.clip(smooth_h[i] - base, 0.0, cfg.crest * near)


def _tie(spans: list[Span], ends: list[tuple[int, int]], vals: list[float]) -> list[float]:
    """Abutments of one structure lying side by side (a ramp leaving the carriageway on the bridge,
    two carriageways on one deck: within their half widths + 1 m) share the mean of their values,
    so the decks meet level along their open edges instead of in a step."""
    pts = [spans[i].pts[-e] for i, e in ends]
    half = [spans[i].width / 2 for i, _ in ends]
    n = len(ends)
    parent = list(range(n))

    def root(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for a in range(n):
        for b in range(a + 1, n):
            if float(np.hypot(*(pts[a] - pts[b]))) <= half[a] + half[b] + 1.0:
                parent[root(a)] = root(b)
    groups: dict[int, list[int]] = {}
    for a in range(n):
        groups.setdefault(root(a), []).append(a)
    out = list(vals)
    for members in groups.values():
        m = float(np.mean([vals[a] for a in members]))
        for a in members:
            out[a] = m
    return out


def end_points(spans: list[Span], roads: list[Road], beyond: float = 1.5) -> np.ndarray:
    """The road centreline `beyond` metres outside each end of each span (two rows per span)."""
    out = []
    for sp in spans:
        r = roads[sp.road]
        cum = _cum(r.xy)
        out.extend(_along(r.xy, cum, np.array([sp.s0 - beyond, sp.s1 + beyond])))
    return np.array(out).reshape(-1, 2)


def match_ends(spans: list[Span], heights: np.ndarray) -> float:
    """Tilt each structure so that its abutments meet the road surface just beyond them (`heights`
    at end_points, after the corridors: where a corridor fades back to the DEM, as in a gully
    whose bridge way is shorter than the gully, the deck would otherwise end in a step). The
    corrections at the abutments are interpolated over the structure like the heights (on a
    single deck: linearly). Returns the largest correction."""
    worst = 0.0
    for group in _groups(spans):
        offs, L = _laplacian(spans, group)
        fixed, vals, ends = [], [], []
        for gi, i in enumerate(group):
            sp = spans[i]
            for e, node in ((0, offs[gi]), (1, offs[gi + 1] - 1)):
                err = heights[2 * i + e] - sp.h[0 if e == 0 else -1]
                if sp.abut[e] and np.isfinite(err):
                    fixed.append(int(node))
                    vals.append(float(err))
                    ends.append((i, e))
        if not fixed:
            continue
        if len(group) > 1:
            # Tie the ends' target heights (deck height + error), then back to corrections.
            target = _tie(spans, ends, [spans[i].h[-e] + v for (i, e), v in zip(ends, vals)])
            vals = [t - spans[i].h[-e] for (i, e), t in zip(ends, target)]
        fixed_a = np.array(fixed)
        order = np.unique(fixed_a, return_index=True)[1]
        corr = _harmonic(L, fixed_a[order], np.array(vals)[order])
        for gi, i in enumerate(group):
            spans[i].h = spans[i].h + corr[offs[gi]:offs[gi + 1]]
        worst = max(worst, float(np.max(np.abs(vals))))
    return worst


def carve(cur: np.ndarray, grid, pad: int, spans: list[Span], cfg: BridgesConfig, clear_only: bool = False) -> int:
    """Lower the window's samples under each deck to the ground beside it (see the module doc).
    With `clear_only`, only keep them `clearance_m` under the deck (after the corridors, which
    may have raised them again: a road beside the bridge). Window element [b, a] lies at
    X = origin_x + (a - pad) * res, Y = origin_y - (b - pad) * res. Returns the number of
    samples lowered."""
    res = grid.resolution
    rows, cols = cur.shape
    lowered = 0
    # Abutments: the ground from a cell inside each to a cell and a half beyond it (where the road
    # leaves the deck) is lowered by no other deck than its own, so that a deck beside it (two
    # carriageways, a ramp) does not dig a pit where the road leaves this one.
    ends = []  # (span index, end point, outward direction, half width, deck height)
    for n, sp in enumerate(spans):
        for e in (0, 1):
            if not sp.abut[e] or len(sp.pts) < 2:
                continue
            a, b = (sp.pts[0], sp.pts[1]) if e == 0 else (sp.pts[-1], sp.pts[-2])
            u = (a - b) / max(float(np.hypot(*(a - b))), 1e-9)
            ends.append((n, a, u, sp.width / 2 + 1.0, float(sp.h[0 if e == 0 else -1])))
    for n, sp in enumerate(spans):
        d = sp.width / 2 + cfg.side_margin_m
        x0, y0 = sp.pts.min(axis=0) - d
        x1, y1 = sp.pts.max(axis=0) + d
        i0 = max(0, int(math.floor((x0 - grid.origin_x) / res)) + pad)
        i1 = min(cols - 1, int(math.ceil((x1 - grid.origin_x) / res)) + pad)
        j0 = max(0, int(math.floor((grid.origin_y - y1) / res)) + pad)
        j1 = min(rows - 1, int(math.ceil((grid.origin_y - y0) / res)) + pad)
        if i1 < i0 or j1 < j0:
            continue
        ii, jj = np.meshgrid(np.arange(i0, i1 + 1), np.arange(j0, j1 + 1))
        ii, jj = ii.ravel(), jj.ravel()
        px = grid.origin_x + (ii - pad) * res
        py = grid.origin_y - (jj - pad) * res
        pts = np.column_stack([px, py])
        dist, s, sgn = _project(sp.pts, sp.s - sp.s0, pts)
        # Inside the span only: a projection clamped to an end lies beyond the abutment.
        sel = (s > 1e-6) & (s < sp.s1 - sp.s0 - 1e-6) & (dist <= d)
        if not sel.any():
            continue
        # Keep the ground clear of the deck's underside, fading in from each abutment. Samples
        # within one grid cell of an end stay at most at deck height (the abutment): lowered
        # further, they would pull the surface beyond the end below the deck between samples.
        sl = s[sel]
        inner = np.minimum(sl, sp.s1 - sp.s0 - sl)
        fade = np.clip((inner - res) / 6.0, 0.0, 1.0)
        ground = np.interp(sl, sp.s - sp.s0, sp.h) - cfg.clearance_m * fade
        if clear_only:
            # Beside the deck, not under it: at most at deck height, so the parapets stay clear.
            # Kept lower, the samples next to a road running alongside at the deck's level (the
            # other carriageway beside a lengthened deck) would cut a ditch into its edge.
            ground = np.where(dist[sel] > sp.width / 2, ground + cfg.clearance_m * fade, ground)
        else:
            u = (sgn[sel] * dist[sel] + d) / (2 * d)  # 0 right edge .. 1 left edge
            left = np.interp(sl, sp.s - sp.s0, sp.left)
            right = np.interp(sl, sp.s - sp.s0, sp.right)
            ground = np.where(inner >= res, np.minimum(ground, right + (left - right) * u), ground)
        q = pts[sel]
        for m, a, u, hw, h in ends:
            if m == n:
                continue
            along = (q - a) @ u
            lat = np.abs((q[:, 0] - a[0]) * u[1] - (q[:, 1] - a[1]) * u[0])
            near = (along > -res) & (along < 1.5 * res) & (lat <= hw)
            ground = np.where(near, np.maximum(ground, h), ground)
        rr, cc = jj[sel], ii[sel]
        before = cur[rr, cc].copy()
        np.minimum.at(cur, (rr, cc), ground)
        lowered += int((cur[rr, cc] < before - 0.05).sum())
    return lowered


def abutment_ends(spans: list[Span]) -> list[tuple[np.ndarray, np.ndarray, float, float]]:
    """Each abutment: end point, outward direction, half width (deck edge + 1 m), deck height."""
    out = []
    for sp in spans:
        for e in (0, 1):
            if sp.abut[e] and len(sp.pts) > 1:
                a, b = (sp.pts[0], sp.pts[1]) if e == 0 else (sp.pts[-1], sp.pts[-2])
                out.append((a, (a - b) / max(float(np.hypot(*(a - b))), 1e-9), sp.width / 2 + 1.0, float(sp.h[-e])))
    return out


def lock_abutments(locked: np.ndarray, grid, pad: int, ends: list[tuple[np.ndarray, np.ndarray, float, float]]) -> int:
    """Lock the ground from half a cell inside each abutment to a cell beyond it (abutment_ends)
    against the corridors (apply_class): on the coarse terrain grid the side slopes of a road
    passing under the bridge, or beside it, reach the abutment and would sink the approach below
    the deck's end. The approach road's own profile is pinned to the deck there anyway. Returns the
    number of samples locked."""
    res = grid.resolution
    rows, cols = locked.shape
    n = 0
    for a, u, hw, _ in ends:
        r = res + hw
        i0 = max(0, int(math.floor((a[0] - r - grid.origin_x) / res)) + pad)
        i1 = min(cols - 1, int(math.ceil((a[0] + r - grid.origin_x) / res)) + pad)
        j0 = max(0, int(math.floor((grid.origin_y - a[1] - r) / res)) + pad)
        j1 = min(rows - 1, int(math.ceil((grid.origin_y - a[1] + r) / res)) + pad)
        if i1 < i0 or j1 < j0:
            continue
        ii, jj = np.meshgrid(np.arange(i0, i1 + 1), np.arange(j0, j1 + 1))
        ii, jj = ii.ravel(), jj.ravel()
        q = np.column_stack([grid.origin_x + (ii - pad) * res, grid.origin_y - (jj - pad) * res]) - a
        along = q @ u
        lat = np.abs(q[:, 0] * u[1] - q[:, 1] * u[0])
        sel = (along > -0.5 * res) & (along <= res) & (lat <= hw)
        locked[jj[sel], ii[sel]] = 1.0
        n += int(sel.sum())
    return n


def seat_abutments(cur: np.ndarray, grid, pad: int, ends: list[tuple[np.ndarray, np.ndarray, float, float]], locked: np.ndarray | None = None,
                   under: list[tuple[np.ndarray, float]] | None = None) -> int:
    """Set the ground within half a cell of each abutment, across the deck and fading out over a
    cell beyond its edges (abutment_ends, with the final deck heights), to the deck's end height, and blend it back to its own height over
    `taper` cells beyond: the game interpolates the coarse grid in triangles, and a sample left
    higher or lower there is a step, or a kink a car bottoms out on, where it leaves the deck.
    A triangle beyond the end can have a corner up to a cell further back under the deck, in the
    low ground there: such samples are raised too, fading out to 1.5 cells inside, to just under
    the deck (not through it), except on the flat zone of a road passing under a deck (`under`:
    its dipped points and flat half width); samples seated at least halfway are then held
    (`locked` set), so a lake or lagoon bed under the bridge is not lowered there later. The nearest abutment wins where two lie close. Returns the number of samples
    changed."""
    from scipy.spatial import cKDTree

    res = grid.resolution
    taper = 2.0
    below = 0.3  # how far under the deck's top the samples under its end stay
    guard = None
    if under:
        gp = np.concatenate([p for p, _ in under])
        gh = np.concatenate([np.full(len(p), hw) for p, hw in under])
        guard = (cKDTree(gp), gh, float(gh.max()))
    rows, cols = cur.shape
    best: dict[tuple[int, int], tuple[float, float, float]] = {}  # sample → (distance, height, weight)
    for a, u, hw, h in ends:
        r = (0.5 + taper) * res + hw + res
        i0 = max(0, int(math.floor((a[0] - r - grid.origin_x) / res)) + pad)
        i1 = min(cols - 1, int(math.ceil((a[0] + r - grid.origin_x) / res)) + pad)
        j0 = max(0, int(math.floor((grid.origin_y - a[1] - r) / res)) + pad)
        j1 = min(rows - 1, int(math.ceil((grid.origin_y - a[1] + r) / res)) + pad)
        if i1 < i0 or j1 < j0:
            continue
        ii, jj = np.meshgrid(np.arange(i0, i1 + 1), np.arange(j0, j1 + 1))
        ii, jj = ii.ravel(), jj.ravel()
        q = np.column_stack([grid.origin_x + (ii - pad) * res, grid.origin_y - (jj - pad) * res]) - a
        along = q @ u
        lat = np.abs(q[:, 0] * u[1] - q[:, 1] * u[0])
        # Across, out to a cell beyond the deck's edge, fading: a sample just beside the deck (in
        # the low ground under it) is the third corner of a triangle the road's surface lies on.
        w = np.clip(1.0 - (along - 0.5 * res) / (taper * res), 0.0, 1.0) * np.clip(1.0 - (lat - hw) / res, 0.0, 1.0)
        inside = along < -0.5 * res
        w = np.where(inside, np.clip((along + 1.5 * res) / res, 0.0, 1.0) * (lat <= hw), w)
        if guard is not None and inside.any():
            d, k = guard[0].query(q[inside] + a, distance_upper_bound=guard[2])
            near = np.zeros(len(q), dtype=bool)
            ok = np.isfinite(d)
            near[np.nonzero(inside)[0][ok]] = d[ok] <= guard[1][k[ok]]
            w = np.where(near, 0.0, w)
        for k in np.nonzero(w > 0)[0]:
            key = (int(jj[k]), int(ii[k]))
            d = float(np.hypot(along[k], lat[k]))
            if key not in best or d < best[key][0]:
                best[key] = (d, h - below if inside[k] else h, float(w[k]))
    changed = 0
    for (j, i), (_, h, w) in best.items():
        new = cur[j, i] + w * (h - cur[j, i])
        changed += int(abs(new - cur[j, i]) > 0.01)
        cur[j, i] = new
        if locked is not None and w >= 0.5:
            locked[j, i] = 1.0  # water beds (demtiles/water.py) are not lowered here
    return changed


def underpasses(roads: list[Road], spans: list[Span], cfg: BridgesConfig) -> dict[int, list[tuple[float, float, float]]]:
    """Where roads pass under a deck: per road index, (arc length, ceiling, half length) for each
    crossing, the ceiling being the deck height there less `underpass_clearance_m` and the half
    length how far along the road the deck reaches either side. The DEM is a terrain model: under
    an overpass it often holds neither the deck nor the dip the lower road takes, so the lower
    road's profile is kept under the ceiling (road_profile), with ramps at `underpass_grade`."""
    from scipy.spatial import cKDTree

    out: dict[int, list[tuple[float, float, float]]] = {}
    if not spans:
        return out
    dense, owner = [], []
    for i, r in enumerate(roads):
        p, _ = _densify(r.xy, 4.0)
        dense.append(p)
        owner.append(np.full(len(p), i))
    tree = cKDTree(np.concatenate(dense))
    owners = np.concatenate(owner)
    by_road = spans_by_road(spans)
    for sp in spans:
        cand = set()
        for hits in tree.query_ball_point(sp.pts, sp.width / 2 + 6.0):
            cand.update(int(owners[h]) for h in hits)
        for ri in cand:
            if ri == sp.road:
                continue
            for sa, sb, sin in _cross(roads[ri].xy, sp.pts):
                # A road on a deck of its own there passes over, or joins this one on the bridge.
                if any(o.s0 - 1.0 <= sa <= o.s1 + 1.0 for o in by_road.get(ri, [])):
                    continue
                if sb < 0.5 or sb > sp.s1 - sp.s0 - 0.5:
                    continue  # at an abutment: the road meets the deck's end
                h = float(np.interp(sb, sp.s - sp.s0, sp.h))
                half = sp.width / 2 / max(sin, 0.3) + 1.0
                out.setdefault(ri, []).append((sa, h - cfg.underpass_clearance_m, half))
    return out


def tunnel_stretches(roads: list[Road], cfg: BridgesConfig, crs, rect: tuple[float, float, float, float], cache_dir: Path) -> dict[int, list[tuple[float, float]]]:
    """Where a road line runs through one of the short OSM tunnels (the streets keep them as
    underpasses; a line along at least 80 % of the tunnel way): per road index, (from, to) arc
    lengths."""
    from scipy.spatial import cKDTree

    dense, owner = [], []
    for i, r in enumerate(roads):
        q, _ = _densify(r.xy, 4.0)
        dense.append(q)
        owner.append(np.full(len(q), i))
    tree = cKDTree(np.concatenate(dense))
    owners = np.concatenate(owner)
    out: dict[int, list[tuple[float, float]]] = {}
    for xy, tags, wid in _osm_ways(cfg, crs, rect, cache_dir, "tunnel"):
        if tags.get("tunnel") != "yes" or len(xy) < 2 or float(np.hypot(*np.diff(xy, axis=0).T).sum()) > cfg.tunnel_max_m:
            continue
        pts = _densify(xy, 2.0)[0]
        cand = set()
        for hits in tree.query_ball_point(pts, 6.0):
            cand.update(int(owners[h]) for h in hits)
        for ri in cand:
            r = roads[ri]
            dist, sv, _ = _project(r.xy, _cum(r.xy), pts)
            ok = dist < 3.0
            if ok.mean() >= 0.8:
                out.setdefault(ri, []).append((float(sv[ok].min()), float(sv[ok].max())))
    return out


def spread_ceilings(roads: list[Road], spans: list[Span], ceilings: dict[int, list[tuple[float, float, float]]],
                    grade: float, height_at) -> int:
    """Carry the dips of `ceilings` (underpasses) on through junctions: where a road's dip still
    lies below the ground at one of its ends (an underpass close to a junction), the roads meeting
    it there get a ceiling at that point, so the junction dips as a whole instead of the other
    roads ending in a cliff above it. `height_at` gives the ground at (n, 2) points. Updates
    `ceilings` in place; returns the number of ceilings added."""
    from scipy.spatial import cKDTree

    dense, owner = [], []
    for i, r in enumerate(roads):
        q, _ = _densify(r.xy, 2.0)
        dense.append(q)
        owner.append(np.full(len(q), i))
    tree = cKDTree(np.concatenate(dense))
    owners = np.concatenate(owner)
    by_road = spans_by_road(spans)
    cums = {}

    def cap_at(ri: int, t: float) -> float:
        return min(top + grade * max(0.0, abs(t - sc) - half) for sc, top, half in ceilings[ri])

    queue = list(ceilings)
    added = 0
    while queue and added < 10000:
        ri = queue.pop()
        r = roads[ri]
        cum = cums.setdefault(ri, _cum(r.xy))
        for end, t in ((r.xy[0], 0.0), (r.xy[-1], float(cum[-1]))):
            c = cap_at(ri, t)
            if c >= float(height_at(end[None])[0]) - 0.3:
                continue  # the road is back on the ground by its end
            for rj in {int(owners[h]) for h in tree.query_ball_point(end, 1.5)} - {ri}:
                cj = cums.setdefault(rj, _cum(roads[rj].xy))
                dist, sj, _ = _project(roads[rj].xy, cj, end[None])
                if dist[0] > 1.5:
                    continue
                sj = float(sj[0])
                if any(o.s0 - 1.0 <= sj <= o.s1 + 1.0 for o in by_road.get(rj, [])):
                    continue  # on a deck there
                if rj in ceilings and cap_at(rj, sj) <= c + 0.05:
                    continue
                ceilings.setdefault(rj, []).append((sj, c, 0.0))
                added += 1
                queue.append(rj)
    return added


def spans_by_road(spans: list[Span]) -> dict[int, list[Span]]:
    out: dict[int, list[Span]] = {}
    for sp in spans:
        out.setdefault(sp.road, []).append(sp)
    return out


def bridges_manifest(cfg: BridgesConfig, count: int) -> dict:
    """The manifest's `roads.bridges` block."""
    return {
        "sources": [
            {"dataset": cfg.dataset, "attribution": cfg.attribution, "license": cfg.license, "licenseUrl": cfg.license_url,
             "url": cfg.url, "downloaded": cfg.downloaded},
            {"dataset": cfg.osm_dataset, "attribution": cfg.osm_attribution, "license": cfg.osm_license, "licenseUrl": cfg.osm_license_url,
             "url": cfg.osm_url, "downloaded": cfg.osm_downloaded},
        ],
        "dataset": cfg.dataset,
        "attribution": cfg.attribution,
        "license": cfg.license,
        "licenseUrl": cfg.license_url,
        "url": cfg.url,
        "downloaded": cfg.downloaded,
        "kinds": KINDS,
        "materials": MATERIALS,
        "count": count,
    }
