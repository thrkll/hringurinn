"""Region configuration (one JSON file per region in pipeline/regions/)."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class SourceConfig:
    path: str
    """Local file path or GDAL virtual path (e.g. /vsicurl/https://...)."""
    crs: str | None = None
    """Override for the source CRS, for files whose embedded CRS is unnamed but equivalent."""
    dataset: str = ""
    attribution: str = ""
    license: str = ""
    license_url: str = ""
    url: str = ""


@dataclass
class RegionConfig:
    name: str
    title: str
    source: SourceConfig
    target_crs: str
    resolution_m: float
    tile_cells: int
    levels: int
    output: str
    center_lonlat: tuple[float, float] | None = None
    size_m: tuple[float, float] | None = None
    bounds_lonlat: tuple[float, float, float, float] | None = None
    spawn_lonlat: tuple[float, float] | None = None
    spawn_heading_deg: float = 0.0
    fill_max_search_px: int = 4
    fallback_elevation_m: float = -20.0
    sea_level_m: float = 0.0
    landcover: str | None = None
    """Land-cover definition file (e.g. landcover/vistgerdir.json), relative to the pipeline folder."""
    roads: str | None = None
    """Road definition file (e.g. roads/vegagerdin.json), relative to the pipeline folder."""
    streets: str | None = None
    """Town streets supplementing the roads (e.g. roads/osm-streets.json; see demtiles/roads.py)."""
    bridges: str | None = None
    """Bridge spans on the roads (e.g. bridges/vegagerdin.json; see demtiles/bridges.py)."""
    water: str | None = None
    """Lakes, rivers and the sea (e.g. water/water.json; see demtiles/water.py). Needs land cover."""
    bareground: str | None = None
    """Take buildings and trees out of the source surface first (e.g. bareground/bareground.json;
    see demtiles/bareground.py)."""
    flatten_roads: bool = True
    """Flatten road corridors into the elevation grid (see demtiles/roads.py)."""
    height_scales: list[float] = field(
        default_factory=lambda: [0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1.0]
    )
    frame: str = "region"
    """"region": the grid is centred on the region (center/bounds); "source": the grid is the source
    raster's own lattice (one fixed frame for the whole country, so worlds can grow)."""
    roots: tuple[int, int, int, int] | None = None
    """With frame "source": the root tiles to build, [x0, y0, x1, y1] inclusive (frame root indices)."""
    margin_cells: int = 128
    """Overlap (base samples) read around each root tile so that neighbouring root tiles agree."""
    encoding: dict | None = None
    """Optional fixed height encoding {"scale": ..., "offset": ...} (default: chosen from the data)."""

    @property
    def root_cells(self) -> int:
        """Size of a root (coarsest level) tile in base-resolution cells."""
        return self.tile_cells * 2 ** (self.levels - 1)


def load_region(path: str | Path) -> RegionConfig:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    src = SourceConfig(**raw.pop("source"))
    for key in ("center_lonlat", "size_m", "bounds_lonlat", "spawn_lonlat", "roots"):
        if raw.get(key) is not None:
            raw[key] = tuple(raw[key])
    nodata = raw.pop("nodata", {})
    if "max_search_px" in nodata:
        raw["fill_max_search_px"] = int(nodata["max_search_px"])
    if "fallback_elevation_m" in nodata:
        raw["fallback_elevation_m"] = float(nodata["fallback_elevation_m"])
    raw.pop("$comment", None)
    cfg = RegionConfig(source=src, **raw)
    if cfg.frame == "source":
        if cfg.roots is None:
            raise ValueError('frame "source" needs "roots": [x0, y0, x1, y1]')
    elif cfg.frame != "region":
        raise ValueError('frame must be "region" or "source"')
    elif cfg.bounds_lonlat is None and (cfg.center_lonlat is None or cfg.size_m is None):
        raise ValueError("Region needs either bounds_lonlat or center_lonlat + size_m")
    if cfg.margin_cells % 2 ** (cfg.levels - 1) or cfg.margin_cells < 4 * 2 ** (cfg.levels - 1):
        raise ValueError("margin_cells must be a multiple of 2^(levels-1) and at least 4 × that")
    if cfg.levels < 1 or cfg.tile_cells < 8 or cfg.tile_cells & (cfg.tile_cells - 1):
        raise ValueError("tile_cells must be a power of two >= 8 and levels >= 1")
    return cfg
