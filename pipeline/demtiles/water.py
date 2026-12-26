"""Lakes, rivers and the sea: estimated beds carved into the elevation grid, and a water-surface
layer for the tiles (configuration and rules: pipeline/water/water.json).

ÍslandsDEM holds the surface of lakes and rivers (the lidar sees the water) and no data below sea
level, which the pipeline fills with a flat fallback elevation. `water_step` therefore:

- finds the sea (missing data or sea-like land cover at or below sea level) and inland water
  (the land cover's water classes elsewhere);
- bridges short gaps in that water along OpenStreetMap's river lines (the land-cover map often
  calls a river's falls and gorges rock), and finds falls: OSM waterfall nodes, and drops of
  `fall_drop_m` between neighbouring samples of the river's own (median-filtered) DEM;
- takes the inland water surface from the DEM over the water samples only: widely smoothed on
  gentle reaches (the 10 m DEM holds whole metres, so rivers come in 1 m terraces) and only lightly
  near falls, so that a fall stays a steep drop instead of a long ramp; never lower than just
  above sea level (where the game's sea plane takes over);
- lowers the ground under inland water with the distance to the shore (as the game used to
  estimate the car's water depth), except on road corridors (fords); under falls only a little
  (`fall_depth_m`), but always at least `fall_film_m`, so the drop shows as water over the rock;
- slopes the sea fill down from the coast to the fallback elevation;
- carries the surface a ring of samples beyond the shore, never above the ground there, so that
  the drawn shoreline is where the surface meets the banks (the game draws water where it lies
  above the ground).

Every step looks at most a few hundred metres around a sample, well within a root tile's margin,
so neighbouring root tiles get identical results. Pure NumPy and SciPy (and pyproj and the OSM
extract reader for `osm_waterways`).
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from scipy import ndimage

from .pyramid import _tent


@dataclass
class WaterConfig:
    inland_materials: list[str] = field(default_factory=lambda: ["water"])
    sea_materials: list[str] = field(default_factory=lambda: ["none", "shore", "water"])
    sea_margin_m: float = 0.1
    """Sea-like land cover up to this far above sea level is sea (tidal flats, river mouths)."""
    shore_slope: float = 0.06
    """Depth gained per metre from the shore under inland water."""
    max_depth_m: float = 4.0
    sea_slope: float = 0.05
    """Depth gained per metre from the coast where the sea has no data."""
    smooth_cells: int = 4
    """On gentle reaches the inland surface is the mean of the water samples within this many cells."""
    ring_cells: int = 1
    """Samples beyond the shore that carry the surface (hidden under the banks)."""
    min_above_sea_m: float = 0.1
    fall_drop_m: float = 3.0
    """A drop of this much between neighbouring water samples (median-filtered) makes a fall."""
    fall_cells: int = 2
    """A drop of fall_drop_m within this many cells is sharpened into a one-cell step."""
    fall_full_m: float = 10.0
    """Drops up to this tall gather into one step ..."""
    fall_snap_m: float = 2.0
    """... taller ones only move samples this far up or down."""
    fall_radius_m: float = 40.0
    """Water within this distance of an OSM waterfall node belongs to the fall."""
    fall_depth_m: float = 0.8
    """The ground under falls is lowered at most this much below the surface ..."""
    fall_film_m: float = 0.3
    """... and at least this much, so the water shows over the rock."""
    bridge_cells: int = 8
    """OSM river lines bridge gaps in the land cover's water of at most this many samples."""
    osm: dict | None = None
    """OpenStreetMap waterways: extract URL, `bridge` and `falls` tag values, credits."""


def load_water(path: str | Path) -> WaterConfig:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    raw.pop("$comment", None)
    return WaterConfig(**raw)


@dataclass
class Waterways:
    """OSM waterways in one window, in sample coordinates (fractional column i, row j)."""

    lines: list[np.ndarray] = field(default_factory=list)
    """River and stream lines, (k, 2) arrays of (i, j)."""
    falls: np.ndarray = field(default_factory=lambda: np.zeros((0, 2)))
    """Waterfall nodes, (k, 2) of (i, j)."""


def window_ways(lines: list[np.ndarray], falls: np.ndarray, x0: float, y0: float, res: float, shape: tuple[int, int]) -> Waterways:
    """The waterways (projected coordinates, from osm_waterways) of one window whose sample (0, 0)
    lies at projected (x0, y0), in its sample coordinates (rows southwards)."""
    H, W = shape
    out = Waterways()
    for ln in lines:
        ij = np.stack([(ln[:, 0] - x0) / res, (y0 - ln[:, 1]) / res], axis=1)
        if ij[:, 0].max() >= -1 and ij[:, 0].min() <= W and ij[:, 1].max() >= -1 and ij[:, 1].min() <= H:
            out.lines.append(ij)
    if len(falls):
        out.falls = np.stack([(falls[:, 0] - x0) / res, (y0 - falls[:, 1]) / res], axis=1)
    return out


def line_mask(shape: tuple[int, int], lines: list[np.ndarray]) -> np.ndarray:
    """The samples the lines pass through (one sample wide, 8-connected)."""
    mask = np.zeros(shape, dtype=bool)
    H, W = shape
    for p in lines:
        if len(p) < 2:
            continue
        d = np.hypot(*np.diff(p, axis=0).T)
        n = np.maximum(1, np.ceil(d / 0.5)).astype(int)
        t = np.concatenate([np.arange(k) / k for k in n])
        seg = np.repeat(np.arange(len(d)), n)
        q = np.vstack([p[seg] + (p[seg + 1] - p[seg]) * t[:, None], p[-1:]])
        ci, cj = np.rint(q[:, 0]).astype(int), np.rint(q[:, 1]).astype(int)
        ok = (ci >= 0) & (ci < W) & (cj >= 0) & (cj < H)
        mask[cj[ok], ci[ok]] = True
    return mask


def _masked_mean(a: np.ndarray, mask: np.ndarray, k: int) -> np.ndarray:
    num = ndimage.uniform_filter(np.where(mask, a, 0.0), k, mode="nearest")
    den = ndimage.uniform_filter(mask.astype(np.float64), k, mode="nearest")
    return num / np.maximum(den, 1e-12)


def _masked_median(a: np.ndarray, mask: np.ndarray, r: int) -> np.ndarray:
    """The median of the masked samples within r cells, at the masked samples (elsewhere `a`)."""
    out = a.copy()
    jj, ii = np.nonzero(mask)
    if not len(jj):
        return out
    H, W = a.shape
    vals = []
    for dj in range(-r, r + 1):
        for di in range(-r, r + 1):
            j, i = np.clip(jj + dj, 0, H - 1), np.clip(ii + di, 0, W - 1)
            vals.append(np.where(mask[j, i], a[j, i], np.nan))
    out[jj, ii] = np.nanmedian(np.stack(vals, axis=1), axis=1)  # the centre is always masked
    return out


def _bridges(inland: np.ndarray, lines: np.ndarray, near_fall: np.ndarray, cells: int) -> np.ndarray:
    """Gaps in the water along the lines: runs of line samples outside the water, at most `cells`
    samples long, whose two ends both touch water (or one does, at a fall). Only looks at the run
    and its neighbours, so every window that holds a run decides alike."""
    gaps = lines & ~inland
    if not gaps.any():
        return gaps
    eight = np.ones((3, 3), dtype=bool)
    gl, ng = ndimage.label(gaps, eight)
    sizes = np.bincount(gl.ravel(), minlength=ng + 1)
    # Run samples next to water, and run ends (at most one neighbour in the run).
    wet_next = ndimage.binary_dilation(inland, eight)
    neighbours = ndimage.convolve(gaps.astype(np.int32), eight.astype(np.int32), mode="constant") - 1
    ends = gaps & (neighbours <= 1)
    end_count = np.bincount(gl[ends], minlength=ng + 1)
    wet_ends = np.bincount(gl[ends & wet_next], minlength=ng + 1)
    touches = np.bincount(gl[gaps & wet_next], minlength=ng + 1)
    at_fall = np.bincount(gl[gaps & near_fall], minlength=ng + 1) > 0
    single = (sizes == 1) & (touches >= 1)
    both = (end_count >= 2) & (wet_ends >= 2) & (sizes <= cells)
    keep = single | both | ((touches >= 1) & at_fall & (sizes <= 2 * cells))
    keep[0] = False
    return keep[gl] & gaps


def water_step(
    cur: np.ndarray,
    materials: np.ndarray,
    missing: np.ndarray,
    keep: np.ndarray | None,
    names: list[str],
    res: float,
    sea_level: float,
    fallback: float,
    cfg: WaterConfig,
    ways: Waterways | None = None,
) -> np.ndarray:
    """Lowers `cur` (float64, in place) under lakes, rivers and the sea fill, and returns the water
    surface (float32, NaN where there is none). All arrays are one padded base-level window:
    `materials` the land-cover ids, `missing` where the DEM had no data, `keep` where the ground
    must not be lowered (road corridors), `names` the material names, `ways` the OSM waterways in
    the window's sample coordinates."""
    inland_ids = [names.index(n) for n in cfg.inland_materials if n in names]
    sea_ids = [names.index(n) for n in cfg.sea_materials if n in names]
    low = cur <= sea_level + cfg.sea_margin_m
    sea = low & (missing | np.isin(materials, sea_ids))
    inland = np.isin(materials, inland_ids) & ~sea & ~missing
    surface = np.full(cur.shape, np.nan, dtype=np.float32)

    near_fall = np.zeros(cur.shape, dtype=bool)
    if ways is not None and len(ways.falls):
        H, W = cur.shape
        r = cfg.fall_radius_m / res
        for fi, fj in ways.falls:
            if -r <= fi < W + r and -r <= fj < H + r:
                j0, j1 = max(int(fj - r), 0), min(int(fj + r) + 2, H)
                i0, i1 = max(int(fi - r), 0), min(int(fi + r) + 2, W)
                jj, ii = np.ogrid[j0:j1, i0:i1]
                near_fall[j0:j1, i0:i1] |= np.hypot(ii - fi, jj - fj) <= r
    bridge = np.zeros(cur.shape, dtype=bool)
    if ways is not None and ways.lines:
        bridge = _bridges(inland, line_mask(cur.shape, ways.lines), near_fall, cfg.bridge_cells) & ~sea & ~missing
        inland |= bridge

    if inland.any():
        # The DEM's whole-metre terraces and stray bank samples go with a median; falls are
        # sharp drops in it. Near falls (and on bridged gaps) the surface follows the median
        # closely, elsewhere it is smoothed widely; the blend is feathered over a cell.
        med = _masked_median(cur, inland, 2)
        drop = np.zeros(cur.shape)
        for a, b in (((slice(None), slice(0, -1)), (slice(None), slice(1, None))), ((slice(0, -1), slice(None)), (slice(1, None), slice(None)))):
            both = inland[a] & inland[b]
            d = np.where(both, np.abs(med[a] - med[b]), 0.0)
            drop[a] = np.maximum(drop[a], d)
            drop[b] = np.maximum(drop[b], d)
        core = (drop >= cfg.fall_drop_m) | (near_fall & inland) | bridge
        fall = np.zeros(cur.shape)
        zone = core
        if core.any():
            zone = ndimage.binary_dilation(core, np.ones((3, 3), dtype=bool), iterations=cfg.smooth_cells)
            fall = ndimage.uniform_filter(zone.astype(np.float64), 3, mode="nearest")
        wide = _masked_mean(med, inland, 2 * cfg.smooth_cells + 1)
        sharp = _masked_mean(med, inland, 3)
        if core.any():
            # The 10 m DEM spreads a fall over a ramp of several cells: where the water drops
            # fall_drop_m within fall_cells, a sample takes the nearer of the levels above and
            # below, so the drop gathers into a step (the ground under it is carved below); on
            # drops taller than fall_full_m only samples within fall_snap_m of a level do, so a
            # tall cascade is not lifted far above its gorge.
            k = 2 * cfg.fall_cells + 1
            hi = ndimage.maximum_filter(np.where(inland, med, -np.inf), k, mode="nearest")
            lo = ndimage.minimum_filter(np.where(inland, med, np.inf), k, mode="nearest")
            step = zone & inland & (hi - lo >= cfg.fall_drop_m)
            up, down = hi - med, med - lo
            reach = np.where(hi - lo <= cfg.fall_full_m, np.inf, cfg.fall_snap_m)
            snap = np.where((up <= down) & (up <= reach), hi, np.where(down <= reach, lo, med))
            sharp[step] = snap[step]
        level = np.maximum(fall * sharp + (1 - fall) * wide, sea_level + cfg.min_above_sea_m)
        surface[inland] = level[inland]
        # Distance from each water sample to the nearest dry one (the sea counts as water: a
        # river mouth stays deep); the shore lies half a cell beyond the last water sample.
        water = inland | sea
        if (~water).any():
            dist = ndimage.distance_transform_edt(water) * res
        else:
            dist = np.full(cur.shape, np.inf)
        depth = np.clip(cfg.shore_slope * (dist - 0.5 * res), 0.0, cfg.max_depth_m)
        under_fall = np.clip(depth, cfg.fall_film_m, cfg.fall_depth_m)
        depth = fall * under_fall + (1 - fall) * depth
        lower = inland if keep is None else inland & ~keep
        cur[lower] = np.minimum(cur[lower], (level - depth)[lower])

    fill = missing & (np.abs(cur - fallback) < 1e-3)
    if fill.any() and (~missing).any():
        dist = ndimage.distance_transform_edt(missing) * res
        shelf = sea_level - np.clip(cfg.sea_slope * (dist - 0.5 * res), 0.0, sea_level - fallback)
        cur[fill] = np.maximum(cur[fill], shelf[fill])
    surface[sea] = sea_level

    has = ~np.isnan(surface)
    for _ in range(cfg.ring_cells):
        if not has.any():
            break
        num = ndimage.uniform_filter(np.where(has, surface, 0.0).astype(np.float64), 3, mode="nearest")
        den = ndimage.uniform_filter(has.astype(np.float64), 3, mode="nearest")
        grow = ~has & (den > 1e-6)
        # Never above the bank: the drawn shore is where the surface meets the ground.
        surface[grow] = np.minimum(num[grow] / den[grow], cur[grow]).astype(np.float32)
        has |= grow
    return surface


def surface_pyramid(surface: np.ndarray, levels: int, min_weight: float = 0.2) -> list[np.ndarray]:
    """The water surface at every level, like build_pyramid but averaged over the samples that
    have water (a coarse sample has water where at least `min_weight` of its tent filter does)."""
    out = [surface.astype(np.float32)]
    for _ in range(1, levels):
        prev = out[-1].astype(np.float64)
        has = ~np.isnan(prev)
        num = _tent(_tent(np.where(has, prev, 0.0), 0), 1)
        den = _tent(_tent(has.astype(np.float64), 0), 1)
        s = np.where(den >= min_weight, num / np.maximum(den, 1e-12), np.nan)
        out.append(s[::2, ::2].astype(np.float32))
    return out


def osm_waterways(cfg: WaterConfig, crs, rect: tuple[float, float, float, float], cache_dir: Path) -> tuple[list[np.ndarray], np.ndarray, str]:
    """OSM river lines (for bridging) and waterfall nodes inside the projected `rect` (min x,
    min y, max x, max y), in projected coordinates, and the extract's date. Read from the
    country extract and cached as JSON per extract date and rectangle."""
    from pyproj import Transformer

    from . import osmpbf

    osm = cfg.osm or {}
    path = osmpbf.extract(osm["extract"], cache_dir)
    stamp = osmpbf.timestamp(path)
    bridge, falls = set(osm.get("bridge", ["river", "stream"])), set(osm.get("falls", ["waterfall"]))
    key = hashlib.sha1(json.dumps([stamp, list(rect), sorted(bridge), sorted(falls)]).encode()).hexdigest()[:12]
    cached = cache_dir / f"osm-water-{key}.json"
    if cached.exists():
        raw = json.loads(cached.read_text(encoding="utf-8"))
    else:
        to_ll = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
        x0, y0, x1, y1 = rect
        lon, lat = to_ll.transform([x0, x1, x0, x1], [y0, y0, y1, y1])
        bbox = (min(lon) - 0.01, min(lat) - 0.01, max(lon) + 0.01, max(lat) + 0.01)
        print("  reading OSM waterways from the extract ...")
        ways = osmpbf.query(path, lambda t: t.get("waterway") in bridge, bbox)
        pts = osmpbf.points(path, lambda t: t.get("waterway") in falls or t.get("natural") in falls, bbox)
        raw = {
            "lines": [[[p["lon"], p["lat"]] for p in w["geometry"]] for w in ways if w.get("type") == "way"],
            "falls": [[p["lon"], p["lat"]] for p in pts if "lon" in p],
        }
        cached.write_text(json.dumps(raw), encoding="utf-8", newline="\n")
    to_dst = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    lines = []
    for ln in raw["lines"]:
        a = np.asarray(ln, dtype=np.float64)
        x, y = to_dst.transform(a[:, 0], a[:, 1])
        lines.append(np.stack([x, y], axis=1))
    f = np.asarray(raw["falls"], dtype=np.float64).reshape(-1, 2)
    fx, fy = to_dst.transform(f[:, 0], f[:, 1]) if len(f) else (np.zeros(0), np.zeros(0))
    print(f"  OSM waterways: {len(lines)} lines, {len(f)} waterfalls ({stamp})")
    return lines, np.stack([np.asarray(fx), np.asarray(fy)], axis=1), stamp


def water_manifest(cfg: WaterConfig, downloaded: str = "") -> dict:
    """The manifest's `water` block: how the beds were made (they are estimates, not data), and the
    credit for OSM's waterways if they were used."""
    out: dict = {
        "beds": "estimated: the DEM holds the water surface of lakes and rivers and no data below sea level",
        "shoreSlope": cfg.shore_slope,
        "maxDepth": cfg.max_depth_m,
        "seaSlope": cfg.sea_slope,
    }
    if cfg.osm and downloaded:
        o = cfg.osm
        out["sources"] = [{"dataset": o["dataset"], "attribution": o["attribution"], "license": o["license"],
                           "licenseUrl": o["license_url"], "url": o["url"], "downloaded": downloaded}]
    return out
