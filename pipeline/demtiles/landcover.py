"""Land cover: habitat classes → one material id per terrain sample at every pyramid level.

The class raster (e.g. Vistgerðakort Íslands, 5 m) is fetched from a WCS 2.0 service in blocks,
cached, and reprojected with nearest-neighbour onto a "fine" lattice at half the base sample
spacing whose pixel centres include every base sample position. Classes are mapped to material
ids (see pipeline/landcover/*.json), and each level-L sample takes the most common material in
its footprint (a window of 2^(L+1)+1 fine pixels centred on the sample), so coarse levels show
the dominant cover rather than an aliased point sample.
"""

from __future__ import annotations

import json
import math
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import rasterio
from pyproj import CRS, Transformer
from rasterio.windows import Window

from .grid import RegionGrid


@dataclass
class LandcoverConfig:
    dataset: str
    attribution: str
    license: str
    license_url: str
    url: str
    wcs_url: str
    coverage: str
    crs: str
    resolution: float
    nodata: int
    max_request_px: int
    materials: list[str]
    lut: np.ndarray
    """Class value (0–255) → material id."""


def load_landcover(path: str | Path) -> LandcoverConfig:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    materials = list(raw["materials"])
    if materials[0] != "none" or len(materials) > 255:
        raise ValueError("materials must start with 'none' and have at most 255 entries")
    lut = np.zeros(256, dtype=np.uint8)
    for value, cls in raw["classes"].items():
        lut[int(value)] = materials.index(cls["material"])
    w = raw["wcs"]
    return LandcoverConfig(
        dataset=raw["dataset"],
        attribution=raw["attribution"],
        license=raw["license"],
        license_url=raw["license_url"],
        url=raw["url"],
        wcs_url=w["url"],
        coverage=w["coverage"],
        crs=w["crs"],
        resolution=float(w["resolution"]),
        nodata=int(w["nodata"]),
        max_request_px=int(w.get("max_request_px", 4096)),
        materials=materials,
        lut=lut,
    )


def _fetch_block(lc: LandcoverConfig, x0: float, y0: float, x1: float, y1: float, cache_dir: Path) -> Path:
    """One block of the class raster (deflate-compressed GeoTIFF on the service's native lattice)."""
    name = f"lcb-{lc.coverage}-{x0:.0f}_{y0:.0f}_{x1:.0f}_{y1:.0f}.tif"
    path = cache_dir / name
    if path.exists():
        return path
    query = urllib.parse.urlencode(
        [
            ("service", "WCS"),
            ("version", "2.0.1"),
            ("request", "GetCoverage"),
            ("coverageId", lc.coverage),
            ("format", "image/tiff"),
            ("subset", f"X({x0},{x1})"),
            ("subset", f"Y({y0},{y1})"),
            ("geotiff:compression", "DEFLATE"),
        ]
    )
    print(f"  fetching land cover block {x0:.0f},{y0:.0f} .. {x1:.0f},{y1:.0f}")
    req = urllib.request.Request(f"{lc.wcs_url}?{query}", headers={"User-Agent": "hringurinn-terrain-pipeline"})
    with urllib.request.urlopen(req, timeout=600) as res:
        data = res.read()
    if not data.startswith((b"II*\x00", b"MM\x00*")):
        raise RuntimeError(f"WCS did not return a GeoTIFF: {data[:300]!r}")
    cache_dir.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".part")
    tmp.write_bytes(data)
    tmp.replace(path)
    return path


# Source coordinates are computed exactly (pyproj) on a coarse lattice of nodes every NODE fine
# pixels, anchored to the frame, and interpolated bilinearly in between (the projection change is
# smooth: the error is far below a millimetre). Because the nodes and the interpolation depend only
# on a pixel's position in the frame, every root tile picks the same source pixel for a shared
# sample, which keeps tile edges identical across root tiles.
NODE = 32
STRIP = 256


def fine_materials(lc: LandcoverConfig, grid: RegionGrid, pad: int, cache_dir: Path, frame: RegionGrid | None = None) -> np.ndarray:
    """Material ids on the fine lattice (half the base spacing) covering the padded root tile.

    Element [b, a] lies at X = origin_x + (a/2 - pad) * res, Y = origin_y - (b/2 - pad) * res.
    Nearest-neighbour sampling of the class raster, fetched in blocks on a fixed lattice.
    """
    frame = frame or grid
    res = grid.resolution
    f = res / 2
    width = 2 * (grid.cells_x + 2 * pad) + 1
    height = 2 * (grid.cells_y + 2 * pad) + 1
    # Fine-lattice index of element [0, 0] in the frame (integers).
    gi0 = int(round((grid.origin_x - pad * res - frame.origin_x) / f))
    gj0 = int(round((frame.origin_y - (grid.origin_y + pad * res)) / f))
    n0i, n1i = math.floor(gi0 / NODE), math.floor((gi0 + width - 1) / NODE) + 1
    n0j, n1j = math.floor(gj0 / NODE), math.floor((gj0 + height - 1) / NODE) + 1
    src_crs = CRS.from_user_input(lc.crs)
    to_src = Transformer.from_crs(frame.crs, src_crs, always_xy=True)
    ni = np.arange(n0i, n1i + 1)
    nj = np.arange(n0j, n1j + 1)
    nx, ny = np.meshgrid(frame.origin_x + ni * NODE * f, frame.origin_y - nj * NODE * f)
    sx_nodes, sy_nodes = to_src.transform(nx, ny)

    margin = 4 * lc.resolution
    bx0, by0 = sx_nodes.min() - margin, sy_nodes.min() - margin
    bx1, by1 = sx_nodes.max() + margin, sy_nodes.max() + margin
    block = lc.max_request_px * lc.resolution
    blocks = []
    for y0 in np.arange(math.floor(by0 / block) * block, by1, block):
        for x0 in np.arange(math.floor(bx0 / block) * block, bx1, block):
            path = _fetch_block(lc, float(x0), float(y0), float(x0 + block), float(y0 + block), cache_dir)
            blocks.append(rasterio.open(path))

    classes = np.zeros((height, width), dtype=np.uint8)
    gi = gi0 + np.arange(width)
    ci = gi // NODE - n0i
    u = (gi % NODE) / NODE
    try:
        for r0 in range(0, height, STRIP):
            gj = gj0 + np.arange(r0, min(height, r0 + STRIP))
            cj = (gj // NODE - n0j)[:, None]
            v = ((gj % NODE) / NODE)[:, None]

            def interp(a: np.ndarray) -> np.ndarray:
                return (a[cj, ci] * (1 - u) + a[cj, ci + 1] * u) * (1 - v) + (a[cj + 1, ci] * (1 - u) + a[cj + 1, ci + 1] * u) * v

            sx, sy = interp(sx_nodes), interp(sy_nodes)
            out = classes[r0 : r0 + len(gj)]
            for ds in blocks:
                t = ds.transform
                col = np.floor((sx - t.c) / t.a).astype(np.int64)
                row = np.floor((sy - t.f) / t.e).astype(np.int64)
                inside = (col >= 0) & (col < ds.width) & (row >= 0) & (row < ds.height)
                if not inside.any():
                    continue
                c0, c1 = int(col[inside].min()), int(col[inside].max()) + 1
                q0, q1 = int(row[inside].min()), int(row[inside].max()) + 1
                data = ds.read(1, window=Window(c0, q0, c1 - c0, q1 - q0))
                val = data[row[inside] - q0, col[inside] - c0]
                val[val == lc.nodata] = 0
                out[inside] = val
    finally:
        for ds in blocks:
            ds.close()
    return lc.lut[classes]


def material_pyramid(fine: np.ndarray, levels: int, material_count: int) -> list[np.ndarray]:
    """Majority material in each sample's footprint, for every level (shapes match the height pyramid)."""
    H, W = fine.shape
    best_count: list[np.ndarray] = []
    best_id: list[np.ndarray] = []
    rows_cols = []
    for level in range(levels):
        step = 2 ** (level + 1)
        r = 2**level
        rows = np.arange(0, H, step)
        cols = np.arange(0, W, step)
        r0, r1 = np.clip(rows - r, 0, H), np.clip(rows + r + 1, 0, H)
        c0, c1 = np.clip(cols - r, 0, W), np.clip(cols + r + 1, 0, W)
        rows_cols.append((r0, r1, c0, c1))
        best_count.append(np.full((len(rows), len(cols)), -1, dtype=np.int32))
        best_id.append(np.zeros((len(rows), len(cols)), dtype=np.uint8))

    present = np.unique(fine)
    integral = np.zeros((H + 1, W + 1), dtype=np.int32)
    for m in present:
        np.cumsum(np.cumsum(fine == m, axis=0, dtype=np.int32), axis=1, out=integral[1:, 1:])
        for level in range(levels):
            r0, r1, c0, c1 = rows_cols[level]
            count = (
                integral[np.ix_(r1, c1)] - integral[np.ix_(r0, c1)] - integral[np.ix_(r1, c0)] + integral[np.ix_(r0, c0)]
            )
            better = count > best_count[level]
            best_count[level][better] = count[better]
            best_id[level][better] = m
    assert all(int(m) < material_count for m in present)
    return best_id
