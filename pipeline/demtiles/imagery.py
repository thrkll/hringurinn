"""Aerial imagery as offline attributes: roof colours for building footprints.

The game never shows imagery. The pipeline samples orthophotos once and stores small attributes
in the existing layers (a roof colour per building, as if OSM had tagged roof:colour).

Sources are tried in order; the first that covers a footprint (non-transparent pixels under
it) gives its colour, so a town's own photo can sit before a national one. Source kinds:
  arcgis_export  an ArcGIS MapServer `export` endpoint (PNG), fetched in square tiles of
                 `tile_px` pixels at `res_m` metres, with `margin_m` overlap, cached as PNG.

Per footprint: the polygon is rasterised at the source resolution and shrunk by `shrink_m`
(eaves, walls, neighbours), and the darkest quarter of its pixels (shadows) is dropped. Each
remaining pixel is put in a colour family from CIE Lab, which holds up across photos of
different exposure better than matching exact colours: below `grey_chroma` it is a grey,
graded by lightness at `grey_l` (black, dark grey, light grey, white); otherwise its hue angle
picks a family from `hues` (each band split into a dark and a light family at a lightness). The
roof takes the family most of its pixels share, if at least `min_share` do (`green_share` for
green, which trees over a roof would otherwise win), drawn in the family's stylised `palette`
colour.

PNG decoding is done here with NumPy (no imaging library): the Paeth and Average filters are
undone along anti-diagonal wavefronts, which only depend on already decoded pixels.
"""
from __future__ import annotations

import hashlib
import json
import struct
import time
import urllib.parse
import urllib.request
import zlib
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from pyproj import Transformer
from scipy import ndimage


@dataclass
class ImageSource:
    name: str
    kind: str
    url: str
    crs: str
    extent: tuple[float, float, float, float]
    res_m: float
    tile_px: int
    margin_m: float
    dataset: str
    attribution: str
    license: str
    license_url: str
    source_url: str


@dataclass
class RoofConfig:
    sources: list[ImageSource]
    palette: list[tuple[str, tuple[int, int, int]]]
    shrink_m: float
    min_pixels: int
    grey_chroma: float
    grey_l: list[float]
    hues: list[tuple[float, str, float, str]]
    min_share: float
    green_share: float
    pause_s: float
    user_agent: str


def load_roof_config(path: Path) -> RoofConfig:
    d = json.loads(path.read_text(encoding="utf-8"))
    sources = [ImageSource(
        name=s["name"], kind=s["kind"], url=s["url"], crs=s["crs"], extent=tuple(s["extent"]), res_m=float(s["res_m"]),
        tile_px=int(s.get("tile_px", 2048)), margin_m=float(s.get("margin_m", 40)), dataset=s["dataset"],
        attribution=s["attribution"], license=s["license"], license_url=s["license_url"], source_url=s.get("source_url", s["url"]))
        for s in d["sources"]]
    r = d["roofs"]
    return RoofConfig(sources, [(k, tuple(int(v[i:i + 2], 16) for i in (0, 2, 4))) for k, v in r["palette"].items()],
                      float(r["shrink_m"]), int(r["min_pixels"]), float(r["grey_chroma"]), [float(v) for v in r["grey_l"]],
                      [(float(h[0]), h[1], float(h[2]), h[3]) for h in r["hues"]], float(r["min_share"]), float(r["green_share"]),
                      float(d.get("pause_s", 0.3)), d.get("user_agent", "hringurinn-pipeline"))


# --- PNG ------------------------------------------------------------------------------------

def _unfilter_wavefront(rows: np.ndarray, ftype: np.ndarray, bpp: int, kind: int) -> None:
    """Undo Average (3) or Paeth (4) on the rows whose filter is `kind`, in place. A pixel needs
    its left, upper and upper-left neighbours, so pixels on one anti-diagonal (row + column =
    k) are independent once earlier diagonals are done: one vectorised step per diagonal."""
    h, w = rows.shape[0], rows.shape[1] // bpp
    px = rows.reshape(h, w, bpp)
    on = ftype == kind
    for k in range(h + w - 1):
        r = np.arange(max(0, k - w + 1), min(h, k + 1))
        r = r[on[r]]
        if len(r) == 0:
            continue
        c = k - r
        x = px[r, c].astype(np.int16)
        a = np.where((c > 0)[:, None], px[r, np.maximum(c - 1, 0)], 0).astype(np.int16)
        b = np.where((r > 0)[:, None], px[np.maximum(r - 1, 0), c], 0).astype(np.int16)
        if kind == 3:
            pred = (a + b) // 2
        else:
            cc = np.where(((r > 0) & (c > 0))[:, None], px[np.maximum(r - 1, 0), np.maximum(c - 1, 0)], 0).astype(np.int16)
            p = a + b - cc
            pa, pb, pc = np.abs(p - a), np.abs(p - b), np.abs(p - cc)
            pred = np.where((pa <= pb) & (pa <= pc), a, np.where(pb <= pc, b, cc))
        px[r, c] = ((x + pred) & 255).astype(np.uint8)


def decode_png(data: bytes) -> np.ndarray:
    """A non-interlaced 8- or 16-bit RGB or RGBA PNG as a (h, w, 3|4) uint8 or uint16 array."""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    i, idat, w = 8, [], 0
    while i < len(data):
        n, t = struct.unpack(">I4s", data[i:i + 8])
        body = data[i + 8:i + 8 + n]
        if t == b"IHDR":
            w, h, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", body)
            if depth not in (8, 16) or ctype not in (2, 6) or interlace:
                raise ValueError(f"unsupported PNG (depth {depth}, colour type {ctype}, interlace {interlace})")
        elif t == b"IDAT":
            idat.append(body)
        i += 12 + n
    channels = 3 if ctype == 2 else 4
    bpp = channels * depth // 8  # filters work on bytes, a pixel's bytes at a time
    raw = np.frombuffer(zlib.decompress(b"".join(idat)), np.uint8).reshape(h, 1 + w * bpp)
    ftype, rows = raw[:, 0].copy(), raw[:, 1:].copy()
    # Sub (1) and Up (2) are prefix sums; they are applied row by row in order, interleaved with
    # the wavefront filters only when a file mixes them (rare: ArcGIS writes Paeth throughout).
    if set(np.unique(ftype).tolist()) <= {0, 4} or set(np.unique(ftype).tolist()) <= {0, 3}:
        k = int(ftype.max()) if ftype.max() > 0 else 0
        if k:
            _unfilter_wavefront(rows, ftype, bpp, k)
    else:
        for y in range(h):
            f, cur = ftype[y], rows[y].astype(np.int16)
            up = rows[y - 1].astype(np.int16) if y else np.zeros_like(cur)
            if f == 1:
                cur = cur.reshape(-1, bpp)
                rows[y] = (np.cumsum(cur, 0) & 255).astype(np.uint8).ravel()
                continue
            if f == 2:
                rows[y] = ((cur + up) & 255).astype(np.uint8)
                continue
            if f in (3, 4):
                for x in range(w * bpp):
                    a = int(rows[y, x - bpp]) if x >= bpp else 0
                    b = int(up[x])
                    if f == 3:
                        pred = (a + b) // 2
                    else:
                        c = int(rows[y - 1, x - bpp]) if (y and x >= bpp) else 0
                        p = a + b - c
                        pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                        pred = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                    rows[y, x] = (int(rows[y, x]) + pred) & 255
    if depth == 16:
        b = rows.reshape(h, w, channels, 2)
        return (b[..., 0].astype(np.uint16) << 8) | b[..., 1]  # big-endian samples
    return rows.reshape(h, w, bpp)


# --- colours ----------------------------------------------------------------------------------

def to_lab(c: np.ndarray) -> np.ndarray:
    """sRGB 0–255 (…, 3) to CIE Lab (D65)."""
    c = np.asarray(c, np.float32) / 255
    c = np.where(c > 0.04045, ((c + 0.055) / 1.055) ** 2.4, c / 12.92)
    m = np.array([[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]], np.float32)
    xyz = c @ m.T / np.array([0.9505, 1.0, 1.089], np.float32)
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def _fill(cx: np.ndarray, cy: np.ndarray, w: int, h: int):
    """Even-odd rasterisation of a closed ring (pixel coordinates) at pixel centres, on its box."""
    c0, c1 = max(0, int(np.floor(cx.min()))), min(w, int(np.ceil(cx.max())) + 1)
    r0, r1 = max(0, int(np.floor(cy.min()))), min(h, int(np.ceil(cy.max())) + 1)
    if c1 <= c0 or r1 <= r0:
        return None
    gx, gy = np.meshgrid(np.arange(c0, c1) + 0.5, np.arange(r0, r1) + 0.5)
    inside = np.zeros(gx.shape, bool)
    xa, ya, xb, yb = cx, cy, np.roll(cx, -1), np.roll(cy, -1)
    for i in range(len(cx)):
        if ya[i] == yb[i]:
            continue
        m = (gy >= min(ya[i], yb[i])) & (gy < max(ya[i], yb[i]))
        inside ^= m & (gx < xa[i] + (gy - ya[i]) * (xb[i] - xa[i]) / (yb[i] - ya[i]))
    return r0, r1, c0, c1, inside


# --- sources ----------------------------------------------------------------------------------

class _Tiles:
    """Square tiles of one ArcGIS export source, fetched on demand and cached as PNG."""

    def __init__(self, src: ImageSource, cfg: RoofConfig, cache: Path):
        self.src, self.cfg = src, cfg
        self.size = src.tile_px * src.res_m - 2 * src.margin_m  # tile pitch: tiles overlap by 2 margins
        self.dir = cache / "imagery" / src.name
        self.fetched = 0

    def key(self, x: float, y: float) -> tuple[int, int]:
        return int(np.floor(x / self.size)), int(np.floor(y / self.size))

    def covers(self, x: float, y: float) -> bool:
        e = self.src.extent
        return e[0] <= x <= e[2] and e[1] <= y <= e[3]

    def image(self, key: tuple[int, int]) -> tuple[np.ndarray, float, float]:
        """Pixels and the tile's top-left corner (x, y in the source CRS)."""
        s = self.src
        x0 = key[0] * self.size - s.margin_m
        y1 = (key[1] + 1) * self.size + s.margin_m
        x1, y0 = x0 + s.tile_px * s.res_m, y1 - s.tile_px * s.res_m
        h = hashlib.sha1(repr((s.url, s.res_m, s.tile_px, round(x0, 2), round(y0, 2))).encode()).hexdigest()[:12]
        path = self.dir / f"{key[0]}_{key[1]}-{h}.png"
        if not path.exists():
            q = urllib.parse.urlencode({"bbox": f"{x0},{y0},{x1},{y1}", "bboxSR": s.crs.split(":")[1], "imageSR": s.crs.split(":")[1],
                                        "size": f"{s.tile_px},{s.tile_px}", "format": "png32", "transparent": "true", "f": "image"})
            req = urllib.request.Request(f"{s.url}/export?{q}", headers={"User-Agent": self.cfg.user_agent})
            for attempt in range(4):
                try:
                    with urllib.request.urlopen(req, timeout=180) as resp:
                        data = resp.read()
                    if data[:4] != b"\x89PNG":
                        raise ValueError(data[:200])
                    break
                except Exception as e:  # noqa: BLE001 - retry any network or server error
                    if attempt == 3:
                        raise
                    print(f"    imagery {s.name} {key}: {e}; retrying")
                    time.sleep(5 * (attempt + 1))
            self.dir.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".part")
            tmp.write_bytes(data)
            tmp.replace(path)
            self.fetched += 1
            time.sleep(self.cfg.pause_s)
        return decode_png(path.read_bytes()), x0, y1


def _family(lab: np.ndarray, cfg: RoofConfig, index: dict[str, int]) -> np.ndarray:
    """Palette index of each Lab pixel's colour family (see the module doc)."""
    L, a, b = lab[:, 0], lab[:, 1], lab[:, 2]
    chroma = np.hypot(a, b)
    hue = np.degrees(np.arctan2(b, a)) % 360
    greys = [index[n] for n in ("black", "dark grey", "light grey", "white")]
    out = np.array(greys)[np.searchsorted(cfg.grey_l, L)]
    # hues: (start angle, dark family, lightness split, light family), bands sorted by start;
    # angles below the first start wrap round to the last band
    starts = np.array([h[0] for h in cfg.hues])
    band = (np.searchsorted(starts, hue, side="right") - 1) % len(cfg.hues)
    dark = np.array([index[h[1]] for h in cfg.hues])[band]
    light = np.array([index[h[3]] for h in cfg.hues])[band]
    split = np.array([h[2] for h in cfg.hues])[band]
    coloured = np.where(L < split, dark, light)
    return np.where(chroma < cfg.grey_chroma, out, coloured)


def roof_colours(cfg: RoofConfig, cache: Path, crs, rings: list[np.ndarray]) -> tuple[np.ndarray, list[str], dict]:
    """Roof colour (0xRRGGBB, or -1) for each footprint ring (x, y in `crs`, metres). Also the
    names of the sources that gave at least one colour, and statistics."""
    out = np.full(len(rings), -1, np.int64)
    used: list[str] = []
    stats: dict = {"sampled": 0, "confident": 0, "tiles": 0, "fetched": 0, "palette": {}}
    fam_index = {name: i for i, (name, _) in enumerate(cfg.palette)}
    families = np.arange(len(cfg.palette))
    pal_int = [(r << 16) | (g << 8) | b for _, (r, g, b) in cfg.palette]
    todo = np.arange(len(rings))
    for src in cfg.sources:
        if src.kind != "arcgis_export":
            raise ValueError(f"unknown imagery source kind {src.kind!r}")
        tiles = _Tiles(src, cfg, cache)
        tr = Transformer.from_crs(crs, src.crs, always_xy=True)
        if len(todo) == 0:
            break
        lens = np.array([len(rings[i]) for i in todo])
        allxy = np.concatenate([rings[i] for i in todo])
        sx, sy = tr.transform(allxy[:, 0], allxy[:, 1])
        parts = np.split(np.column_stack([sx, sy]), np.cumsum(lens)[:-1])
        groups: dict[tuple[int, int], list[tuple[int, np.ndarray]]] = {}
        for i, p in zip(todo, parts):
            cxy = p.mean(0)
            if tiles.covers(cxy[0], cxy[1]):
                groups.setdefault(tiles.key(cxy[0], cxy[1]), []).append((i, p))
        shrink = max(0, int(round(cfg.shrink_m / src.res_m)))
        gave = 0
        for n, (key, items) in enumerate(sorted(groups.items())):
            img, x0, y1 = tiles.image(key)
            stats["tiles"] += 1
            h, w = img.shape[:2]
            rgb = img[..., :3]
            alpha = img[..., 3] if img.shape[2] == 4 else np.full((h, w), 255, np.uint8)
            for i, p in items:
                f = _fill((p[:, 0] - x0) / src.res_m, (y1 - p[:, 1]) / src.res_m, w, h)
                if f is None:
                    continue
                r0, r1, c0, c1, inside = f
                core = ndimage.binary_erosion(inside, iterations=shrink) if shrink else inside
                core &= alpha[r0:r1, c0:c1] > 0
                px = rgb[r0:r1, c0:c1][core].astype(np.float32)
                if len(px) < cfg.min_pixels:
                    continue
                stats["sampled"] += 1
                lum = px.mean(1)
                fam = families[_family(to_lab(px[lum >= np.percentile(lum, 25)]), cfg, fam_index)]
                counts = np.bincount(fam, minlength=len(cfg.palette))
                k = int(counts.argmax())
                share = counts[k] / max(1, counts.sum())
                if share >= (cfg.green_share if cfg.palette[k][0] == "green" else cfg.min_share):
                    out[i] = pal_int[k]
                    gave += 1
                    stats["palette"][cfg.palette[k][0]] = stats["palette"].get(cfg.palette[k][0], 0) + 1
            if (n + 1) % 10 == 0:
                print(f"    imagery {src.name}: {n + 1}/{len(groups)} tiles ({tiles.fetched} fetched)")
        stats["fetched"] += tiles.fetched
        stats["confident"] += gave
        if gave:
            used.append(src.name)
        todo = todo[out[todo] < 0]
    return out, used, stats
