"""Generate the shared ground detail texture (procedural, tileable, deterministic).

Usage:
    python pipeline/build_detail_textures.py [--size 256] [--out public/textures/detail.bin]

One RGBA texture holds four greyscale detail patterns, one per channel (mean 0.5):

    R  clumps   moss cushions and heath tussocks (cellular: bright mounds, dark gaps)
    G  grain    gravel, sand grains and pebbles
    B  crags    rock and lava: ridged creases and cracks
    A  streaks  grass and sedge streaks, sand ripples (anisotropic)

The game modulates the brightness of the land-cover colours with a per-vertex mix of these
channels (see src/render/TerrainMaterial.ts). Everything is periodic by construction (FFT noise,
wrapped cellular noise), so the texture tiles seamlessly. Output: gzip of size² RGBA bytes,
row-major (the size is set in the game config).
"""

from __future__ import annotations

import argparse
import gzip
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent


def band_noise(n: int, rng: np.random.Generator, f_lo: float, f_hi: float, beta: float = 1.0, stretch: float = 1.0) -> np.ndarray:
    """Periodic noise with power between f_lo and f_hi cycles per tile (1/f^beta amplitude)."""
    w = rng.standard_normal((n, n))
    fy = np.fft.fftfreq(n)[:, None] * n
    fx = np.fft.fftfreq(n)[None, :] * n
    r = np.sqrt((fx / stretch) ** 2 + (fy * stretch) ** 2)
    lo = np.clip((r - f_lo * 0.7) / (f_lo * 0.6), 0, 1)
    hi = np.clip((f_hi * 1.3 - r) / (f_hi * 0.6), 0, 1)
    amp = lo * hi / np.maximum(r, 1) ** beta
    out = np.real(np.fft.ifft2(np.fft.fft2(w) * amp))
    return (out - out.mean()) / (out.std() + 1e-12)


def worley(n: int, rng: np.random.Generator, cells: int) -> tuple[np.ndarray, np.ndarray]:
    """Periodic cellular noise: distance (pixels) to the nearest feature point, and a random value
    in [-1, 1] per feature point (constant over its cell)."""
    pts = rng.random((cells, 2)) * n
    vals = rng.uniform(-1, 1, cells).astype(np.float32)
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    f1 = np.full((n, n), np.inf, dtype=np.float32)
    value = np.zeros((n, n), dtype=np.float32)
    for k, (px, py) in enumerate(pts):
        for dx in (-n, 0, n):
            for dy in (-n, 0, n):
                d = np.hypot(xx - (px + dx), yy - (py + dy))
                closer = d < f1
                f1 = np.where(closer, d, f1)
                value = np.where(closer, vals[k], value)
    return f1, value


def normalise(v: np.ndarray, spread: float = 0.17) -> np.ndarray:
    v = (v - v.mean()) / (v.std() + 1e-12)
    return np.clip(0.5 + spread * v, 0.0, 1.0)


def build(n: int, seed: int = 1) -> np.ndarray:
    rng = np.random.default_rng(seed)
    scale = n / 256  # patterns are defined for a 256 px tile

    # R: clumps. Rounded cushions at two sizes; dark gaps where no cushion reaches.
    def cushions(cells: int) -> np.ndarray:
        f1, v = worley(n, rng, cells)
        radius = 0.62 * n / np.sqrt(cells)
        return np.clip(1.0 - (f1 / radius) ** 2, 0, 1) ** 0.5 * (0.8 + 0.2 * v)

    clumps = 0.7 * cushions(int(34 * scale * scale)) + 0.45 * cushions(int(150 * scale * scale)) + 0.1 * band_noise(n, rng, 40, 120)
    # G: grain. Pebbles of random brightness over a finer grit.
    f1, v = worley(n, rng, int(220 * scale * scale))
    pebbles = np.clip(1.0 - f1 / (3.2 * scale), 0, 1) ** 0.6 * v
    grain = 1.6 * pebbles + 0.6 * band_noise(n, rng, 25, 100, beta=0.3)
    # B: crags. Inverted ridged noise: dark creases (cracks) between rounded faces.
    crags = np.zeros((n, n))
    for lo, hi, weight in [(3, 8, 1.0), (8, 20, 0.6), (20, 50, 0.35), (50, 120, 0.2)]:
        crags -= weight * (1.0 - np.abs(band_noise(n, rng, lo, hi))) ** 3
    crags = np.minimum((crags - crags.mean()) / crags.std(), 0.9)  # flat faces, no hot spots
    # A: streaks. Noise stretched 7:1 (blades, ripples), with some breakup.
    streaks = band_noise(n, rng, 10, 70, stretch=7.0) + 0.45 * band_noise(n, rng, 5, 25)

    return np.stack([normalise(clumps), normalise(grain), normalise(crags), normalise(streaks)], axis=-1)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--size", type=int, default=256, help="Texture edge in pixels (power of two)")
    ap.add_argument("--out", default=str(ROOT / "public" / "textures" / "detail.bin"))
    args = ap.parse_args()
    tex = build(args.size)
    data = np.round(tex * 255).astype(np.uint8).tobytes()
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(gzip.compress(data, compresslevel=9, mtime=0))
    means = ", ".join(f"{c} {tex[..., i].mean():.3f}±{tex[..., i].std():.3f}" for i, c in enumerate("RGBA"))
    print(f"{out}: {args.size}² RGBA, {out.stat().st_size / 1024:.0f} kB ({means})")


if __name__ == "__main__":
    main()
