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
    register_match_m: float = 15.0
    side_margin_m: float = 4.0
    deck_edge_m: float = 1.0
    crest: float = 0.04
    width_slack_m: float = 4.0
    clearance_m: float = 1.5
    step_m: float = 2.0
    out_step_m: float = 4.0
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


# --- Sources -------------------------------------------------------------------------------------


def _osm_ways(cfg: BridgesConfig, crs, rect: tuple[float, float, float, float], cache_dir: Path) -> list[tuple[np.ndarray, dict]]:
    """Highway bridge ways in `rect` (projected), from the OSM extract (cached as JSON)."""
    from . import osmpbf

    to_ll = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    to_dst = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    lon, lat = to_ll.transform([rect[0], rect[2], rect[0], rect[2]], [rect[1], rect[1], rect[3], rect[3]])
    bbox = (min(lon) - 0.01, min(lat) - 0.01, max(lon) + 0.01, max(lat) + 0.01)
    key = hashlib.sha1(repr((cfg.extract, [round(b, 3) for b in bbox], sorted(cfg.highways))).encode()).hexdigest()[:12]
    path = cache_dir / f"osm-bridges-{key}.json"
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
    else:
        pbf = osmpbf.extract(cfg.extract, cache_dir)
        hw = set(cfg.highways)
        ways = osmpbf.query(pbf, lambda t: t.get("highway") in hw and t.get("bridge", "no") != "no", bbox)
        data = {"timestamp": osmpbf.timestamp(pbf), "ways": [{"id": w["id"], "tags": w["tags"], "geometry": w["geometry"]} for w in ways]}
        tmp = path.with_suffix(".part")
        tmp.write_text(json.dumps(data), encoding="utf-8")
        tmp.replace(path)
    cfg.osm_downloaded = data["timestamp"]
    out = []
    for w in data["ways"]:
        x, y = to_dst.transform([p["lon"] for p in w["geometry"]], [p["lat"] for p in w["geometry"]])
        out.append((np.column_stack([x, y]), w["tags"]))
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


def _cum(xy: np.ndarray) -> np.ndarray:
    return np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])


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

    found: dict[int, list[list[float]]] = {}
    for xy, tags in ways:
        if len(xy) < 2 or xy[:, 0].max() < rect[0] or xy[:, 0].min() > rect[2] or xy[:, 1].max() < rect[1] or xy[:, 1].min() > rect[3]:
            continue
        pts, _ = _densify(xy, 2.0)
        cand = set()
        for hits in tree.query_ball_point(pts, reach):
            cand.update(int(owners[h]) for h in hits)
        for ri in cand:
            r = roads[ri]
            dist, s, _ = _project(r.xy, cums[ri], pts)
            ok = dist <= widths[r.cls] / 2 + cfg.match_m
            if ok.mean() < cfg.match_share:
                continue
            s0, s1 = float(s[ok].min()), float(s[ok].max())
            if s1 - s0 >= cfg.min_length_m:
                found.setdefault(ri, []).append([s0, s1])

    spans: list[Span] = []
    for ri, ranges in found.items():
        ranges.sort()
        merged = [ranges[0]]
        for a, b in ranges[1:]:
            if a <= merged[-1][1] + 2.0:
                merged[-1][1] = max(merged[-1][1], b)
            else:
                merged.append([a, b])
        r = roads[ri]
        for a, b in merged:
            spans.append(Span(ri, a, b, widths[r.cls] + 2 * cfg.deck_edge_m, 0, 0, r.name))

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
    print(f"  bridges: {len(ways)} OSM bridge ways, {len(register)} register bridges ({used} matched, {fallback} without an OSM way); "
          f"{len(spans)} spans, {sum(sp.s1 - sp.s0 for sp in spans) / 1000:.1f} km")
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
        ends = np.concatenate([sp.s0 - np.linspace(1, 8, 4), sp.s1 + np.linspace(1, 8, 4)])
        ends = np.clip(ends, 0, cum[-1])
        ep = np.column_stack([np.interp(ends, cum, r.xy[:, 0]), np.interp(ends, cum, r.xy[:, 1])])
        nrm = _normals(sp)
        d = sp.width / 2 + cfg.side_margin_m
        side = [sp.pts + nrm * sgn * (d + extra) for sgn in (1, -1) for extra in (0.0, 4.0, 8.0)]
        out.append(np.vstack([sp.pts, ep, *side]))
    return out


def deck_profiles(spans: list[Span], samples: list[np.ndarray], cfg: BridgesConfig) -> None:
    """Deck heights and the ground beside each span, from the uncarved surface sampled at
    span_samples' points."""
    for sp, h in zip(spans, samples):
        n = len(sp.pts)
        deck, ends, side = h[:n], h[n : n + 8], h[n + 8 :].reshape(6, n)
        a0, a1 = float(np.median(ends[:4])), float(np.median(ends[4:]))
        u = (sp.s - sp.s0) / max(sp.s1 - sp.s0, 1e-9)
        lin = a0 + (a1 - a0) * u
        k = 2
        padded = np.concatenate([np.full(k, deck[0]), deck, np.full(k, deck[-1])])
        smooth = np.median(np.lib.stride_tricks.sliding_window_view(padded, 2 * k + 1), axis=1)
        cap = cfg.crest * np.minimum(sp.s - sp.s0, sp.s1 - sp.s)
        sp.h = lin + np.clip(smooth - lin, 0.0, cap)
        sp.left = side[:3].min(axis=0)
        sp.right = side[3:].min(axis=0)


def end_points(spans: list[Span], roads: list[Road], beyond: float = 1.5) -> np.ndarray:
    """The road centreline `beyond` metres outside each end of each span (two rows per span)."""
    out = []
    for sp in spans:
        r = roads[sp.road]
        cum = _cum(r.xy)
        s = np.clip([sp.s0 - beyond, sp.s1 + beyond], 0, cum[-1])
        out.extend(np.column_stack([np.interp(s, cum, r.xy[:, 0]), np.interp(s, cum, r.xy[:, 1])]))
    return np.array(out).reshape(-1, 2)


def match_ends(spans: list[Span], heights: np.ndarray) -> float:
    """Tilt each deck linearly so that its ends meet the road surface just beyond them (`heights`
    at end_points, after the corridors: where a corridor fades back to the DEM, as in a gully
    whose bridge way is shorter than the gully, the deck would otherwise end in a step).
    Returns the largest correction."""
    worst = 0.0
    for k, sp in enumerate(spans):
        e0, e1 = heights[2 * k] - sp.h[0], heights[2 * k + 1] - sp.h[-1]
        if not (np.isfinite(e0) and np.isfinite(e1)):
            continue
        u = (sp.s - sp.s0) / max(sp.s1 - sp.s0, 1e-9)
        sp.h = sp.h + e0 + (e1 - e0) * u
        worst = max(worst, abs(e0), abs(e1))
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
    for sp in spans:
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
        if not clear_only:
            u = (sgn[sel] * dist[sel] + d) / (2 * d)  # 0 right edge .. 1 left edge
            left = np.interp(sl, sp.s - sp.s0, sp.left)
            right = np.interp(sl, sp.s - sp.s0, sp.right)
            ground = np.where(inner >= res, np.minimum(ground, right + (left - right) * u), ground)
        rr, cc = jj[sel], ii[sel]
        before = cur[rr, cc].copy()
        np.minimum.at(cur, (rr, cc), ground)
        lowered += int((cur[rr, cc] < before - 0.05).sum())
    return lowered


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
