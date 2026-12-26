"""Lakes, rivers and the sea: estimated beds carved into the elevation grid, and a water-surface
layer for the tiles (configuration and rules: pipeline/water/water.json).

ÍslandsDEM holds the surface of lakes and rivers (the lidar sees the water) and no data below sea
level, which the pipeline fills with a flat fallback elevation. `water_step` therefore:

- finds the sea (missing data or sea-like land cover at or below sea level) and inland water
  (the land cover's water classes elsewhere);
- takes the inland water surface from the DEM, smoothed over the water samples only, and never
  lower than just above sea level (where the game's sea plane takes over);
- lowers the ground under inland water with the distance to the shore (as the game used to
  estimate the car's water depth), except on road corridors (fords);
- slopes the sea fill down from the coast to the fallback elevation;
- carries the surface a ring of samples beyond the shore, so that the drawn shoreline is where the
  surface meets the banks (the game draws water where it lies above the ground).

Every step looks at most a few hundred metres around a sample, well within a root tile's margin,
so neighbouring root tiles get identical results. Pure NumPy and SciPy.
"""

from __future__ import annotations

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
    smooth_cells: int = 2
    """The inland surface is the mean of the water samples within this many cells."""
    ring_cells: int = 1
    """Samples beyond the shore that carry the surface (hidden under the banks)."""
    min_above_sea_m: float = 0.1


def load_water(path: str | Path) -> WaterConfig:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    raw.pop("$comment", None)
    return WaterConfig(**raw)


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
) -> np.ndarray:
    """Lowers `cur` (float64, in place) under lakes, rivers and the sea fill, and returns the water
    surface (float32, NaN where there is none). All arrays are one padded base-level window:
    `materials` the land-cover ids, `missing` where the DEM had no data, `keep` where the ground
    must not be lowered (road corridors), `names` the material names."""
    inland_ids = [names.index(n) for n in cfg.inland_materials if n in names]
    sea_ids = [names.index(n) for n in cfg.sea_materials if n in names]
    low = cur <= sea_level + cfg.sea_margin_m
    sea = low & (missing | np.isin(materials, sea_ids))
    inland = np.isin(materials, inland_ids) & ~sea & ~missing
    surface = np.full(cur.shape, np.nan, dtype=np.float32)

    if inland.any():
        k = 2 * cfg.smooth_cells + 1
        num = ndimage.uniform_filter(np.where(inland, cur, 0.0), k, mode="nearest")
        den = ndimage.uniform_filter(inland.astype(np.float64), k, mode="nearest")
        level = np.maximum(num / np.maximum(den, 1e-12), sea_level + cfg.min_above_sea_m)
        surface[inland] = level[inland]
        # Distance from each water sample to the nearest dry one (the sea counts as water: a
        # river mouth stays deep); the shore lies half a cell beyond the last water sample.
        water = inland | sea
        if (~water).any():
            dist = ndimage.distance_transform_edt(water) * res
        else:
            dist = np.full(cur.shape, np.inf)
        depth = np.clip(cfg.shore_slope * (dist - 0.5 * res), 0.0, cfg.max_depth_m)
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
        surface[grow] = (num[grow] / den[grow]).astype(np.float32)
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


def water_manifest(cfg: WaterConfig) -> dict:
    """The manifest's `water` block: how the beds were made (they are estimates, not data)."""
    return {
        "beds": "estimated: the DEM holds the water surface of lakes and rivers and no data below sea level",
        "shoreSlope": cfg.shore_slope,
        "maxDepth": cfg.max_depth_m,
        "seaSlope": cfg.sea_slope,
    }
