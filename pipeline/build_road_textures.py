"""Build the road surface texture from photographed, tileable CC0 surfaces (Poly Haven).

Usage:
    .venv/Scripts/python pipeline/build_road_textures.py [--size 512] [--out public/textures/road.bin]

Two greyscale patterns, one per channel, mean 0.5:

    R  asphalt     dense asphalt concrete (town streets, motorways)    Poly Haven "asphalt_01"
    G  chip seal   tarred gravel, Iceland's klæðing on rural roads    Poly Haven "tarred_gravel"

Each photo's colour diffuse map (1k PNG, downloaded once to data/cache/textures) is turned into
luminance, its large-scale shading divided out (a wrapped Gaussian of `flatten_m`: patches and
tone come from the road shader instead, so the repeat does not show), box-filtered to the output
size, and scaled so that one standard deviation is `contrast` of the byte range. The photos are
seamless, and every step wraps, so the texture tiles. Output: gzip of size² RG bytes, row-major.
The game reads the metres per repeat (the photos' real size) from config.roads.texture.
"""
from __future__ import annotations

import argparse
import gzip
import sys
import urllib.request
from pathlib import Path

import numpy as np
from scipy import ndimage

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles.imagery import decode_png  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SOURCES = [  # (channel, Poly Haven asset, metres the photo covers)
    ("asphalt", "asphalt_01", 2.08),
    ("chip seal", "tarred_gravel", 2.2),
]
URL = "https://dl.polyhaven.org/file/ph-assets/Textures/png/1k/{a}/{a}_diff_1k.png"


def pattern(asset: str, metres: float, size: int, flatten_m: float, contrast: float, cache: Path) -> np.ndarray:
    path = cache / f"{asset}_diff_1k.png"
    if not path.exists():
        cache.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(URL.format(a=asset), headers={"User-Agent": "hringurinn-pipeline"})
        with urllib.request.urlopen(req, timeout=120) as resp:
            path.write_bytes(resp.read())
    img = decode_png(path.read_bytes()).astype(np.float64)
    img /= 65535.0 if img.max() > 255 else 255.0
    lum = img[..., :3] @ np.array([0.2126, 0.7152, 0.0722])
    n = lum.shape[0]
    low = ndimage.gaussian_filter(lum, flatten_m / metres * n, mode="wrap")
    flat = lum / np.maximum(low, 1e-3)
    k = n // size
    flat = flat[: size * k, : size * k].reshape(size, k, size, k).mean((1, 3))
    z = (flat - flat.mean()) / flat.std()
    return np.clip(np.round(127.5 + z * contrast * 255), 0, 255).astype(np.uint8)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--size", type=int, default=512)
    ap.add_argument("--flatten", type=float, default=0.2, help="Metres of the shading that is divided out")
    ap.add_argument("--contrast", type=float, default=0.16, help="One standard deviation, as a share of the byte range")
    ap.add_argument("--cache", default=str(ROOT / "data" / "cache" / "textures"))
    ap.add_argument("--out", default=str(ROOT / "public" / "textures" / "road.bin"))
    args = ap.parse_args()
    chans = [pattern(a, m, args.size, args.flatten, args.contrast, Path(args.cache)) for _, a, m in SOURCES]
    data = np.stack(chans, -1)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(gzip.compress(data.tobytes(), 9, mtime=0))
    for (name, a, m), c in zip(SOURCES, chans):
        print(f"  {name} ({a}, {m} m): mean {c.mean():.1f}, std {c.std():.1f}")
    print(f"  {out} ({out.stat().st_size / 1e3:.0f} kB)")


if __name__ == "__main__":
    main()
