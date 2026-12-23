"""Level-of-detail pyramid.

Each level halves the sample density. Level L sample k sits exactly on level L-1 sample 2k, so
every level shares the base lattice and tile corners line up across levels. A small [1 2 1]/4
tent filter is applied before decimation to reduce aliasing.
"""

from __future__ import annotations

import numpy as np


def _tent(a: np.ndarray, axis: int) -> np.ndarray:
    p = np.pad(a, [(1, 1) if ax == axis else (0, 0) for ax in range(a.ndim)], mode="edge")
    lo = [slice(None)] * a.ndim
    mid = [slice(None)] * a.ndim
    hi = [slice(None)] * a.ndim
    lo[axis], mid[axis], hi[axis] = slice(0, -2), slice(1, -1), slice(2, None)
    return (p[tuple(lo)] + 2.0 * p[tuple(mid)] + p[tuple(hi)]) * 0.25


def build_pyramid(base: np.ndarray, levels: int) -> list[np.ndarray]:
    """`base` is the padded base grid (odd dimensions). Returns [level0, level1, ...]."""
    out = [base.astype(np.float32)]
    for _ in range(1, levels):
        prev = out[-1].astype(np.float64)
        smooth = _tent(_tent(prev, 0), 1)
        out.append(smooth[::2, ::2].astype(np.float32))
    return out


def downsample_mask(mask: np.ndarray, levels: int) -> list[np.ndarray]:
    """Decimate a boolean mask alongside the pyramid (a sample is 'filled' if any source was)."""
    out = [mask]
    for _ in range(1, levels):
        m = out[-1]
        p = np.pad(m, 1, mode="edge")
        grown = m | p[:-2, 1:-1] | p[2:, 1:-1] | p[1:-1, :-2] | p[1:-1, 2:]
        out.append(grown[::2, ::2])
    return out
