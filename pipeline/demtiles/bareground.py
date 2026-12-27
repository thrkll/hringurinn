"""Bare ground: takes buildings and trees out of a surface model, before roads are fitted to it.

ÍslandsDEM was made from satellite stereo images (mostly 2012), so in towns it holds roofs, smeared
over 10–20 m around each building at 10 m, and tree crowns. Measured against Reykjavík's 2023
lidar (pipeline/check_ground.py), half the ground near buildings was over 1 m too high. Per
root-tile window, before bridges and road corridors:

1. OpenStreetMap building footprints (dilated by `building_dilate_cells`) are taken out and
   filled from the ground around them: normalised Gaussian convolution, finest scale first
   (`fill_sigmas`, in cells).
2. Within `urban_reach_m` of a building, a progressive morphological filter (Zhang et al. 2003)
   takes out what is left (unmapped buildings, garden trees, the edges of the smear): at each
   window of `pmf_windows` cells, samples more than dh = `pmf_dh0_m` + `pmf_slope` × (growth of
   the window in metres), at most `pmf_dhmax_m`, above the morphological opening are not ground.
   Where the terrain is steeper than `pmf_slope`, its own slope sets the threshold, so hillsides
   are left alone. Footprints and these samples are then filled together (relative to a smooth
   trend of the footprints-only fill, `fill_trend_sigma`, so convex ground does not sag), and nothing comes down
   more than `pmf_max_drop_m` below the footprints-only fill. Road corridors (half width +
   `road_margin_m`) are never filtered, nor taken for woods: to the filter a bridge deck or an
   embankment looks like an object. Town streets (`unprotected_classes`) have no embankments:
   they are filtered, and near buildings their ground is at most the opening over
   `street_opening_cells`.
3. Inside OpenStreetMap woods (`natural=wood`, `landuse=forest`) the ground is the opening over
   `woods_window` cells (lightly smoothed), lowered by at most `woods_max_drop_m`.

The ground is only ever lowered (bare ground lies under the surface), and natural terrain away
from buildings and woods is not touched: there a morphological filter would take crags, lava and
ridges for objects. A result depends on samples at most about 100 away (two fills of 3 sigma, the
filter's openings and slope, the woods' opening), within the root window's margin of 128, so
overlapping root windows agree (build_terrain.py checks tile edges).
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from pyproj import Transformer
from rasterio import features
from rasterio.transform import Affine
from scipy import ndimage as ndi

from . import osmpbf


@dataclass
class BareGroundConfig:
    extract: str
    building_dilate_cells: int = 0
    fill_sigmas: list[float] = field(default_factory=lambda: [1.0, 2.0, 4.0, 8.0])
    urban_reach_m: float = 150.0
    pmf_windows: list[int] = field(default_factory=lambda: [3, 5, 9, 17])
    pmf_slope: float = 0.05
    pmf_dh0_m: float = 0.2
    pmf_dhmax_m: float = 6.0
    pmf_max_drop_m: float = 10.0
    fill_trend_sigma: float = 0.0
    """Fill the filtered samples relative to a smooth trend of the footprints-only fill
    (Gaussian, in cells; 0 = off): on convex ground a plain fill from the lower ground around
    sags below it."""
    woods_window: int = 9
    woods_max_drop_m: float = 8.0
    road_margin_m: float = 5.0
    unprotected_classes: list[str] = field(default_factory=list)
    """Road classes whose corridors are filtered like any ground (town streets: no embankments)."""
    street_opening_cells: int = 0
    """On those corridors within `urban_reach_m` of a building, the ground is at most the
    morphological opening over this many cells (0 = off): between houses the 10 m surface model
    rarely sees the street itself."""
    extract_date: str = ""


def load_bareground(path: str | Path) -> BareGroundConfig:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    keys = set(BareGroundConfig.__dataclass_fields__) - {"extract_date"}
    return BareGroundConfig(**{k: v for k, v in raw.items() if k in keys})


@dataclass
class Shapes:
    """Footprints and woods as rings in the frame CRS, with their bounding boxes."""
    buildings: list[np.ndarray]
    building_boxes: np.ndarray
    woods: list[np.ndarray]
    wood_boxes: np.ndarray


def _is_building(t: dict) -> bool:
    return t.get("building", "no") != "no" and t.get("location") != "underground"


def _is_wood(t: dict) -> bool:
    return t.get("natural") == "wood" or t.get("landuse") == "forest"


def world_shapes(cfg: BareGroundConfig, crs, bounds: tuple[float, float, float, float], cache: Path) -> Shapes:
    """Building footprints and woods within `bounds` (frame CRS) from the OSM extract."""
    path = osmpbf.extract(cfg.extract, cache)
    cfg.extract_date = osmpbf.timestamp(path)[:10]
    w, s, e, n = bounds
    lon, lat = Transformer.from_crs(crs, "EPSG:4326", always_xy=True).transform([w, e, w, e], [s, s, n, n])
    bbox = (min(lon), min(lat), max(lon), max(lat))
    to_crs = Transformer.from_crs("EPSG:4326", crs, always_xy=True)

    def rings(wanted) -> list[np.ndarray]:
        out = []
        for el in osmpbf.query(path, wanted, bbox, wanted):
            geos = [el["geometry"]] if el["type"] == "way" else [m["geometry"] for m in el.get("members", [])]
            for g in geos:
                if len(g) < 4 or (g[0]["lat"], g[0]["lon"]) != (g[-1]["lat"], g[-1]["lon"]):
                    continue  # not a closed ring
                x, y = to_crs.transform([p["lon"] for p in g], [p["lat"] for p in g])
                out.append(np.column_stack([x, y]))
        return out

    def boxes(rs: list[np.ndarray]) -> np.ndarray:
        return np.array([[r[:, 0].min(), r[:, 1].min(), r[:, 0].max(), r[:, 1].max()] for r in rs]).reshape(-1, 4)

    b, wd = rings(_is_building), rings(_is_wood)
    return Shapes(b, boxes(b), wd, boxes(wd))


def _rasterize(rings: list[np.ndarray], boxes: np.ndarray, window: tuple[float, float, float, float],
               shape: tuple[int, int], transform: Affine, all_touched: bool) -> np.ndarray:
    x0, y0, x1, y1 = window
    sel = np.nonzero((boxes[:, 2] >= x0) & (boxes[:, 0] <= x1) & (boxes[:, 3] >= y0) & (boxes[:, 1] <= y1))[0] if len(boxes) else []
    if len(sel) == 0:
        return np.zeros(shape, bool)
    shapes = ({"type": "Polygon", "coordinates": [rings[i].tolist()]} for i in sel)
    return features.rasterize(shapes, out_shape=shape, transform=transform, all_touched=all_touched).astype(bool)


def _fill(z: np.ndarray, bad: np.ndarray, valid: np.ndarray, sigmas: list[float], trend: np.ndarray | None = None) -> np.ndarray:
    """`z` with `bad` samples replaced from the other `valid` ones, finest scale first (relative
    to `trend` if given)."""
    if trend is not None:
        return _fill(z - trend, bad, valid, sigmas) + trend
    out = z.copy()
    good = (valid & ~bad).astype(np.float64)
    zz = np.where(good > 0, z, 0.0)
    todo = bad & valid
    for s in sigmas:
        if not todo.any():
            break
        num = ndi.gaussian_filter(zz, s, truncate=3.0)
        den = ndi.gaussian_filter(good, s, truncate=3.0)
        ok = todo & (den > 0.05)
        out[ok] = num[ok] / den[ok]
        todo &= ~ok
    return out


def _pmf(z: np.ndarray, cfg: BareGroundConfig, res: float) -> np.ndarray:
    """Samples a progressive morphological filter takes for objects, not ground. Its slope term
    is the terrain's own slope where that is steeper than `pmf_slope` (smoothed over a few cells):
    on a hillside an opening cuts into every slope break, which is not an object."""
    gy, gx = np.gradient(ndi.gaussian_filter(z, 2.0, truncate=3.0), res)
    slope = np.maximum(np.hypot(gx, gy), cfg.pmf_slope)
    cur, objects, prev = z, np.zeros(z.shape, bool), 1
    for w in cfg.pmf_windows:
        opened = ndi.grey_opening(cur, size=(w, w))
        dh = np.minimum(cfg.pmf_dh0_m + slope * (w - prev) * res, cfg.pmf_dhmax_m)
        objects |= (cur - opened) > dh
        cur, prev = opened, w
    return objects


def corridor_mask(lines: list[tuple[np.ndarray, float]], rg, pad: int, shape: tuple[int, int], margin_m: float) -> np.ndarray:
    """Samples of a padded root window within a road's half width + `margin_m` of its centreline
    (`lines`: centrelines in the frame CRS with their half widths)."""
    res = rg.resolution
    out = np.zeros(shape, bool)
    x0, x1 = rg.origin_x - (pad + 1) * res, rg.origin_x + (shape[1] - pad) * res
    y0, y1 = rg.origin_y - (shape[0] - pad) * res, rg.origin_y + (pad + 1) * res
    by_radius: dict[int, list[np.ndarray]] = {}
    for xy, half in lines:
        if xy[:, 0].max() < x0 - 50 or xy[:, 0].min() > x1 + 50 or xy[:, 1].max() < y0 - 50 or xy[:, 1].min() > y1 + 50:
            continue
        cum = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])
        t = np.arange(0.0, cum[-1] + 1e-9, res / 2)
        p = np.column_stack([np.interp(t, cum, xy[:, 0]), np.interp(t, cum, xy[:, 1])])
        by_radius.setdefault(int(np.ceil((half + margin_m) / res)), []).append(p)
    for r, parts in by_radius.items():
        p = np.concatenate(parts)
        a = np.rint((p[:, 0] - rg.origin_x) / res).astype(int) + pad
        b = np.rint((rg.origin_y - p[:, 1]) / res).astype(int) + pad
        ok = (a >= -r) & (a < shape[1] + r) & (b >= -r) & (b < shape[0] + r)
        centre = np.zeros((shape[0] + 2 * r, shape[1] + 2 * r), bool)
        centre[b[ok] + r, a[ok] + r] = True
        out |= (ndi.distance_transform_edt(~centre) <= r)[r:-r, r:-r]
    return out


def bare_ground(z: np.ndarray, missing: np.ndarray, rg, pad: int, cfg: BareGroundConfig, shapes: Shapes,
                protect: np.ndarray | None = None, streets: np.ndarray | None = None) -> tuple[np.ndarray, dict]:
    """Bare ground of one padded root window (see the module doc): the new heights and counts
    of samples taken out (core of the window only). `protect` (road corridors: bridge decks and
    embankments look like objects to the filter) is left to footprints only; on `streets` (the
    corridors of `unprotected_classes`) the ground is at most an opening (`street_opening_cells`)."""
    res = rg.resolution
    transform = Affine(res, 0, rg.origin_x - (pad + 0.5) * res, 0, -res, rg.origin_y + (pad + 0.5) * res)
    h, w = z.shape
    window = (transform.c, transform.f - h * res, transform.c + w * res, transform.f)
    valid = ~missing
    footprints = _rasterize(shapes.buildings, shapes.building_boxes, window, z.shape, transform, True)
    if cfg.building_dilate_cells:
        bad = ndi.binary_dilation(footprints, iterations=cfg.building_dilate_cells)
    else:
        bad = footprints.copy()
    bad &= valid
    stats = {"footprint": 0, "filter": 0, "woods": 0}
    out = z.astype(np.float64)
    if footprints.any():
        reach = cfg.urban_reach_m / res
        urban = ndi.distance_transform_edt(~footprints) <= reach
        # Footprints are filled from the ground around them, then the filter looks for what is
        # left, and both are filled together (a footprint then also leaves out the smeared samples
        # beside it). Nothing comes down more than `pmf_max_drop_m` below the footprints-only
        # surface: no unmapped object is taller, and on a hillside a footprint among filtered
        # samples would otherwise reach far down the slope for its ground.
        only = _fill(out, bad, valid, cfg.fill_sigmas)
        objects = _pmf(only, cfg, res) & urban & valid & ~bad
        if protect is not None:
            objects &= ~protect
        stats["footprint"], stats["filter"] = int(bad[pad:-pad, pad:-pad].sum()), int(objects[pad:-pad, pad:-pad].sum())
        trend = ndi.gaussian_filter(only, cfg.fill_trend_sigma, truncate=3.0) if cfg.fill_trend_sigma > 0 else None
        filled = _fill(out, bad | objects, valid, cfg.fill_sigmas, trend)
        out = np.maximum(filled, only - cfg.pmf_max_drop_m)
        if streets is not None and cfg.street_opening_cells > 1:
            k = cfg.street_opening_cells
            on = streets & urban & valid
            out = np.where(on, np.minimum(out, ndi.grey_opening(out, size=(k, k))), out)
    woods = _rasterize(shapes.woods, shapes.wood_boxes, window, z.shape, transform, False) & valid
    if protect is not None:
        woods &= ~protect
    if woods.any():
        opened = ndi.gaussian_filter(ndi.grey_opening(out, size=(cfg.woods_window, cfg.woods_window)), 1.0, truncate=3.0)
        lowered = np.maximum(np.minimum(out, opened), out - cfg.woods_max_drop_m)
        stats["woods"] = int((woods & (lowered < out - 0.05))[pad:-pad, pad:-pad].sum())
        out = np.where(woods, lowered, out)
    out = np.minimum(out, z)  # bare ground lies under the surface
    return out.astype(z.dtype), stats


def bareground_manifest(cfg: BareGroundConfig) -> dict:
    """Attribution of the shapes the ground was shaped with (the manifest's `bareGround`)."""
    return {
        "dataset": "OpenStreetMap building footprints and woods (natural=wood, landuse=forest), taken out of the elevation model",
        "attribution": "Ground under buildings and woods © OpenStreetMap contributors",
        "license": "ODbL 1.0",
        "licenseUrl": "https://opendatacommons.org/licenses/odbl/1-0/",
        "url": "https://www.openstreetmap.org/copyright",
        "downloaded": cfg.extract_date,
    }
