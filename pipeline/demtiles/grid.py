"""The region sample grid.

Elevation samples are *points* on a regular lattice in the target CRS. Sample (i, j) of the base
level lies at:

    X = origin_x + i * resolution      (i increases eastwards)
    Y = origin_y - j * resolution      (j increases southwards)

so (origin_x, origin_y) is the north-west corner sample of the region. Level L of the pyramid
keeps every 2**L-th base sample position. A tile at level L covers `tile_cells` cells, i.e.
`tile_cells + 1` samples per axis, and shares its edge samples with its neighbours.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from pyproj import CRS, Transformer

from .config import RegionConfig


@dataclass(frozen=True)
class RegionGrid:
    crs: CRS
    resolution: float
    origin_x: float
    origin_y: float
    cells_x: int
    cells_y: int
    tile_cells: int
    levels: int

    @property
    def root_cells(self) -> int:
        return self.tile_cells * 2 ** (self.levels - 1)

    @property
    def root_tiles_x(self) -> int:
        return self.cells_x // self.root_cells

    @property
    def root_tiles_y(self) -> int:
        return self.cells_y // self.root_cells

    def root_grid(self, rx: int, ry: int) -> "RegionGrid":
        """The grid of one root tile (same lattice, origin at the root tile's north-west sample)."""
        size = self.root_cells * self.resolution
        return RegionGrid(
            crs=self.crs,
            resolution=self.resolution,
            origin_x=self.origin_x + rx * size,
            origin_y=self.origin_y - ry * size,
            cells_x=self.root_cells,
            cells_y=self.root_cells,
            tile_cells=self.tile_cells,
            levels=self.levels,
        )

    def tiles_at(self, level: int) -> tuple[int, int]:
        step = self.tile_cells * 2**level
        return self.cells_x // step, self.cells_y // step

    @property
    def bounds(self) -> tuple[float, float, float, float]:
        """(min_x, min_y, max_x, max_y) of the sample lattice."""
        return (
            self.origin_x,
            self.origin_y - self.cells_y * self.resolution,
            self.origin_x + self.cells_x * self.resolution,
            self.origin_y,
        )


def _snap(value: float, res: float, offset: float) -> float:
    return math.floor((value - offset) / res + 0.5) * res + offset


def build_grid(cfg: RegionConfig, source_crs: CRS, source_transform, source_res: float, source_shape: tuple[int, int] = (0, 0)) -> RegionGrid:
    """The frame grid. With cfg.frame == "source" it is the source raster's own lattice (origin at
    the centre of its north-west pixel, extent rounded up to whole root tiles), otherwise a grid
    centred on the region and snapped to the source lattice."""
    crs = CRS.from_user_input(cfg.target_crs)
    if cfg.frame == "source":
        res = float(cfg.resolution_m)
        if CRS.from_user_input(source_crs) != crs or abs(source_res - res) > 1e-9:
            raise ValueError('frame "source" needs a source already in target_crs at resolution_m')
        rows, cols = source_shape
        return RegionGrid(
            crs=crs,
            resolution=res,
            origin_x=source_transform.c + res / 2,
            origin_y=source_transform.f - res / 2,
            cells_x=math.ceil((cols - 1) / cfg.root_cells) * cfg.root_cells,
            cells_y=math.ceil((rows - 1) / cfg.root_cells) * cfg.root_cells,
            tile_cells=cfg.tile_cells,
            levels=cfg.levels,
        )
    to_proj = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    res = float(cfg.resolution_m)
    root = cfg.root_cells * res

    if cfg.bounds_lonlat is not None:
        w, s, e, n = cfg.bounds_lonlat
        lons = np.concatenate([np.linspace(w, e, 21), np.full(21, e), np.linspace(e, w, 21), np.full(21, w)])
        lats = np.concatenate([np.full(21, s), np.linspace(s, n, 21), np.full(21, n), np.linspace(n, s, 21)])
        xs, ys = to_proj.transform(lons, lats)
        cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
        width, height = max(xs) - min(xs), max(ys) - min(ys)
    else:
        cx, cy = to_proj.transform(*cfg.center_lonlat)
        width, height = cfg.size_m

    roots_x = max(1, math.ceil(width / root - 1e-9))
    roots_y = max(1, math.ceil(height / root - 1e-9))

    # Align samples with source pixel centres when the source is already on the target lattice,
    # so the base level is an exact copy of the official data (no resampling).
    offset_x = offset_y = 0.0
    if CRS.from_user_input(source_crs) == crs and abs(source_res - res) < 1e-9:
        offset_x = (source_transform.c + res / 2) % res
        offset_y = (source_transform.f - res / 2) % res

    origin_x = _snap(cx - roots_x * root / 2, res, offset_x)
    origin_y = _snap(cy + roots_y * root / 2, res, offset_y)
    return RegionGrid(
        crs=crs,
        resolution=res,
        origin_x=origin_x,
        origin_y=origin_y,
        cells_x=roots_x * cfg.root_cells,
        cells_y=roots_y * cfg.root_cells,
        tile_cells=cfg.tile_cells,
        levels=cfg.levels,
    )
