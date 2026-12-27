"""Encoding terrain tiles and writing the manifest."""

from __future__ import annotations

import gzip
import json
import math
import shutil
from pathlib import Path

from typing import TYPE_CHECKING

import numpy as np

from . import FORMAT_NAME, FORMAT_VERSION

if TYPE_CHECKING:  # not imported at run time: the tile code needs neither pyproj nor rasterio
    from .config import RegionConfig
    from .grid import RegionGrid
    from .landcover import LandcoverConfig

APRON = 1  # extra sample ring around each tile, used for seamless normals
NODATA_CODE = 65535  # heights: reserved (the pipeline always fills); water layer: no water
TILE_PATH = "{z}/{x}_{y}.bin"


def choose_encoding(levels: list[np.ndarray], scales: list[float]) -> tuple[float, float, float, float]:
    lo = float(min(np.nanmin(a) for a in levels))
    hi = float(max(np.nanmax(a) for a in levels))
    offset = math.floor(lo) - 1.0
    for scale in sorted(scales):
        if (hi - offset) / scale <= NODATA_CODE - 1:
            return scale, offset, lo, hi
    raise ValueError(f"Elevation range {lo}..{hi} does not fit in 16 bits with scales {scales}")


def encode(a: np.ndarray, scale: float, offset: float) -> np.ndarray:
    """Heights to codes; NaN (no water, in the water layer) to NODATA_CODE."""
    a = a.astype(np.float64)
    q = np.clip(np.rint((np.nan_to_num(a) - offset) / scale), 0, NODATA_CODE - 1)
    return np.where(np.isnan(a), NODATA_CODE, q).astype("<u2")


def predict(q: np.ndarray) -> np.ndarray:
    """2D predictor: each value minus (left + up - upleft), modulo 2^16. Row 0 and column 0 use
    their single neighbour; the first value is stored as is. Inverted by `unpredict`."""
    a = q.astype(np.int64)
    p = np.zeros_like(a)
    p[0, 1:] = a[0, :-1]
    p[1:, 0] = a[:-1, 0]
    p[1:, 1:] = a[1:, :-1] + a[:-1, 1:] - a[:-1, :-1]
    return ((a - p) % 65536).astype(np.uint16)


def unpredict(d: np.ndarray) -> np.ndarray:
    a = d.astype(np.int64)
    out = np.zeros_like(a)
    n_rows, n_cols = a.shape
    out[0] = np.cumsum(a[0]) % 65536
    for j in range(1, n_rows):
        # out[j, i] = d + out[j, i-1] + out[j-1, i] - out[j-1, i-1]  => prefix sum of (d + up - upleft)
        row = a[j].copy()
        row[0] += out[j - 1, 0]
        row[1:] += out[j - 1, 1:] - out[j - 1, :-1]
        out[j] = np.cumsum(row) % 65536
    return out.astype(np.uint16)


def encode_tile(q: np.ndarray, materials: np.ndarray | None, water: np.ndarray | None = None) -> bytes:
    """Tile file (format v4): gzip of [low bytes][high bytes] of the predicted heights, then the
    material ids (one byte per sample) if the region has land cover, then [low bytes][high bytes]
    of the water surface codes (not predicted; NODATA_CODE where there is no water) if it has a
    water layer (which needs the land cover)."""
    d = predict(q)
    parts = [(d & 0xFF).astype(np.uint8).tobytes(), (d >> 8).astype(np.uint8).tobytes()]
    if materials is not None:
        parts.append(materials.astype(np.uint8).tobytes())
        if water is not None:
            w = water.astype(np.uint16)
            parts += [(w & 0xFF).astype(np.uint8).tobytes(), (w >> 8).astype(np.uint8).tobytes()]
    return gzip.compress(b"".join(parts), compresslevel=9, mtime=0)


def decode_tile(data: bytes, n: int) -> tuple[np.ndarray, np.ndarray | None, np.ndarray | None]:
    """Height codes, material ids (or None) and water surface codes (or None) of a tile file."""
    raw = gzip.decompress(data)
    planes = np.frombuffer(raw, dtype=np.uint8)
    c = n * n
    lo, hi = planes[:c], planes[c : 2 * c]
    q = unpredict((lo.astype(np.uint16) | (hi.astype(np.uint16) << 8)).reshape(n, n))
    mats = planes[2 * c : 3 * c].reshape(n, n) if len(planes) >= 3 * c else None
    water = None
    if len(planes) >= 5 * c:
        water = (planes[3 * c : 4 * c].astype(np.uint16) | (planes[4 * c : 5 * c].astype(np.uint16) << 8)).reshape(n, n)
    return q, mats, water


def tile_window(level_pad: int, tx: int, ty: int, tile_cells: int) -> tuple[slice, slice]:
    """Rows/cols of a tile's samples (including the apron) within a padded level array."""
    r0 = ty * tile_cells + level_pad - APRON
    c0 = tx * tile_cells + level_pad - APRON
    n = tile_cells + 1 + 2 * APRON
    return slice(r0, r0 + n), slice(c0, c0 + n)


ROOT_PATH = "roots/{x}_{y}.json"


def prepare_output(out_dir: Path) -> None:
    if out_dir.exists():
        if not (out_dir / "manifest.json").exists() and any(out_dir.iterdir()):
            raise RuntimeError(f"Refusing to overwrite non-terrain directory {out_dir}")
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True)


def write_root_tiles(
    frame: RegionGrid,
    rx: int,
    ry: int,
    pyramid: list[np.ndarray],
    filled: list[np.ndarray],
    pad: int,
    out_dir: Path,
    scale: float,
    offset: float,
    fallback: float,
    materials: list[np.ndarray] | None = None,
    water: list[np.ndarray] | None = None,
) -> tuple[dict[str, list[list[float]]], int]:
    """Write every tile of root tile (rx, ry) at every level from its padded window arrays
    (heights, materials and the water surface, NaN where there is none).

    Tiles that are entirely filled with the fallback elevation (open sea), apron included, are not
    written: the game treats a missing tile as sea. Returns ({level: entries}, bytes written).
    Tile indices are global (frame) indices.
    """
    T = frame.tile_cells
    top = frame.levels - 1
    tiles: dict[str, list[list[float]]] = {}
    total_bytes = 0
    for level, arr in enumerate(pyramid):
        lpad = pad >> level
        per_root = 2 ** (top - level)
        entries = []
        for ly in range(per_root):
            for lx in range(per_root):
                rows, cols = tile_window(lpad, lx, ly, T)
                mask = filled[level][rows, cols]
                if mask.all() and np.all(arr[rows, cols] == fallback):
                    continue  # open sea
                tx, ty = rx * per_root + lx, ry * per_root + ly
                q = encode(arr[rows, cols], scale, offset)
                core = q[APRON:-APRON, APRON:-APRON].astype(np.float64) * scale + offset
                filled_frac = float(mask[APRON:-APRON, APRON:-APRON].mean())
                path = out_dir / TILE_PATH.format(z=level, x=tx, y=ty)
                path.parent.mkdir(parents=True, exist_ok=True)
                data = encode_tile(
                    q,
                    materials[level][rows, cols] if materials is not None else None,
                    encode(water[level][rows, cols], scale, offset) if water is not None else None,
                )
                path.write_bytes(data)
                total_bytes += len(data)
                entries.append([tx, ty, round(float(core.min()), 2), round(float(core.max()), 2), round(filled_frac, 3)])
        if entries:
            tiles[str(level)] = entries
    return tiles, total_bytes


def write_root_manifest(out_dir: Path, rx: int, ry: int, tiles: dict) -> None:
    path = out_dir / ROOT_PATH.format(x=rx, y=ry)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"x": rx, "y": ry, "tileColumns": ["x", "y", "minHeight", "maxHeight", "filledFraction"], "tiles": tiles}, separators=(",", ":")), encoding="utf-8")


def write_manifest(
    cfg: RegionConfig,
    frame: RegionGrid,
    bounds: tuple[float, float, float, float],
    encoding: tuple[float, float],
    elevation: tuple[float, float],
    roots: list[list],
    spawn: dict,
    out_dir: Path,
    landcover: LandcoverConfig | None = None,
    roads: dict | None = None,
    water: dict | None = None,
    bare_ground: dict | None = None,
) -> dict:
    """The world index: grid, encoding, attributions and the list of root tiles (see the docs)."""
    from pyproj import Transformer

    to_geo = Transformer.from_crs(frame.crs, "EPSG:4326", always_xy=True)
    min_x, min_y, max_x, max_y = bounds
    edge = np.linspace(0, 1, 9)
    xs = np.concatenate([min_x + edge * (max_x - min_x), np.full(9, max_x), min_x + edge * (max_x - min_x), np.full(9, min_x)])
    ys = np.concatenate([np.full(9, min_y), min_y + edge * (max_y - min_y), np.full(9, max_y), min_y + edge * (max_y - min_y)])
    lons, lats = to_geo.transform(xs, ys)
    epsg = frame.crs.to_epsg()
    manifest = {
        "format": FORMAT_NAME,
        "version": FORMAT_VERSION,
        "name": cfg.name,
        "title": cfg.title,
        "crs": {
            "code": f"EPSG:{epsg}" if epsg else None,
            "name": frame.crs.name,
            "proj4": frame.crs.to_proj4(),
            "verticalDatum": "metres above mean sea level (source heights, unchanged)",
        },
        "source": {
            "dataset": cfg.source.dataset,
            "attribution": cfg.source.attribution,
            "license": cfg.source.license,
            "licenseUrl": cfg.source.license_url,
            "url": cfg.source.url,
            "file": cfg.source.path,
        },
        "grid": {
            "originX": frame.origin_x,
            "originY": frame.origin_y,
            "resolution": frame.resolution,
            "cellsX": frame.cells_x,
            "cellsY": frame.cells_y,
            "bounds": [min_x, min_y, max_x, max_y],
            "boundsLonLat": [round(float(min(lons)), 6), round(float(min(lats)), 6), round(float(max(lons)), 6), round(float(max(lats)), 6)],
        },
        "tiling": {
            "tileCells": frame.tile_cells,
            "apron": APRON,
            "levels": frame.levels,
            "rootTilesX": frame.root_tiles_x,
            "rootTilesY": frame.root_tiles_y,
            "path": TILE_PATH,
            "rootPath": ROOT_PATH,
            "sampleOrder": "row-major, north to south, west to east",
            "layers": (["height", "material"] if landcover else ["height"]) + (["water"] if landcover and water else []),
        },
        "encoding": {
            "type": "uint16",
            "byteOrder": "little",
            "scale": encoding[0],
            "offset": encoding[1],
            "noData": NODATA_CODE,
            "compression": "gzip",
            "predictor": "2d",
        },
        "elevation": {"min": round(elevation[0], 2), "max": round(elevation[1], 2)},
        "seaLevel": cfg.sea_level_m,
        "fallbackElevation": cfg.fallback_elevation_m,
        "landcover": None
        if landcover is None
        else {
            "dataset": landcover.dataset,
            "attribution": landcover.attribution,
            "license": landcover.license,
            "licenseUrl": landcover.license_url,
            "url": landcover.url,
            "materials": landcover.materials,
        },
        "roads": roads,
        "water": water if landcover else None,
        "bareGround": bare_ground,
        "spawn": spawn,
        "rootColumns": ["x", "y", "minHeight", "maxHeight", "filledFraction", "roads"],
        "roots": roots,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    return manifest


def verify_tiles(out_dir: Path, manifest: dict) -> None:
    """Check that neighbouring tiles agree on their shared edge samples and aprons (every layer),
    within and across root tiles. Only the outer two rows and columns of each tile are kept."""
    T = manifest["tiling"]["tileCells"]
    n = T + 1 + 2 * APRON
    want_materials = "material" in manifest["tiling"]["layers"]
    want_water = "water" in manifest["tiling"]["layers"]
    per_level: dict[str, list] = {}
    for r in manifest["roots"]:
        root = json.loads((out_dir / ROOT_PATH.format(x=r[0], y=r[1])).read_text(encoding="utf-8"))
        for level, entries in root["tiles"].items():
            per_level.setdefault(level, []).extend(entries)
    errors = 0
    checked = 0
    for level, entries in per_level.items():
        edges = {}
        for e in entries:
            x, y = e[0], e[1]
            q, mats, water = decode_tile((out_dir / TILE_PATH.format(z=level, x=x, y=y)).read_bytes(), n)
            if want_materials != (mats is not None) or want_water != (water is not None):
                raise RuntimeError(f"Tile {level}/{x}_{y}: layers do not match the manifest")
            layers = [a for a in (q, mats, water) if a is not None]
            # west: cols 0..2, east: cols -3.., north: rows 0..2, south: rows -3..
            edges[x, y] = [(a[:, :3].copy(), a[:, -3:].copy(), a[:3, :].copy(), a[-3:, :].copy()) for a in layers]
        for (x, y), layers_a in edges.items():
            for k, (_, east, _, south) in enumerate(layers_a):
                if (x + 1, y) in edges:
                    west = edges[x + 1, y][k][0]
                    # a's east edge == b's west edge; a's east apron == b's 2nd column; vice versa.
                    errors += int(not np.array_equal(east[:, 1], west[:, 1]))
                    errors += int(not np.array_equal(east[:, 2], west[:, 2]))
                    errors += int(not np.array_equal(east[:, 0], west[:, 0]))
                    checked += 1
                if (x, y + 1) in edges:
                    north = edges[x, y + 1][k][2]
                    errors += int(not np.array_equal(south[1, :], north[1, :]))
                    errors += int(not np.array_equal(south[2, :], north[2, :]))
                    errors += int(not np.array_equal(south[0, :], north[0, :]))
                    checked += 1
    if errors:
        raise RuntimeError(f"Tile boundary verification failed ({errors} mismatching edges)")
    kinds = "heights" + (", materials" if want_materials else "") + (", water" if want_water else "")
    print(f"  verified: {checked} shared tile edges are identical ({kinds})")
