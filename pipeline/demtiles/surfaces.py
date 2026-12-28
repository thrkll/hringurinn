"""Road surfaces as polygons, from signed distance fields (build_surfaces.py).

Every carriageway is a field sampled on a fine grid: negative on the road, the distance to its
edge outside. A road line gives an asymmetric ribbon (a left and a right half width per vertex);
a surveyed surface polygon gives its exact outline. The union of roads is the minimum of their
fields; where roads meet, a round union (a circular kerb or shoulder corner of radius r) joins
them. Contours of the fields (marching squares, sub-sample accurate by interpolation) give
closed rings, nested into polygons with holes: an edge band (between the edge and a ring a few
decimetres in, so the game can fade the edge) and a core, per surface. Each ring vertex carries
the distance to the surface's edge, which the game interpolates for its edge shading.

Pure NumPy (no GDAL, Shapely or compiled extras).
"""
from __future__ import annotations

import numpy as np

BIG = np.float32(1e3)


# ---------------------------------------------------------------------------------------------
# Fields


class Field:
    """A float32 field on a square window: sample (i, j) at x = x0 + (j + 0.5) px,
    z = z0 + (i + 0.5) px (grid metres)."""

    def __init__(self, x0: float, z0: float, size: float, px: float):
        self.x0, self.z0, self.px = x0, z0, px
        self.n = int(round(size / px))
        self.f = np.full((self.n, self.n), BIG, dtype=np.float32)

    def window(self, xa: float, za: float, xb: float, zb: float):
        """Index slices and sample coordinates covering the box [xa, xb] x [za, zb]."""
        px = self.px
        j0 = max(0, int(np.floor((xa - self.x0) / px - 0.5)))
        j1 = min(self.n, int(np.ceil((xb - self.x0) / px + 0.5)))
        i0 = max(0, int(np.floor((za - self.z0) / px - 0.5)))
        i1 = min(self.n, int(np.ceil((zb - self.z0) / px + 0.5)))
        if j0 >= j1 or i0 >= i1:
            return None
        xs = self.x0 + (np.arange(j0, j1, dtype=np.float64) + 0.5) * px
        zs = self.z0 + (np.arange(i0, i1, dtype=np.float64) + 0.5) * px
        return (slice(i0, i1), slice(j0, j1)), xs[None, :], zs[:, None]


CAP_EXT = 1.0  # flat caps reach this far beyond a ribbon's end (m)


def ribbon_sdf(xs, zs, ax, az, bx, bz, wl0, wl1, wr0, wr1, cap_start=False, cap_end=False,
               joint_start=False, joint_end=False):
    """Signed distance from sample points (broadcast xs, zs) to one segment of a ribbon whose
    left and right half widths vary linearly along it (+ left = (dz, -dx) of the direction).
    Flat caps: points before the start (cap_start) or beyond the end (cap_end) are not covered
    by this segment (inf). At a joint with the next segment (joint_start, joint_end) the end is
    rounded with each side's own half width (a blend of the two would bulge out of the narrower
    side of the next segment where they differ)."""
    dx, dz = bx - ax, bz - az
    ll = dx * dx + dz * dz
    if ll < 1e-12:
        return None
    px, pz = xs - ax, zs - az
    t = (px * dx + pz * dz) / ll
    tc = np.clip(t, 0.0, 1.0)
    qx, qz = px - tc * dx, pz - tc * dz
    dist = np.sqrt(qx * qx + qz * qz)
    # Sine of the angle off the line: +-1 beside the segment, between them round the end caps,
    # so a cap joins a left and a right half width that differ without a step.
    with np.errstate(divide="ignore", invalid="ignore"):
        sn = np.clip((px * dz - pz * dx) / (np.sqrt(ll) * dist), -1.0, 1.0)  # + left (normal (dz, -dx))
    sn = np.nan_to_num(sn)
    wl = wl0 + (wl1 - wl0) * tc
    wr = wr0 + (wr1 - wr0) * tc
    d = dist - (0.5 * (wl + wr) + 0.5 * (wl - wr) * sn)
    # Beside the segment: the exact distance to the strip, continuous across the centreline
    # (dist - w jumps there where the half widths differ, which contouring would smear).
    lat = (px * dz - pz * dx) / np.sqrt(ll)
    d = np.where((t >= 0.0) & (t <= 1.0), np.maximum(lat - wl, -lat - wr), d)
    if joint_start or joint_end:
        # Past a joint: a quarter disc of each side's half width, continuous across the axis.
        # (A negative half width puts that edge across the centreline: the other side's disc
        # stops at it.)
        q = np.minimum(np.maximum(dist - wl, -lat - np.minimum(wr, 0.0)), np.maximum(dist - wr, lat - np.minimum(wl, 0.0)))
        if joint_start:
            d = np.where(t < 0, q, d)
        if joint_end:
            d = np.where(t > 1, q, d)
    # (A flat cap reaches CAP_EXT beyond the end, so that ribbons meeting there overlap.)
    if cap_start:
        d = np.where(t * np.sqrt(ll) < -CAP_EXT, np.inf, d)
    if cap_end:
        d = np.where((t - 1) * np.sqrt(ll) > CAP_EXT, np.inf, d)
    return d


def stamp_ribbon(field: Field, xs: np.ndarray, zs: np.ndarray, wl: np.ndarray, wr: np.ndarray, reach: float,
                 cap_start=False, cap_end=False, out: np.ndarray | None = None, win=None) -> None:
    """Minimum of field and the ribbon along polyline (xs, zs) with half widths wl, wr per vertex,
    evaluated within `reach` metres beyond its widest half width. With `out`/`win` (a window from
    Field.window), writes into that sub-array instead."""
    n = len(xs)
    wmax = float(max(wl.max(), wr.max())) + reach
    for k in range(n - 1):
        ax, az, bx, bz = xs[k], zs[k], xs[k + 1], zs[k + 1]
        if win is None:
            w = field.window(min(ax, bx) - wmax, min(az, bz) - wmax, max(ax, bx) + wmax, max(az, bz) + wmax)
            if w is None:
                continue
            sl, gx, gz = w
            target = field.f
        else:
            (sl0, gx0, gz0) = win
            # Sub-window of the given window.
            j = np.nonzero((gx0[0] >= min(ax, bx) - wmax) & (gx0[0] <= max(ax, bx) + wmax))[0]
            i = np.nonzero((gz0[:, 0] >= min(az, bz) - wmax) & (gz0[:, 0] <= max(az, bz) + wmax))[0]
            if len(i) == 0 or len(j) == 0:
                continue
            sl = (slice(i[0], i[-1] + 1), slice(j[0], j[-1] + 1))
            gx, gz = gx0[:, sl[1]], gz0[sl[0], :]
            target = out
        d = ribbon_sdf(gx, gz, ax, az, bx, bz, wl[k], wl[k + 1], wr[k], wr[k + 1], cap_start and k == 0, cap_end and k == n - 2,
                       k > 0, k < n - 2)
        if d is None:
            continue
        np.minimum(target[sl], d, out=target[sl], casting="unsafe")


def polygon_sdf(field: Field, rings: list[np.ndarray], reach: float, out: np.ndarray) -> None:
    """Minimum of `out` (the field's array) and the signed distance to a polygon (outline and
    holes, each an (n, 2) array without a repeated end point), exact within `reach` metres of its
    edges; deeper inside -reach, farther out unchanged."""
    allp = np.concatenate(rings)
    w = field.window(allp[:, 0].min() - reach, allp[:, 1].min() - reach, allp[:, 0].max() + reach, allp[:, 1].max() + reach)
    if w is None:
        return
    sl, gx, gz = w
    xr, zr = gx[0], gz[:, 0]
    ni, nj = len(zr), len(xr)
    px = field.px
    # Inside: even-odd count of edge crossings left of each sample, per row.
    diff = np.zeros((ni, nj + 1), dtype=np.int32)
    for r in rings:
        a, b = r, np.roll(r, -1, axis=0)
        cond = (a[None, :, 1] > zr[:, None]) != (b[None, :, 1] > zr[:, None])
        ri, ei = np.nonzero(cond)
        if len(ri) == 0:
            continue
        xc = a[ei, 0] + (zr[ri] - a[ei, 1]) * (b[ei, 0] - a[ei, 0]) / (b[ei, 1] - a[ei, 1])
        col = np.clip(np.ceil((xc - xr[0]) / px), 0, nj).astype(np.int64)
        np.add.at(diff, (ri, col), 1)
    inside = (np.cumsum(diff, axis=1)[:, :nj] & 1).astype(bool)
    dist = np.full((ni, nj), np.inf)
    for r in rings:
        a, b = r, np.roll(r, -1, axis=0)
        for k in range(len(a)):
            ax, az = a[k]
            bx, bz = b[k]
            j = np.searchsorted(xr, [min(ax, bx) - reach, max(ax, bx) + reach])
            i = np.searchsorted(zr, [min(az, bz) - reach, max(az, bz) + reach])
            if j[0] >= j[1] or i[0] >= i[1]:
                continue
            dx, dz = bx - ax, bz - az
            ll = dx * dx + dz * dz
            if ll < 1e-12:
                continue
            ppx = xr[None, j[0]:j[1]] - ax
            ppz = zr[i[0]:i[1], None] - az
            t = np.clip((ppx * dx + ppz * dz) / ll, 0.0, 1.0)
            qx, qz = ppx - t * dx, ppz - t * dz
            sub = dist[i[0]:i[1], j[0]:j[1]]
            np.minimum(sub, np.sqrt(qx * qx + qz * qz), out=sub)
    d = np.where(inside, -np.minimum(dist, reach), np.where(np.isfinite(dist), dist, BIG)).astype(np.float32)
    np.minimum(out[sl], d, out=out[sl])


def _parity(rings: list[np.ndarray], xr: np.ndarray, zr: np.ndarray, px: float) -> np.ndarray:
    """Inside a polygon (outline and holes): even-odd count of edge crossings left of each sample."""
    ni, nj = len(zr), len(xr)
    diff = np.zeros((ni, nj + 1), dtype=np.int32)
    for r in rings:
        a, b = r, np.roll(r, -1, axis=0)
        cond = (a[None, :, 1] > zr[:, None]) != (b[None, :, 1] > zr[:, None])
        ri, ei = np.nonzero(cond)
        if len(ri) == 0:
            continue
        xc = a[ei, 0] + (zr[ri] - a[ei, 1]) * (b[ei, 0] - a[ei, 0]) / (b[ei, 1] - a[ei, 1])
        col = np.clip(np.ceil((xc - xr[0]) / px), 0, nj).astype(np.int64)
        np.add.at(diff, (ri, col), 1)
    return (np.cumsum(diff, axis=1)[:, :nj] & 1).astype(bool)


def polygons_sdf(field: Field, polys: list[list[np.ndarray]], reach: float, out: np.ndarray) -> None:
    """Minimum of `out` (the field's array) and the signed distance to the union of polygons
    (each a list of rings: outline and holes). Surveys split surfaces into pieces that share
    edges; a minimum of the pieces' own distances would stay near zero along every shared edge,
    so the distance here is to the edge pieces (at most 1 m long) that separate inside from
    outside (tested 0.6 m to either side), exact within `reach`."""
    if not polys:
        return
    ni, nj = out.shape
    px = field.px
    xr = field.x0 + (np.arange(nj) + 0.5) * px
    zr = field.z0 + (np.arange(ni) + 0.5) * px
    inside = np.zeros((ni, nj), dtype=bool)
    for rings in polys:
        allp = np.concatenate(rings)
        w = field.window(allp[:, 0].min(), allp[:, 1].min(), allp[:, 0].max(), allp[:, 1].max())
        if w is None:
            continue
        sl, gx, gz = w
        inside[sl] |= _parity(rings, gx[0], gz[:, 0], px)

    def inside_at(x: np.ndarray, z: np.ndarray) -> np.ndarray:
        j = np.floor((x - field.x0) / px).astype(np.int64)
        i = np.floor((z - field.z0) / px).astype(np.int64)
        ok = (i >= 0) & (i < ni) & (j >= 0) & (j < nj)
        res = np.zeros(len(x), dtype=bool)
        res[ok] = inside[i[ok], j[ok]]
        return res

    segs = []
    for rings in polys:
        for r in rings:
            a, b = r, np.roll(r, -1, axis=0)
            ln = np.hypot(b[:, 0] - a[:, 0], b[:, 1] - a[:, 1])
            n = np.maximum(1, np.ceil(ln / 1.0)).astype(np.int64)
            k = np.repeat(np.arange(len(a)), n)
            f0 = np.concatenate([np.arange(c) / c for c in n])
            f1 = f0 + 1.0 / np.repeat(n, n)
            p0 = a[k] + (b[k] - a[k]) * f0[:, None]
            p1 = a[k] + (b[k] - a[k]) * f1[:, None]
            segs.append(np.concatenate([p0, p1], axis=1))
    segs = np.concatenate(segs)
    d = segs[:, 2:] - segs[:, :2]
    ll = np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-9)
    nx, nz = d[:, 1] / ll, -d[:, 0] / ll
    mx, mz = 0.5 * (segs[:, 0] + segs[:, 2]), 0.5 * (segs[:, 1] + segs[:, 3])
    edge = inside_at(mx + 0.6 * nx, mz + 0.6 * nz) != inside_at(mx - 0.6 * nx, mz - 0.6 * nz)
    dist = np.full((ni, nj), np.inf)
    for ax, az, bx, bz in segs[edge]:
        j = np.searchsorted(xr, [min(ax, bx) - reach, max(ax, bx) + reach])
        i = np.searchsorted(zr, [min(az, bz) - reach, max(az, bz) + reach])
        if j[0] >= j[1] or i[0] >= i[1]:
            continue
        dx, dz = bx - ax, bz - az
        l2 = dx * dx + dz * dz
        if l2 < 1e-12:
            continue
        ppx = xr[None, j[0]:j[1]] - ax
        ppz = zr[i[0]:i[1], None] - az
        t = np.clip((ppx * dx + ppz * dz) / l2, 0.0, 1.0)
        qx, qz = ppx - t * dx, ppz - t * dz
        sub = dist[i[0]:i[1], j[0]:j[1]]
        np.minimum(sub, np.sqrt(qx * qx + qz * qz), out=sub)
    res = np.where(inside, -np.minimum(dist, reach), np.where(np.isfinite(dist), dist, BIG)).astype(np.float32)
    np.minimum(out, res, out=out)


def round_union(a: np.ndarray, b: np.ndarray, r: float) -> np.ndarray:
    """Union of two signed distance fields with a circular fillet of radius r where they meet."""
    u = np.maximum(r - a, 0.0)
    v = np.maximum(r - b, 0.0)
    return np.maximum(r, np.minimum(a, b)) - np.sqrt(u * u + v * v)


def bilinear(f: np.ndarray, x0: float, z0: float, px: float, xs: np.ndarray, zs: np.ndarray) -> np.ndarray:
    """The field at points (grid metres), bilinear between samples (clamped at the edges)."""
    fj = (xs - x0) / px - 0.5
    fi = (zs - z0) / px - 0.5
    n0, n1 = f.shape
    j = np.clip(np.floor(fj).astype(np.int64), 0, n1 - 2)
    i = np.clip(np.floor(fi).astype(np.int64), 0, n0 - 2)
    tj = np.clip(fj - j, 0.0, 1.0)
    ti = np.clip(fi - i, 0.0, 1.0)
    return (f[i, j] * (1 - tj) * (1 - ti) + f[i, j + 1] * tj * (1 - ti) + f[i + 1, j] * (1 - tj) * ti + f[i + 1, j + 1] * tj * ti)


# ---------------------------------------------------------------------------------------------
# Contours

# Marching squares. Corners: tl 8, tr 4, br 2, bl 1 (1 = inside, f < level). Edges: 0 top, 1 right,
# 2 bottom, 3 left. Segments run with the inside on one consistent side, so rings come out closed
# and oriented: outlines one way round, holes the other.
_SEGS = {
    1: [(3, 2)], 2: [(2, 1)], 3: [(3, 1)], 4: [(1, 0)], 6: [(2, 0)], 7: [(3, 0)], 8: [(0, 3)],
    9: [(0, 2)], 11: [(0, 1)], 12: [(1, 3)], 13: [(1, 2)], 14: [(2, 3)],
}
# Saddles: (centre outside, centre inside).
_SADDLE = {5: ([(3, 2), (1, 0)], [(3, 0), (1, 2)]), 10: ([(0, 3), (2, 1)], [(0, 1), (2, 3)])}


def contours(f: np.ndarray, level: float) -> list[np.ndarray]:
    """Closed rings (each (n, 2) in sample coordinates: x = column, z = row) where f = level.
    Beyond the array f counts as outside, so every ring closes."""
    g = np.pad(f, 1, constant_values=BIG)
    H, W = g.shape
    inside = g < level
    case = (inside[:-1, :-1].astype(np.uint8) * 8 + inside[:-1, 1:] * 4 + inside[1:, 1:] * 2 + inside[1:, :-1] * 1)
    # Edge ids: horizontal edge (i, j)-(i, j+1): i*W + j; vertical (i, j)-(i+1, j): H*W + i*W + j.
    ci, cj = np.nonzero((case > 0) & (case < 15))
    if len(ci) == 0:
        return []
    cs = case[ci, cj]

    def edge_id(e: int, i: np.ndarray, j: np.ndarray) -> np.ndarray:
        if e == 0:
            return i * W + j
        if e == 2:
            return (i + 1) * W + j
        if e == 3:
            return H * W + i * W + j
        return H * W + i * W + j + 1

    src, dst = [], []
    for c, segs in _SEGS.items():
        m = cs == c
        if not m.any():
            continue
        i, j = ci[m], cj[m]
        for a, b in segs:
            src.append(edge_id(a, i, j))
            dst.append(edge_id(b, i, j))
    for c, (out_segs, in_segs) in _SADDLE.items():
        m = cs == c
        if not m.any():
            continue
        i, j = ci[m], cj[m]
        centre = 0.25 * (g[i, j] + g[i, j + 1] + g[i + 1, j] + g[i + 1, j + 1]) < level
        for sel, segs in ((~centre, out_segs), (centre, in_segs)):
            if not sel.any():
                continue
            for a, b in segs:
                src.append(edge_id(a, i[sel], j[sel]))
                dst.append(edge_id(b, i[sel], j[sel]))
    src = np.concatenate(src)
    dst = np.concatenate(dst)
    nxt = dict(zip(src.tolist(), dst.tolist()))

    def point(e: int) -> tuple[float, float]:
        if e < H * W:
            i, j = divmod(e, W)
            a, b = g[i, j], g[i, j + 1]
            t = (level - a) / (b - a)
            return j + t - 1.0, i - 1.0  # unpadded sample coordinates
        i, j = divmod(e - H * W, W)
        a, b = g[i, j], g[i + 1, j]
        t = (level - a) / (b - a)
        return j - 1.0, i + t - 1.0

    rings = []
    seen: set[int] = set()
    for start in src.tolist():
        if start in seen:
            continue
        ring = []
        e = start
        while e not in seen:
            seen.add(e)
            ring.append(point(e))
            e = nxt.get(e)
            if e is None:
                break
        if len(ring) >= 3:
            rings.append(np.array(ring))
    return rings


def simplify_ring(p: np.ndarray, tol: float) -> np.ndarray:
    """Douglas–Peucker on a closed ring (no repeated end point)."""
    n = len(p)
    if n <= 4:
        return p
    # Split at the vertex farthest from the first.
    far = int(np.argmax(((p - p[0]) ** 2).sum(1)))
    keep = np.zeros(n, dtype=bool)
    keep[0] = keep[far] = True
    q = np.vstack([p, p[:1]])
    stack = [(0, far), (far, n)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        seg = q[b] - q[a]
        ll = float(seg @ seg)
        pts = q[a + 1:b] - q[a]
        if ll < 1e-12:
            d = np.sqrt((pts ** 2).sum(1))
        else:
            d = np.abs(pts[:, 0] * seg[1] - pts[:, 1] * seg[0]) / np.sqrt(ll)
        k = int(np.argmax(d))
        if d[k] > tol:
            m = a + 1 + k
            keep[m % n] = True
            stack.append((a, m))
            stack.append((m, b))
    return p[keep]


def simplify_line(p: np.ndarray, tol: float) -> np.ndarray:
    """Douglas–Peucker on an open polyline (both ends kept)."""
    n = len(p)
    if n <= 2:
        return p
    keep = np.zeros(n, dtype=bool)
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        seg = p[b] - p[a]
        ll = float(seg @ seg)
        pts = p[a + 1:b] - p[a]
        d = np.sqrt((pts ** 2).sum(1)) if ll < 1e-12 else np.abs(pts[:, 0] * seg[1] - pts[:, 1] * seg[0]) / np.sqrt(ll)
        k = int(np.argmax(d))
        if d[k] > tol:
            m = a + 1 + k
            keep[m] = True
            stack += [(a, m), (m, b)]
    return p[keep]


def signed_area(p: np.ndarray) -> float:
    x, z = p[:, 0], p[:, 1]
    return 0.5 * float(np.dot(x, np.roll(z, -1)) - np.dot(np.roll(x, -1), z))


def point_in_ring(x: float, z: float, p: np.ndarray) -> bool:
    a = p
    b = np.roll(p, -1, axis=0)
    cond = (a[:, 1] > z) != (b[:, 1] > z)
    with np.errstate(divide="ignore", invalid="ignore"):
        xc = a[:, 0] + (z - a[:, 1]) * (b[:, 0] - a[:, 0]) / (b[:, 1] - a[:, 1])
    return bool(np.count_nonzero(cond & (x < xc)) % 2)


# The orientation (sign of signed_area, in sample coordinates) of a ring around an inside region.
OUTER_SIGN = None


def _outer_sign() -> float:
    global OUTER_SIGN
    if OUTER_SIGN is None:
        y, x = np.mgrid[0:20, 0:20]
        disc = np.hypot(x - 10, y - 10).astype(np.float32) - 5
        OUTER_SIGN = float(np.sign(signed_area(contours(disc, 0.0)[0])))
    return OUTER_SIGN


def band_polygons(shape: np.ndarray, levels: tuple[float, float], with_core: bool, min_area_px: float = 2.0):
    """Polygons of the band lo < shape < hi and, with_core, of the core shape < lo. Returns
    (rings, polygons): rings in sample coordinates, polygons as (kind, [ring indices: outline
    first, then holes]) with kind 'band' or 'core'."""
    lo, hi = levels
    sign = _outer_sign()
    rings, meta = [], []  # meta: (level is hi, is outline, area)
    for lvl, is_hi in ((hi, True), (lo, False)):
        if not is_hi and not with_core and lo <= -1e8:
            continue
        for r in contours(shape, lvl):
            a = signed_area(r)
            if abs(a) < min_area_px:
                continue
            rings.append(r)
            meta.append((is_hi, np.sign(a) == sign, abs(a)))
    n = len(rings)
    if n == 0:
        return [], []
    # Each ring's parent: the smallest ring containing it (contours of a field never cross).
    boxes = np.array([[r[:, 0].min(), r[:, 1].min(), r[:, 0].max(), r[:, 1].max()] for r in rings])
    areas = np.array([m[2] for m in meta])
    parent = [-1] * n
    for k in range(n):
        x, z = rings[k][0]
        cand = np.nonzero((boxes[:, 0] <= x) & (boxes[:, 2] >= x) & (boxes[:, 1] <= z) & (boxes[:, 3] >= z) & (areas > areas[k]))[0]
        best, best_area = -1, np.inf
        for c in cand:
            if areas[c] < best_area and point_in_ring(x, z, rings[c]):
                best, best_area = c, areas[c]
        parent[k] = best
    children: list[list[int]] = [[] for _ in range(n)]
    for k, p in enumerate(parent):
        if p >= 0:
            children[p].append(k)
    polys = []
    for k in range(n):
        is_hi, outline, _ = meta[k]
        kind = ("band" if outline else None) if is_hi else ("core" if outline else "band")
        if kind == "core" and not with_core:
            continue
        if kind:
            polys.append((kind, [k] + children[k]))
    return rings, polys


# ---------------------------------------------------------------------------------------------
# Heights
#
# The drawn surfaces get heights of their own, a lattice per base tile (HSTEP apart, every
# fourth node on a sample of the 10 m terrain grid): each node takes the height of the
# carriageways near it, level across each carriageway (the road's profile at the node's nearest
# point on its line), blended where roads meet; far from every carriageway's own ribbon (wide
# city surfaces: car parks, squares) the terrain's. The terrain grid, whose 10 m triangles
# cannot hold two carriageways at different heights a few metres apart, is lowered under the
# drawn surface (carve_ceilings), so it never shows through.


def terrain_sample(h: np.ndarray, apron: int, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """A tile's height samples (row-major, `apron` samples beyond each edge) at fractional sample
    coordinates (u east, v south, 0 at the tile's corner), on the game's triangles (heightGrid.ts:
    each cell split by the diagonal from (i+1, j) to (i, j+1))."""
    n = h.shape[0] - 2 * apron
    i = np.clip(np.floor(u).astype(np.int64), -apron, n - 2 + apron)
    j = np.clip(np.floor(v).astype(np.int64), -apron, n - 2 + apron)
    fx, fz = u - i, v - j
    i, j = i + apron, j + apron
    h00, h10, h01, h11 = h[j, i], h[j, i + 1], h[j + 1, i], h[j + 1, i + 1]
    a = h00 + (h10 - h00) * fx + (h01 - h00) * fz
    b = h11 + (h01 - h11) * (1 - fx) + (h10 - h11) * (1 - fz)
    return np.where(fx + fz <= 1, a, b)


def smooth_profile(h: np.ndarray, ok: np.ndarray, step: float, sigma: float) -> np.ndarray:
    """Gaussian smoothing (sigma metres) of heights every `step` metres along a line, over the
    points where `ok` (normalised, so the ends and gaps keep their level)."""
    k = max(1, int(round(3 * sigma / step)))
    w = np.exp(-0.5 * (np.arange(-k, k + 1) * step / sigma) ** 2)
    hv = np.where(ok, h, 0.0)
    num = np.convolve(hv, w)[k : k + len(h)]
    den = np.convolve(ok.astype(float), w)[k : k + len(h)]
    return np.where(den > 1e-6, num / np.maximum(den, 1e-12), h)


def nearest_on_road(ids: np.ndarray, lx0: float, lz0: float, step: float, xs, zs, wl, wr, cum, reach: float, count: int):
    """For the lattice nodes numbered by `ids` (lattice array: node (r, c) at x = lx0 + c step,
    z = lz0 + r step; -1 where not wanted), how far beyond a road's ribbon (half widths wl/wr per
    vertex, + left = (dz, -dx)) each lies (0 on the ribbon) and the arc length of its nearest point
    on the line; inf for nodes further than `reach` from the line. Arrays of length `count`."""
    best_d = np.full(count, np.inf)
    best_e = np.full(count, np.inf)
    best_s = np.zeros(count)
    R, C = ids.shape
    for k in range(len(xs) - 1):
        ax, az, bx, bz = xs[k], zs[k], xs[k + 1], zs[k + 1]
        c0 = max(0, int(np.floor((min(ax, bx) - reach - lx0) / step)))
        c1 = min(C - 1, int(np.ceil((max(ax, bx) + reach - lx0) / step)))
        r0 = max(0, int(np.floor((min(az, bz) - reach - lz0) / step)))
        r1 = min(R - 1, int(np.ceil((max(az, bz) + reach - lz0) / step)))
        if c1 < c0 or r1 < r0:
            continue
        win = ids[r0 : r1 + 1, c0 : c1 + 1]
        rr, cc = np.nonzero(win >= 0)
        if not len(rr):
            continue
        sel = win[rr, cc]
        dx, dz = bx - ax, bz - az
        ll = max(dx * dx + dz * dz, 1e-12)
        px = lx0 + (cc + c0) * step - ax
        pz = lz0 + (rr + r0) * step - az
        t = np.clip((px * dx + pz * dz) / ll, 0.0, 1.0)
        qx, qz = px - t * dx, pz - t * dz
        d = np.sqrt(qx * qx + qz * qz)
        better = d < best_d[sel]
        if not better.any():
            continue
        sel, t, d = sel[better], t[better], d[better]
        lat = (px[better] * dz - pz[better] * dx) / np.sqrt(ll)  # + left
        w = np.where(lat >= 0, wl[k] + (wl[k + 1] - wl[k]) * t, wr[k] + (wr[k + 1] - wr[k]) * t)
        best_d[sel] = d
        best_e[sel] = np.maximum(0.0, d - w)
        best_s[sel] = cum[k] + t * np.sqrt(ll)
    best_e[best_d > reach] = np.inf
    return best_e, best_s


def blend_heights(cand_node: np.ndarray, cand_e: np.ndarray, cand_h: np.ndarray, n: int, tau: float) -> np.ndarray:
    """Per node, the candidates' heights weighted by exp(-(e - e_min) / tau): the carriageway a
    node lies on decides, roads beside it count for little, and between roads the heights blend."""
    emin = np.full(n, np.inf)
    np.minimum.at(emin, cand_node, cand_e)
    w = np.exp(-(cand_e - emin[cand_node]) / tau)
    num = np.zeros(n)
    den = np.zeros(n)
    np.add.at(num, cand_node, w * cand_h)
    np.add.at(den, cand_node, w)
    return np.where(den > 0, num / np.maximum(den, 1e-300), np.nan)


def carve_ceilings(h: np.ndarray, near: np.ndarray, sub: int, eps: float) -> np.ndarray:
    """Highest terrain sample heights under a drawn surface whose heights `h` lie on a lattice
    `sub` nodes per terrain cell (node (0, 0) on a sample; NaN where there is no surface; `near`:
    nodes on or just beyond the drawn surface). Per terrain triangle (heightGrid.ts layout), the
    plane fitted to its `near` nodes, lowered by its largest overshoot above them and by `eps`,
    bounds its three corners: the triangle then lies under the surface at every such node.
    Returns per sample (lattice shape // sub + 1) the bound (inf where there is none)."""
    N0, N1 = h.shape
    cz, cx = (N0 - 1) // sub, (N1 - 1) // sub
    out = np.full((cz + 1, cx + 1), np.inf)
    a = np.arange(sub + 1)
    A, B = np.meshgrid(a, a)  # A along x (columns), B along z (rows), in node units
    lower = (A + B) <= sub
    upper = (A + B) >= sub
    for tri, corners in ((lower, ((0, 0), (sub, 0), (0, sub))), (upper, ((sub, sub), (0, sub), (sub, 0)))):
        rows, cols = np.nonzero(tri)
        # (cells, nodes) gathers of heights and flags.
        ci, cj = np.meshgrid(np.arange(cz), np.arange(cx), indexing="ij")
        ci, cj = ci.ravel(), cj.ravel()
        r = ci[:, None] * sub + rows[None, :]
        c = cj[:, None] * sub + cols[None, :]
        hv = h[r, c]
        m = near[r, c] & np.isfinite(hv)
        cnt = m.sum(axis=1)
        has = cnt > 0
        if not has.any():
            continue
        ci, cj, hv, m, cnt = ci[has], cj[has], hv[has], m[has], cnt[has]
        X = np.broadcast_to(cols[None, :].astype(float), hv.shape)
        Z = np.broadcast_to(rows[None, :].astype(float), hv.shape)
        wgt = m.astype(float)
        hz = np.where(m, hv, 0.0)
        # Weighted least squares plane h = p0 + p1 X + p2 Z per cell (3x3 normal equations).
        s1, sx, sz = wgt.sum(1), (wgt * X).sum(1), (wgt * Z).sum(1)
        sxx, sxz, szz = (wgt * X * X).sum(1), (wgt * X * Z).sum(1), (wgt * Z * Z).sum(1)
        sh, sxh, szh = hz.sum(1), (hz * X).sum(1), (hz * Z).sum(1)
        M = np.stack([np.stack([s1, sx, sz], -1), np.stack([sx, sxx, sxz], -1), np.stack([sz, sxz, szz], -1)], -2)
        rhs = np.stack([sh, sxh, szh], -1)
        det = np.linalg.det(M)
        okp = np.abs(det) > 1e-6
        p = np.zeros((len(ci), 3))
        if okp.any():
            p[okp] = np.linalg.solve(M[okp], rhs[okp][..., None])[..., 0]
        # Too few nodes for a plane: the lowest node, level.
        p[~okp, 0] = np.where(m[~okp], hv[~okp], np.inf).min(axis=1)
        fit = p[:, 0:1] + p[:, 1:2] * X + p[:, 2:3] * Z
        over = np.where(m, fit - hv, -np.inf).max(axis=1)
        for (ca, cb) in corners:
            v = p[:, 0] + p[:, 1] * ca + p[:, 2] * cb - over - eps
            si, sj = ci + cb // sub, cj + ca // sub
            np.minimum.at(out, (si, sj), v)
    return out
