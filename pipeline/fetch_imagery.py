"""Fetch a small window of Náttúrufræðistofnun's national orthophoto for offline attribute
extraction (roof colours, tree canopy). Nothing from here is shipped as imagery: the game stays
stylised; only derived per-building attributes and tree points would be.

The orthophoto is published as ~1 km GeoTIFF tiles (4000 x 4000, RGB + NIR, LZW, one row per
strip) listed in a WFS index (pipeline/imagery/orthophoto.json). This script finds the tiles for a
lon/lat box, reads only the TIFF header and the strips of the rows it needs (HTTP range requests,
cached in data/cache/imagery), and decodes them in pure Python/NumPy, since GDAL is not always
usable here. Output: a .npy crop (rows, cols, bands) and a .json with its geotransform and CRS.

    .venv/Scripts/python pipeline/fetch_imagery.py -14.4125 65.2610 -14.4020 65.2665 egilsstadir
"""
from __future__ import annotations

import argparse
import hashlib
import json
import struct
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from pyproj import Transformer

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "pipeline" / "imagery" / "orthophoto.json"


def http(url: str, cache: Path, rng: tuple[int, int] | None = None, ua: str = "hringurinn") -> bytes:
    key = hashlib.sha1(f"{url}|{rng}".encode()).hexdigest()[:20]
    path = cache / "http" / key
    if path.exists():
        return path.read_bytes()
    req = urllib.request.Request(url, headers={"User-Agent": ua})
    if rng:
        req.add_header("Range", f"bytes={rng[0]}-{rng[1]}")
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read()
            break
        except OSError:
            if attempt == 2:
                raise
            time.sleep(2 + attempt * 3)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    time.sleep(0.2)  # be polite
    return data


def index_tiles(cfg: dict, lonlat: tuple[float, float, float, float], cache: Path) -> list[dict]:
    t = Transformer.from_crs(4326, 3857, always_xy=True)
    x0, y0 = t.transform(lonlat[0], lonlat[1])
    x1, y1 = t.transform(lonlat[2], lonlat[3])
    q = {"service": "WFS", "version": "1.1.0", "request": "GetFeature",
         "typeName": cfg["index"]["typeName"], "outputFormat": "application/json",
         "bbox": f"{x0:.0f},{y0:.0f},{x1:.0f},{y1:.0f},EPSG:3857", "maxFeatures": "50"}
    data = json.loads(http(cfg["index"]["wfs"] + "?" + urllib.parse.urlencode(q), cache, ua=cfg["userAgent"]))
    return [f["properties"] for f in data["features"] if f["properties"].get("tilbuid") == "ja"]


TYPES = {1: "B", 2: "c", 3: "H", 4: "I", 5: "II", 12: "d", 16: "Q"}
SIZES = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 12: 8, 16: 8}


class RemoteTiff:
    """Just enough of a baseline TIFF reader for strip-organised, LZW or uncompressed, chunky
    8-bit images with GeoTIFF tags. Reads byte ranges on demand."""

    def __init__(self, url: str, cache: Path, ua: str):
        self.url, self.cache, self.ua = url, cache, ua
        head = http(url, cache, (0, 15), ua)
        self.bo = "<" if head[:2] == b"II" else ">"
        assert struct.unpack(self.bo + "H", head[2:4])[0] == 42, "BigTIFF not supported"
        ifd = struct.unpack(self.bo + "I", head[4:8])[0]
        n = struct.unpack(self.bo + "H", self.read(ifd, 2))[0]
        raw = self.read(ifd + 2, 12 * n)
        self.tags: dict[int, tuple] = {}
        for i in range(n):
            tag, typ, cnt = struct.unpack(self.bo + "HHI", raw[12 * i:12 * i + 8])
            size = SIZES[typ] * cnt
            body = raw[12 * i + 8:12 * i + 12] if size <= 4 else self.read(
                struct.unpack(self.bo + "I", raw[12 * i + 8:12 * i + 12])[0], size)
            if typ == 2:
                self.tags[tag] = (body[:cnt].decode("latin-1"),)
            else:
                fmt = TYPES[typ]
                vals = struct.unpack(self.bo + fmt * cnt, body[:size])
                self.tags[tag] = tuple(vals[k] / vals[k + 1] for k in range(0, len(vals), 2)) if typ == 5 else vals
        g = self.tags
        self.width, self.height = g[256][0], g[257][0]
        self.bands = g[277][0]
        self.compression, self.predictor = g[259][0], g.get(317, (1,))[0]
        assert g[284][0] == 1 and set(g[258]) == {8}, "only chunky 8-bit"
        self.rows_per_strip = g.get(278, (self.height,))[0]
        self.offsets, self.counts = g[273], g[279]
        sx, sy = g[33550][:2]
        _, _, _, tx, ty, _ = g[33922][:6]
        self.transform = (tx, sx, ty, -sy)  # x0, dx, y0, dy (pixel corner)
        keys = g.get(34735, ())
        self.epsg = next((keys[4 + 4 * k + 3] for k in range(keys[3] if keys else 0)
                          if keys[4 + 4 * k] in (3072, 2048)), None)

    def read(self, off: int, n: int) -> bytes:
        return http(self.url, self.cache, (off, off + n - 1), self.ua)

    def rows(self, r0: int, r1: int) -> np.ndarray:
        s0, s1 = r0 // self.rows_per_strip, (r1 - 1) // self.rows_per_strip + 1
        lo, hi = self.offsets[s0], self.offsets[s1 - 1] + self.counts[s1 - 1]
        blob = self.read(lo, hi - lo)
        out = []
        for s in range(s0, s1):
            data = blob[self.offsets[s] - lo:self.offsets[s] - lo + self.counts[s]]
            if self.compression == 5:
                data = lzw_decode(data)
            n = min(self.rows_per_strip, self.height - s * self.rows_per_strip)
            a = np.frombuffer(data, np.uint8)[:n * self.width * self.bands].reshape(n, self.width, self.bands)
            if self.predictor == 2:
                a = np.cumsum(a, axis=1, dtype=np.uint8)
            out.append(a)
        a = np.concatenate(out)
        return a[r0 - s0 * self.rows_per_strip:r1 - s0 * self.rows_per_strip]


def lzw_decode(data: bytes) -> bytes:
    """TIFF LZW (MSB-first codes, early change)."""
    out = bytearray()
    table = [bytes([i]) for i in range(256)] + [b"", b""]
    bits, pos, nbits, prev = 9, 0, len(data) * 8, None
    val = int.from_bytes(data, "big")
    while pos + bits <= nbits:
        code = (val >> (nbits - pos - bits)) & ((1 << bits) - 1)
        pos += bits
        if code == 256:
            table = table[:258]
            bits, prev = 9, None
            continue
        if code == 257:
            break
        if prev is None:
            entry = table[code]
        else:
            entry = table[code] if code < len(table) else prev + prev[:1]
            table.append(prev + entry[:1])
        out += entry
        prev = entry
        if len(table) + 1 >= (1 << bits) and bits < 12:
            bits += 1
    return bytes(out)


def fetch_window(lonlat: tuple[float, float, float, float], name: str) -> tuple[Path, Path]:
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    cache = ROOT / cfg["cache"]
    tiles = index_tiles(cfg, lonlat, cache)
    if not tiles:
        sys.exit("no orthophoto tile covers that box yet")
    if len(tiles) > 1:
        print(f"{len(tiles)} tiles touch the box; using the first ({tiles[0]['label']})")
    meta = tiles[0]
    tif = RemoteTiff(meta["path"], cache, cfg["userAgent"])
    crs = f"EPSG:{tif.epsg}"
    t = Transformer.from_crs(4326, crs, always_xy=True)
    xs, ys = zip(*(t.transform(lonlat[i], lonlat[j]) for i in (0, 2) for j in (1, 3)))
    x0, dx, y0, dy = tif.transform
    c0, c1 = max(0, int((min(xs) - x0) / dx)), min(tif.width, int((max(xs) - x0) / dx) + 1)
    r0, r1 = max(0, int((max(ys) - y0) / dy)), min(tif.height, int((min(ys) - y0) / dy) + 1)
    print(f"{meta['label']} {meta['dags']} {crs} {dx:.3f} m/px: rows {r0}-{r1}, cols {c0}-{c1}")
    a = tif.rows(r0, r1)[:, c0:c1]
    out = cache / "crops"
    out.mkdir(parents=True, exist_ok=True)
    npy, info = out / f"{name}.npy", out / f"{name}.json"
    np.save(npy, a)
    with open(info, "w", encoding="utf-8", newline="\n") as f:
        json.dump({"crs": crs, "x0": x0 + c0 * dx, "y0": y0 + r0 * dy, "dx": dx, "dy": dy,
                   "shape": list(a.shape), "tile": meta, "attribution": cfg["attribution"],
                   "license": cfg["license"]}, f, ensure_ascii=False, indent=1)
    return npy, info


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    for k in ("west", "south", "east", "north"):
        ap.add_argument(k, type=float)
    ap.add_argument("name")
    a = ap.parse_args()
    npy, info = fetch_window((a.west, a.south, a.east, a.north), a.name)
    print(npy, info)


if __name__ == "__main__":
    main()
