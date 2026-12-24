"""Reading the source DEM onto the region grid (with reprojection and nodata handling)."""

from __future__ import annotations

import hashlib
from pathlib import Path

import numpy as np
import rasterio
from affine import Affine
from pyproj import CRS
from rasterio.env import Env
from rasterio.warp import Resampling, reproject

try:
    from rasterio.fill import fillnodata
except ImportError as err:  # e.g. the compiled module blocked by an application control policy
    fillnodata = None
    _FILL_ERROR = str(err)

from .grid import RegionGrid

# Options that make remote (/vsicurl/) reads of tiled GeoTIFFs efficient: only the HTTP range
# requests for the blocks that intersect the region are issued.
GDAL_ENV = dict(
    GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
    CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif,.tiff,.vrt",
    GDAL_HTTP_MULTIRANGE="YES",
    GDAL_HTTP_MERGE_CONSECUTIVE_RANGES="YES",
    GDAL_HTTP_MAX_RETRY="5",
    GDAL_HTTP_RETRY_DELAY="2",
    VSI_CACHE="TRUE",
    VSI_CACHE_SIZE=str(256 * 1024 * 1024),
)


def open_source(path: str):
    """Open the source raster inside a GDAL environment suited to remote reads."""
    env = Env(**GDAL_ENV)
    env.__enter__()
    try:
        return env, rasterio.open(path)
    except Exception:
        env.__exit__(None, None, None)
        raise


def read_padded_grid(ds, grid: RegionGrid, cache_dir: Path, source_crs: CRS | None, pad: int) -> np.ndarray:
    """Return float32 elevations on the padded base grid, NaN where the source has no data.

    Array shape is (cells_y + 1 + 2P, cells_x + 1 + 2P) with P = `pad`; element [b, a] is the
    sample at X = origin_x + (a - P) * res, Y = origin_y - (b - P) * res.
    """
    res = grid.resolution
    width = grid.cells_x + 1 + 2 * pad
    height = grid.cells_y + 1 + 2 * pad
    # rasterio uses pixel-is-area: centre of pixel (a, b) is the sample position above.
    dst_transform = Affine(res, 0, grid.origin_x - (pad + 0.5) * res, 0, -res, grid.origin_y + (pad + 0.5) * res)

    src_crs = source_crs or CRS.from_user_input(ds.crs)
    same_lattice = (
        src_crs == grid.crs
        and abs(ds.res[0] - res) < 1e-9
        and abs(((dst_transform.c - ds.transform.c) / res) % 1) < 1e-6
        and abs(((dst_transform.f - ds.transform.f) / res) % 1) < 1e-6
    )
    if same_lattice:
        resampling = Resampling.nearest  # exact copy of source pixels
    elif res > ds.res[0] * 1.5:
        resampling = Resampling.average
    else:
        resampling = Resampling.bilinear

    key = hashlib.sha1(
        repr((ds.name, src_crs.to_wkt(), tuple(dst_transform), width, height, grid.crs.to_wkt(), resampling.name)).encode()
    ).hexdigest()[:16]
    cache_file = cache_dir / f"grid-{key}.npy"
    if cache_file.exists():
        print(f"  using cached source window {cache_file}")
        return np.load(cache_file)

    print(f"  reading {width}x{height} samples ({resampling.name}) from {ds.name} ...")
    dst = np.full((height, width), np.nan, dtype=np.float32)
    reproject(
        source=rasterio.band(ds, 1),
        destination=dst,
        src_crs=src_crs.to_wkt(),
        src_transform=ds.transform,
        src_nodata=ds.nodata,
        dst_transform=dst_transform,
        dst_crs=grid.crs.to_wkt(),
        dst_nodata=np.nan,
        resampling=resampling,
        num_threads=4,
    )
    # Guard against sentinel values that slipped through (e.g. -3.4e38 without a nodata tag).
    dst[(dst < -12000) | (dst > 9000)] = np.nan
    cache_dir.mkdir(parents=True, exist_ok=True)
    np.save(cache_file, dst)
    return dst


def fill_missing(elev: np.ndarray, max_search_px: int, fallback: float) -> tuple[np.ndarray, np.ndarray]:
    """Close small gaps by interpolation; set the rest (e.g. open sea) to `fallback`.

    Returns (filled elevations, boolean mask of samples that were filled).
    """
    missing = ~np.isfinite(elev)
    out = elev.copy()
    if missing.any() and max_search_px > 0 and (~missing).any() and fillnodata is None:
        out = _fill_rays(out, missing, max_search_px)
    elif missing.any() and max_search_px > 0 and (~missing).any():
        tmp = np.where(missing, 0, out).astype(np.float32)
        valid = (~missing).astype(np.uint8)
        out = fillnodata(tmp, mask=valid, max_search_distance=max_search_px, smoothing_iterations=0)
        # fillnodata leaves pixels beyond the search distance untouched. Detect them by filling
        # an indicator image (1 = valid, 0 = missing): reachable pixels become 1.
        reach = fillnodata(valid.astype(np.float32), mask=valid, max_search_distance=max_search_px, smoothing_iterations=0)
        still = missing & (reach < 0.5)
        out = out.astype(np.float32)
        out[still] = np.nan
    remaining = ~np.isfinite(out)
    out[remaining] = fallback
    return out, missing


_WARNED = False


def _fill_rays(elev: np.ndarray, missing: np.ndarray, max_px: int) -> np.ndarray:
    """Fallback for rasterio's fillnodata when its compiled module cannot be loaded, after GDAL's
    algorithm without smoothing: each missing sample takes the inverse-distance-squared mean of
    the nearest valid sample in each of its four quadrants within `max_px` samples (Euclidean).
    Samples with none in reach stay NaN."""
    global _WARNED
    if not _WARNED:
        print(f"  note: rasterio.fill unavailable ({_FILL_ERROR}); filling gaps with the NumPy fallback")
        _WARNED = True
    h, w = elev.shape
    p = max_px
    val = np.pad(np.where(missing, 0.0, elev).astype(np.float64), p)
    ok = np.pad(~missing, p)
    num = np.zeros((h, w))
    den = np.zeros((h, w))
    # Quadrants as half-open sectors (each offset in exactly one), offsets nearest first.
    quads = ([], [], [], [])
    for dy in range(-p, p + 1):
        for dx in range(-p, p + 1):
            d2 = dx * dx + dy * dy
            if d2 == 0 or d2 > p * p:
                continue
            q = 0 if dx > 0 and dy >= 0 else 1 if dx <= 0 and dy > 0 else 2 if dx < 0 and dy <= 0 else 3
            quads[q].append((d2, dy, dx))
    for offs in quads:
        found = np.zeros((h, w), dtype=bool)
        for d2, dy, dx in sorted(offs):
            v_ok = ok[p + dy : p + dy + h, p + dx : p + dx + w] & ~found
            if not v_ok.any():
                continue
            wgt = v_ok / float(d2)
            num += wgt * val[p + dy : p + dy + h, p + dx : p + dx + w]
            den += wgt
            found |= v_ok
    out = elev.astype(np.float32).copy()
    fill = missing & (den > 0)
    out[fill] = (num[fill] / den[fill]).astype(np.float32)
    out[missing & ~(den > 0)] = np.nan
    return out
