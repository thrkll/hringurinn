"""Road smoothness of a generated region: vertical curvature and cross slope of the drivable
level-0 surface (same triangulation as the game and the physics) along every road.

Usage: python pipeline/check_roads.py [region]     (default: hengill)
"""
import gzip
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demtiles.writer import decode_tile  # noqa: E402

R = str(Path(__file__).resolve().parent.parent / "public" / "terrain" / (sys.argv[1] if len(sys.argv) > 1 else "hengill")) + "/"
m = json.load(open(R + 'manifest.json', encoding='utf-8'))
T = m['tiling']['tileCells']; res = m['grid']['resolution']; e = m['encoding']
H = np.full((m['grid']['cellsY'] + 1, m['grid']['cellsX'] + 1), m['fallbackElevation'], dtype=np.float32)
roads = {}
for rx, ry, _, _, _, has_roads in m['roots']:
    if not has_roads:
        continue
    root_path = m['tiling']['rootPath'].format(x=rx, y=ry)
    root = json.loads(Path(R, root_path).read_bytes())
    for x, y, *_ in root['tiles'].get('0', []):
        tile_path = m['tiling']['path'].format(z=0, x=x, y=y)
        q, _, _ = decode_tile(Path(R, tile_path).read_bytes(), T + 3)
        H[y*T:(y+1)*T+1, x*T:(x+1)*T+1] = q[1:-1, 1:-1] * e['scale'] + e['offset']
    road_path = m['roads']['path'].format(x=rx, y=ry)
    with gzip.open(Path(R, road_path)) as f:
        for road in json.load(f)['roads']:
            roads[road['id']] = road

def surf(x, z):
    u, v = x / res, z / res
    i = np.clip(np.floor(u).astype(int), 0, H.shape[1]-2); j = np.clip(np.floor(v).astype(int), 0, H.shape[0]-2)
    fx, fz = u - i, v - j
    h00, h10, h01, h11 = H[j, i], H[j, i+1], H[j+1, i], H[j+1, i+1]
    a = h00 + (h10-h00)*fx + (h01-h00)*fz
    b = h11 + (h01-h11)*(1-fx) + (h10-h11)*(1-fz)
    return np.where(fx + fz <= 1, a, b)
classes = m['roads']['classes']
stats = {}
for r in roads.values():
    c = classes[r['c']]
    p = np.cumsum(np.array(r['p']).reshape(-1, 2), axis=0) / 10
    s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(p, axis=0).T))])
    if s[-1] < 60: continue
    t = np.arange(0, s[-1], 2.0)
    x, z = np.interp(t, s, p[:, 0]), np.interp(t, s, p[:, 1])
    ok = (x > 1) & (z > 1) & (x < H.shape[1]*res - 11) & (z < H.shape[0]*res - 11)
    if ok.sum() < 20: continue
    h = surf(x, z)
    # vertical curvature (1/m) from second difference over 2 m; grade change per 10 m
    k = np.abs(h[2:] - 2*h[1:-1] + h[:-2]) / 4.0
    tx, tz = np.gradient(x), np.gradient(z); L = np.hypot(tx, tz) + 1e-9; nx, nz = tz/L, -tx/L
    hw = c['width'] / 2
    cross = np.abs(surf(x + nx*hw, z + nz*hw) - surf(x - nx*hw, z - nz*hw)) / (2*hw)
    sel = ok[1:-1]
    st = stats.setdefault(c['name'], {'k': [], 'x': []})
    st['k'].append(k[sel]); st['x'].append(cross[ok])
print(f"{'class':14s} {'km':>6s} {'curv p50':>9s} {'p95':>7s} {'p99':>7s} {'cross% p50':>10s} {'p95':>6s}")
for name, st in stats.items():
    k = np.concatenate(st['k']); x = np.concatenate(st['x'])
    print(f"{name:14s} {len(k)*2/1000:6.1f} {np.percentile(k,50)*1000:9.2f} {np.percentile(k,95)*1000:7.2f} {np.percentile(k,99)*1000:7.2f} {np.percentile(x,50)*100:10.1f} {np.percentile(x,95)*100:6.1f}")
print('(curvature in 1/km: 1000/R, R = vertical curve radius; design minimum crest R for 90 km/h is ~ 6000 m => 0.17)')
