"""Lidar ground: surveyed bare ground from contour lines, where a licence allows it.

Reykjavík's contour lines from its 2023 lidar survey (LUKR, 0.5 m interval; used with the city's
permission) are fetched once for the world (paged, cached in data/cache), resampled every
`step_m` along each line and triangulated (Delaunay, one triangulation for the whole world, so
overlapping root windows get the same heights). A sample is covered where it lies in a triangle
whose longest edge is at most `max_edge_m` and within `max_distance_m` of a contour point (this
keeps the triangulation from bridging the sea or the edge of the survey). Inside covered areas
the lidar ground replaces the bare-ground heights, with a weight that rises from 0 at the edge of
the coverage to 1 at `feather_m` inside it.

Flat triangles (all three corners on one contour: hilltops, hollows, the bend of a contour around
a ridge or a valley) are flat at the contour's level; with a 0.5 m interval the ground there is
within half a metre of it. Taking the bare-ground height clamped to that band instead scored worse
on held-out contours (RMSE 0.81 against 0.78 m, root 5,13): the surface model is the noisier of the
two. Their share is reported.

`holdout_every` > 0 leaves out the contours whose level index round(Z / interval_m) is a multiple
of it, so that pipeline/check_ground.py can score the result on contours it never saw.
"""
from __future__ import annotations

import hashlib
import json
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from pyproj import Transformer
from scipy import ndimage as ndi
from scipy.spatial import ConvexHull, Delaunay, cKDTree


@dataclass
class LidarConfig:
    url: str
    where: str
    height_field: str
    crs: str
    dataset: str
    attribution: str
    license: str
    license_url: str
    source_url: str
    enabled: bool = True
    interval_m: float = 0.5
    step_m: float = 5.0
    max_distance_m: float = 40.0
    max_edge_m: float = 150.0
    feather_m: float = 100.0
    holdout_every: int = 0


def load_lidar(path: str | Path) -> LidarConfig | None:
    """The `lidar` section of a bare-ground config (None if absent or disabled)."""
    raw = json.loads(Path(path).read_text(encoding="utf-8")).get("lidar")
    if not raw:
        return None
    cfg = LidarConfig(**{k: v for k, v in raw.items() if k in LidarConfig.__dataclass_fields__})
    return cfg if cfg.enabled else None


def fetch_contours(cfg: LidarConfig, env: tuple[float, float, float, float], cache: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Contour polylines within `env` (in the service CRS): vertices (n, 2), the level of each
    line and the offsets of the lines into the vertices (len = lines + 1). Cached."""
    key = hashlib.sha1(repr((cfg.url, cfg.where, cfg.height_field, [round(v) for v in env])).encode()).hexdigest()[:12]
    path = cache / f"lidar-{key}.npz"
    if path.exists():
        d = np.load(path)
        return d["xy"], d["z"], d["offsets"]
    srid = cfg.crs.split(":")[1]
    parts, levels, offset = [], [], 0
    while True:
        q = urllib.parse.urlencode({
            "where": cfg.where, "geometry": ",".join(f"{v:.0f}" for v in env), "geometryType": "esriGeometryEnvelope",
            "inSR": srid, "outSR": srid, "outFields": cfg.height_field, "returnGeometry": "true",
            "resultOffset": offset, "resultRecordCount": 2000, "orderByFields": "OBJECTID", "f": "json"})
        with urllib.request.urlopen(f"{cfg.url}?{q}", timeout=180) as resp:
            page = json.load(resp)
        if "error" in page:
            raise RuntimeError(f"lidar contour service: {page['error']}")
        for ft in page["features"]:
            z = ft["attributes"][cfg.height_field]
            if z is None or not ft.get("geometry"):
                continue
            for p in ft["geometry"]["paths"]:
                if len(p) >= 2:
                    parts.append(np.asarray(p, float)[:, :2])
                    levels.append(z)
        offset += len(page["features"])
        print(f"  lidar: {offset} contours fetched", flush=True)
        if not page.get("exceededTransferLimit") or not page["features"]:
            break
    xy = np.concatenate(parts) if parts else np.zeros((0, 2))
    offsets = np.concatenate([[0], np.cumsum([len(p) for p in parts])]).astype(np.int64)
    z = np.asarray(levels, float)
    cache.mkdir(parents=True, exist_ok=True)
    np.savez(path, xy=xy, z=z, offsets=offsets)
    return xy, z, offsets


class LidarGround:
    """One triangulation of the contours over the world; heights and weights per root window."""

    def __init__(self, cfg: LidarConfig, crs, bounds: tuple[float, float, float, float], cache: Path):
        self.cfg = cfg
        m = 2 * cfg.max_edge_m
        w, s, e, n = bounds[0] - m, bounds[1] - m, bounds[2] + m, bounds[3] + m
        to_src = Transformer.from_crs(crs, cfg.crs, always_xy=True)
        xs, ys = to_src.transform([w, e, w, e], [s, s, n, n])
        xy, z, offsets = fetch_contours(cfg, (min(xs), min(ys), max(xs), max(ys)), cache)
        keep = np.ones(len(z), bool)
        if cfg.holdout_every > 0:
            keep = np.rint(z / cfg.interval_m).astype(np.int64) % cfg.holdout_every != 0
        self.lines, self.held_out = int(keep.sum()), int((~keep).sum())
        pts, zs = [], []
        for i in np.flatnonzero(keep):
            p = xy[offsets[i]:offsets[i + 1]]
            cum = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(p, axis=0).T))])
            t = np.append(np.arange(0.0, cum[-1], cfg.step_m), cum[-1])
            pts.append(np.column_stack([np.interp(t, cum, p[:, 0]), np.interp(t, cum, p[:, 1])]))
            zs.append(np.full(len(t), z[i]))
        src = np.concatenate(pts) if pts else np.zeros((0, 2))
        px, py = Transformer.from_crs(cfg.crs, crs, always_xy=True).transform(src[:, 0], src[:, 1]) if len(src) else (np.zeros(0), np.zeros(0))
        p = np.column_stack([px, py])
        zz = np.concatenate(zs) if zs else np.zeros(0)
        inside = (p[:, 0] >= w) & (p[:, 0] <= e) & (p[:, 1] >= s) & (p[:, 1] <= n)
        p, zz = p[inside], zz[inside]
        # Duplicate points (closing vertices, touching lines) make Delaunay drop or warn.
        _, first = np.unique(np.round(p, 2), axis=0, return_index=True)
        self.p, self.z = p[np.sort(first)], zz[np.sort(first)]
        self.tri = None
        if len(self.p) < 3:
            return
        self.box = (self.p[:, 0].min(), self.p[:, 1].min(), self.p[:, 0].max(), self.p[:, 1].max())
        self.tri = Delaunay(self.p)
        sx = self.tri.simplices
        corners = self.p[sx]
        edges = np.stack([np.hypot(*(corners[:, a] - corners[:, b]).T) for a, b in ((0, 1), (1, 2), (2, 0))], axis=1)
        self.ok = edges.max(axis=1) <= cfg.max_edge_m
        tz = self.z[sx]
        self.flat = (tz.max(axis=1) - tz.min(axis=1)) < 1e-6
        self.kd = cKDTree(self.p)
        self.hull = ConvexHull(self.p).equations  # outward unit normal (a, b) and offset c per edge
        # The barycentric transforms (scipy computes them lazily on the first find_simplex, about
        # 20 µs a triangle: 40 s for Reykjavík) are paid here once, not by the first root.
        _ = self.tri.transform
        print(f"  lidar: {self.lines} contour lines ({self.held_out} held out), {len(self.p)} points, {len(sx)} triangles, "
              f"{100 * self.flat[self.ok].mean():.1f}% of them flat", flush=True)

    def apply(self, bare: np.ndarray, rg, pad: int) -> tuple[np.ndarray, dict]:
        """`bare` (a padded root window, see corridor_mask) with the lidar ground blended in."""
        st = {"covered": 0, "full": 0, "flat": 0, "mean_change": 0.0}
        if self.tri is None:
            return bare, st
        res, rows, cols = rg.resolution, bare.shape[0], bare.shape[1]
        x0, y0 = rg.origin_x - pad * res, rg.origin_y + pad * res  # sample (0, 0)
        if x0 > self.box[2] + res or x0 + cols * res < self.box[0] - res or y0 < self.box[1] - res or y0 - rows * res > self.box[3] + res:
            return bare, st
        # Coverage over the window grown by the feather (k samples), so the feather is exact at
        # window edges. Covered samples lie in the convex hull of the points, so only the crop
        # [r0:r1, c0:c1] over their box is evaluated; it keeps a ring of uncovered samples (unless
        # it reaches the grown window's edge), so the distance transform on the crop is exact.
        k = int(np.ceil(self.cfg.feather_m / res)) + 1
        R, C = rows + 2 * k, cols + 2 * k
        bx0, by0, bx1, by1 = self.box
        c0 = max(int(np.floor((bx0 - x0) / res)) + k - 1, 0)
        c1 = min(int(np.ceil((bx1 - x0) / res)) + k + 2, C)
        r0 = max(int(np.floor((y0 - by1) / res)) + k - 1, 0)
        r1 = min(int(np.ceil((y0 - by0) / res)) + k + 2, R)
        if c0 >= c1 or r0 >= r1:
            return bare, st
        h, w = r1 - r0, c1 - c0
        # Candidates: samples within max_distance_m (+ one sample of rounding) of a point; only
        # they can be covered. Points beyond the crop are clamped onto it (never farther away).
        dist = self.cfg.max_distance_m / res
        pc = (self.p[:, 0] - x0) / res + k - c0
        pr = (y0 - self.p[:, 1]) / res + k - r0
        near = (pc > -dist - 1) & (pc < w + dist + 1) & (pr > -dist - 1) & (pr < h + dist + 1)
        if not near.any():
            return bare, st
        marked = np.zeros((h, w), bool)
        marked[np.clip(np.rint(pr[near]), 0, h - 1).astype(np.int64), np.clip(np.rint(pc[near]), 0, w - 1).astype(np.int64)] = True
        cj, ci = np.nonzero(ndi.distance_transform_edt(~marked) <= np.ceil(dist) + 1)
        q = np.column_stack([x0 + (ci + c0 - k) * res, y0 - (cj + r0 - k) * res])
        # find_simplex falls back to a brute-force search over every triangle for a point outside
        # the hull (milliseconds each): leave out those clearly outside it (1 cm tolerance).
        inside = np.ones(len(q), bool)
        for a, b, c in self.hull:
            inside &= a * q[:, 0] + b * q[:, 1] + c <= 0.01
        found = np.full(len(q), -1, np.intp)
        found[inside] = self.tri.find_simplex(q[inside])
        ok = found >= 0
        ok[ok] = self.ok[found[ok]]
        d, _ = self.kd.query(q[ok], distance_upper_bound=self.cfg.max_distance_m)
        ok[np.flatnonzero(ok)[~np.isfinite(d)]] = False
        cov = np.zeros((R, C), bool)
        cov[cj[ok] + r0, ci[ok] + c0] = True
        simplex = np.full((R, C), -1, found.dtype)
        simplex[cj + r0, ci + c0] = found
        full = np.zeros((R, C))
        if h == R and w == C and cov.all():
            full[:] = 1.0
        else:
            full[r0:r1, c0:c1] = ndi.distance_transform_edt(cov[r0:r1, c0:c1]) * res / self.cfg.feather_m
        weight = np.clip(full, 0.0, 1.0)[k:-k, k:-k]
        covered = cov[k:-k, k:-k]
        if not covered.any():
            return bare, st
        # Linear interpolation in each covered sample's triangle.
        sel = covered.ravel()
        jj, ii = np.nonzero(covered)
        qs = np.column_stack([x0 + ii * res, y0 - jj * res])
        s = simplex[k:-k, k:-k][covered]
        T = self.tri.transform[s]
        b = np.einsum("nij,nj->ni", T[:, :2], qs - T[:, 2])
        bc = np.column_stack([b, 1 - b.sum(axis=1)])
        h = (bc * self.z[self.tri.simplices[s]]).sum(axis=1)
        flat = self.flat[s]
        lidar = bare.copy().ravel()
        lidar[sel] = h
        lidar = lidar.reshape(bare.shape)
        out = weight * lidar + (1 - weight) * bare
        inner = (slice(pad, rows - pad), slice(pad, cols - pad))
        cin = covered[inner]
        st = {"covered": int(cin.sum()), "full": int((weight[inner] >= 1).sum()),
              "flat": int(flat.reshape(-1).sum()), "mean_change": float((out - bare)[inner][cin].mean()) if cin.any() else 0.0}
        return out.astype(bare.dtype), st


def lidar_manifest(cfg: LidarConfig, ground: LidarGround) -> dict:
    """The manifest entry (bareGround.lidar): attribution, and the holdout check_ground needs."""
    return {
        "dataset": cfg.dataset,
        "attribution": cfg.attribution,
        "license": cfg.license,
        "licenseUrl": cfg.license_url,
        "url": cfg.source_url,
        "intervalM": cfg.interval_m,
        "holdout_every": cfg.holdout_every,
        "lines": ground.lines,
        "heldOut": ground.held_out,
    }
