/**
 * Road surface polygons (src/terrain/surfaces.ts): parsing, drawing on a tile's grid triangles
 * and point queries. Run with: npm test. Synthetic tiles on flat ground.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  carveTerrain, emitSurfaces, latticeHeight, LINE_MODE, parseSurfaceTile, SURFACE_GRAVEL, SURFACE_MODE, SURFACE_OUTER, SURFACE_PAVED,
  surfaceAge, SurfaceIndex, surfaceKey, type RawSurfaceHeights, type RawSurfaceTile, type SkirtOut, type SurfaceFile,
} from '../src/terrain/surfaces.ts';
import type { RoadMeshOut, RoadMeshParams } from '../src/terrain/roads.ts';

const T = 16;
const A = 1;
const cell = 10;
const flat = new Float32Array((T + 1 + 2 * A) ** 2);

function params(over: Partial<RoadMeshParams> = {}): RoadMeshParams {
  return { tileCells: T, apron: A, cellSize: cell, offsetX: 0, offsetZ: 0, halfWidths: [4, 2], lifts: [0.03, 0.03], spacing: 3, drivenHalf: [3, 1.5], ...over };
}

/** A ring as the pipeline writes it: [x, z, d] points in metres → delta-coded cm, d not delta coded. */
function ring(pts: [number, number, number][]): number[] {
  const r: number[] = [];
  let px = 0, pz = 0;
  for (const [x, z, d] of pts) {
    const qx = Math.round(x * 100), qz = Math.round(z * 100);
    r.push(qx - px, qz - pz, Math.round(d * 100));
    px = qx;
    pz = qz;
  }
  return r;
}

const square = (x0: number, z0: number, x1: number, z1: number, d = 0): [number, number, number][] =>
  [[x0, z0, d], [x1, z0, d], [x1, z1, d], [x0, z1, d]];

function file(...tiles: [number, number, RawSurfaceTile][]): SurfaceFile {
  const f: SurfaceFile = { tiles: new Map() };
  for (const [tx, tz, raw] of tiles) f.tiles.set(surfaceKey(tx, tz), parseSurfaceTile(tx, tz, raw));
  return f;
}

const noStyle = (_x: number, _z: number, out: number[]) => {
  out[0] = 1.5; // a shoulder everywhere, so the outer band is drawn
  out[1] = 0;
  out[2] = 0;
  out[3] = 0;
};

function emit(f: SurfaceFile, baseSize: number, over: Partial<RoadMeshParams> = {}, lineLift?: number): RoadMeshOut {
  const out: RoadMeshOut = { pos: [], nrm: [], att: [], jn: [], idx: [] };
  emitSurfaces(f, baseSize, flat, params(over), out, 0.02, noStyle, lineLift);
  return out;
}

/** Area seen from above of the triangles whose vertices have class attribute `mode`, and whether all face up. */
function area(out: RoadMeshOut, mode: (m: number) => boolean): { area: number; up: boolean } {
  let a = 0, up = true;
  const P = out.pos;
  for (let t = 0; t < out.idx.length; t += 3) {
    const [i, j, k] = [out.idx[t], out.idx[t + 1], out.idx[t + 2]];
    if (!mode(out.att[i * 4 + 3])) continue;
    // Upward normal of (j − i) × (k − i) with y up: (dz1·dx2 − dx1·dz2) > 0.
    const dx1 = P[j * 3] - P[i * 3], dz1 = P[j * 3 + 2] - P[i * 3 + 2];
    const dx2 = P[k * 3] - P[i * 3], dz2 = P[k * 3 + 2] - P[i * 3 + 2];
    const cr = dz1 * dx2 - dx1 * dz2;
    if (cr < -1e-9) up = false;
    a += Math.abs(cr) / 2;
  }
  return { area: a, up };
}

const paved = (m: number) => Math.floor(m) === SURFACE_MODE + SURFACE_PAVED;

test('parses delta-coded rings, holes and lines', () => {
  const raw: RawSurfaceTile = [
    [ring(square(10, 10, 30, 30, -1)), ring(square(18, 18, 22, 22, 0.5))],
    [[SURFACE_PAVED, 0, 1]],
    [[0, 300, 900, 12, 150, 500, 4000, 1000, 0, 1000, 0]],
    [[0, 1, 3, 1000, 1000, 100, 0, -100, 100]],
  ];
  const t = parseSurfaceTile(2, 3, raw);
  assert.equal(t.polys.length, 1);
  const p = t.polys[0];
  assert.deepEqual(Array.from(p.xz.slice(0, 8)), [10, 10, 30, 10, 30, 30, 10, 30]);
  assert.deepEqual(p.holes, [4]);
  assert.equal(p.d[0], -1);
  assert.equal(p.d[4], 0.5);
  assert.deepEqual([p.minX, p.minZ, p.maxX, p.maxZ], [10, 10, 30, 30]);
  const l = t.lines[0];
  assert.deepEqual([l.kind, l.on, l.off, l.width, l.phase], [0, 3, 9, 0.12, 1.5]);
  assert.deepEqual(Array.from(l.xz), [5, 40, 15, 40, 25, 40]);
  assert.deepEqual(t.paint[0].xz, [10, 10, 11, 10, 10, 11]);
});

test('a polygon is drawn on the grid triangles with its area, facing up, at the lift', () => {
  const f = file([0, 0, [[ring(square(13, 17, 57, 41, -2)), ring(square(30, 25, 40, 30, -1))], [[SURFACE_PAVED, 0, 1]]]]);
  const out = emit(f, T * cell);
  const { area: a, up } = area(out, paved);
  assert.ok(Math.abs(a - (44 * 24 - 10 * 5)) < 1e-6, `area ${a}`);
  assert.ok(up, 'all triangles face up');
  for (let v = 1; v < out.pos.length; v += 3) assert.ok(Math.abs(out.pos[v] - 0.02) < 1e-9);
  // No triangle crosses a grid line or a cell diagonal.
  for (let t = 0; t < out.idx.length; t += 3) {
    let cx = 0, cz = 0;
    for (let k = 0; k < 3; k++) {
      cx += out.pos[out.idx[t + k] * 3] / 3;
      cz += out.pos[out.idx[t + k] * 3 + 2] / 3;
    }
    const gi = Math.floor(cx / cell), gj = Math.floor(cz / cell), below = cx + cz < (gi + gj + 1) * cell;
    for (let k = 0; k < 3; k++) {
      const x = out.pos[out.idx[t + k] * 3], z = out.pos[out.idx[t + k] * 3 + 2];
      assert.ok(x >= gi * cell - 1e-6 && x <= (gi + 1) * cell + 1e-6 && z >= gj * cell - 1e-6 && z <= (gj + 1) * cell + 1e-6);
      const s = x + z - (gi + gj + 1) * cell;
      assert.ok(below ? s <= 1e-6 : s >= -1e-6, 'on one side of the diagonal');
    }
  }
  // The distance to the edge is interpolated: -2 on the outline, -1 on the hole.
  for (let v = 0; v < out.att.length; v += 4) assert.ok(out.att[v + 2] >= -2 - 1e-6 && out.att[v + 2] <= -1 + 1e-6);
});

test('a polygon in two base tiles is drawn once, each part from its own tile', () => {
  // Both base tiles (80 m) carry the polygon, as the pipeline writes them with a margin.
  const raw: RawSurfaceTile = [[ring(square(60, 20, 100, 40))], [[SURFACE_PAVED, 0]]];
  const f = file([0, 0, raw], [1, 0, raw]);
  assert.ok(Math.abs(area(emit(f, 80), paved).area - 40 * 20) < 1e-6);
  // A tile further east (offset 80) sees only the second base tile's part.
  const east = emit(f, 80, { offsetX: 80 });
  assert.ok(Math.abs(area(east, paved).area - 20 * 20) < 1e-6);
});

test('dashed lines are drawn as strips of their width with the line mode', () => {
  const raw: RawSurfaceTile = [[], [], [[0, 300, 900, 20, 0, 1000, 5000, 6000, 0]]];
  const out = emit(file([0, 0, raw]), T * cell, {}, 0.03);
  const lines = area(out, (m) => m === LINE_MODE);
  // 60 m at 3 m on, 9 off: 5 dashes of 3 m × 0.2 m.
  assert.ok(Math.abs(lines.area - 5 * 3 * 0.2) < 1e-6, `area ${lines.area}`);
  assert.ok(lines.up);
  for (let v = 1; v < out.pos.length; v += 3) assert.ok(Math.abs(out.pos[v] - 0.03) < 1e-9);
});

test('point queries prefer the carriageway to the outer band and respect holes', () => {
  const f = file([0, 0, [
    [ring(square(0, 0, 100, 100, 2)), ring(square(10, 10, 90, 90, -1)), ring(square(40, 40, 60, 60, -1)), ring(square(92, 92, 98, 98, -1))],
    [[SURFACE_OUTER, 0, 1], [SURFACE_PAVED, 1, 2], [SURFACE_GRAVEL, 3]],
  ]]);
  const idx = new SurfaceIndex(f, 128);
  assert.ok(idx.covers(50, 50));
  assert.ok(!idx.covers(130, 50));
  assert.ok(idx.at(20, 20));
  assert.equal(idx.surface, SURFACE_PAVED);
  assert.ok(Math.abs(idx.d + 1) < 1e-6);
  assert.ok(idx.at(5, 50));
  assert.equal(idx.surface, SURFACE_OUTER);
  assert.ok(idx.d > -1 && idx.d < 2);
  assert.ok(!idx.at(50, 50), 'in the hole');
  assert.ok(idx.at(95, 95));
  assert.equal(idx.surface, SURFACE_GRAVEL);
  assert.ok(!idx.at(110, 50));
});

/** Heights as build_surfaces.py encode_heights writes them: [step cm, n, base cm, runs, carve]. */
function encodeHeights(step: number, n: number, at: (i: number, j: number) => number, carve: [number, number][]): RawSurfaceHeights {
  const cm = new Float64Array(n * n).map((_, k) => Math.round(at(k % n, Math.floor(k / n)) * 100));
  let base = Infinity;
  for (const v of cm) if (v === v) base = Math.min(base, v);
  const ok = (r: number, c: number) => r >= 0 && c >= 0 && cm[r * n + c] === cm[r * n + c];
  const val = (r: number, c: number) => cm[r * n + c] - base;
  const runs: number[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; ) {
      if (!ok(r, c)) { c++; continue; }
      const a = c;
      while (c < n && ok(r, c)) c++;
      runs.push(r, a, c - a);
      for (let q = a; q < c; q++) {
        const l = ok(r, q - 1), u = ok(r - 1, q), ul = ok(r - 1, q - 1);
        const pred = l && u && ul ? val(r, q - 1) + val(r - 1, q) - val(r - 1, q - 1) : l ? val(r, q - 1) : u ? val(r - 1, q) : 0;
        runs.push(val(r, q) - pred);
      }
    }
  }
  const cv: number[] = [];
  let prev = 0;
  for (const [k, depth] of carve) {
    cv.push(k - prev, Math.round(depth * 100));
    prev = k;
  }
  return [Math.round(step * 100), n, base, runs, cv];
}

/** A sloping road band across the tile (z 70..90 m) with heights, on flat terrain. */
const bandHeights = (i: number, j: number) => (j * 2.5 >= 65 && j * 2.5 <= 95 ? 5 + i * 0.05 + (j % 3) * 0.01 : NaN);

test('surface heights decode to the lattice, NaN off the surfaces, and bilinear between nodes', () => {
  const raw: RawSurfaceTile = [[], [], [], [], encodeHeights(2.5, 65, bandHeights, [[20, 0.5], [21, 0.25]])];
  const t = file([0, 0, raw]).tiles.get(surfaceKey(0, 0))!;
  const hs = t.heights!;
  assert.equal(hs.step, 2.5);
  assert.equal(hs.n, 65);
  for (let j = 0; j < 65; j++) {
    for (let i = 0; i < 65; i++) {
      const want = bandHeights(i, j), got = hs.h[j * 65 + i];
      if (want !== want) assert.ok(got !== got, `node ${i},${j} has no surface`);
      else assert.ok(Math.abs(got - want) < 0.006, `node ${i},${j}: ${got} vs ${want}`);
    }
  }
  assert.deepEqual([...hs.carve], [20, 0.5, 21, 0.25]);
  // Between nodes 4 and 5 along x on row 30 (z = 75 m): halfway between their heights.
  const mid = latticeHeight(hs, 11.25, 75);
  assert.ok(Math.abs(mid - (hs.h[30 * 65 + 4] + hs.h[30 * 65 + 5]) / 2) < 1e-5);
  assert.ok(Number.isNaN(latticeHeight(hs, 10, 10)), 'no surface far from the band');
});

test('carving lowers the samples the file lists, in the decoded tile layout with its apron', () => {
  // The file's sample grid has one sample beyond each edge: index (j + 1) * (T + 3) + i + 1.
  const k = (i: number, j: number) => (j + 1) * (T + 3) + i + 1;
  const raw: RawSurfaceTile = [[], [], [], [], encodeHeights(2.5, 65, bandHeights, [[k(-1, -1), 1], [k(3, 7), 0.4], [k(T + 1, 2), 0.2]])];
  const hs = file([0, 0, raw]).tiles.get(surfaceKey(0, 0))!.heights!;
  const n = T + 1 + 2 * A;
  const h = new Float32Array(n * n).fill(10);
  carveTerrain(h, T, A, hs);
  const at = (i: number, j: number) => h[(j + A) * n + i + A];
  assert.ok(Math.abs(at(-1, -1) - 9) < 1e-6);
  assert.ok(Math.abs(at(3, 7) - 9.6) < 1e-6);
  assert.ok(Math.abs(at(T + 1, 2) - 9.8) < 1e-6);
  assert.equal(h.reduce((s, v) => s + (v < 10 ? 1 : 0), 0), 3, 'nothing else is lowered');
});

test('a surface with its own heights is drawn at them, with skirts down to the terrain', () => {
  const raw: RawSurfaceTile = [
    [ring(square(0, 70, 160, 90))], [[SURFACE_PAVED, 0]], [], [],
    encodeHeights(2.5, 65, (_i, j) => (j * 2.5 >= 65 && j * 2.5 <= 95 ? 3 : NaN), []),
  ];
  const f = file([0, 0, raw]);
  const out: RoadMeshOut = { pos: [], nrm: [], att: [], jn: [], idx: [] };
  const skirts: SkirtOut = { pos: [], nrm: [], idx: [] };
  const polyEnd: number[] = [];
  emitSurfaces(f, 160, flat, params(), out, 0.02, noStyle, undefined, skirts, polyEnd);
  let n = 0;
  for (let t = 0; t < polyEnd[0]; t++) {
    const y = out.pos[out.idx[t] * 3 + 1];
    assert.ok(Math.abs(y - 3.02) < 1e-4, `paved vertex at ${y} (${out.pos[out.idx[t] * 3]}, ${out.pos[out.idx[t] * 3 + 2]}, mode ${out.att[out.idx[t] * 4 + 3]})`);
    n++;
  }
  assert.ok(n > 0);
  // (The polygon reaches the tile's far edge, x = 160: drawn at its own edge nodes there.)
  // Skirts run from the surface's edge (3 m) down to the flat terrain (0 m), on both long edges.
  assert.ok(skirts.idx.length > 0);
  let top = 0, foot = 0;
  for (let v = 0; v < skirts.pos.length; v += 3) {
    if (skirts.pos[v + 1] > 2.5) top++;
    else if (skirts.pos[v + 1] < 0.1) foot++;
  }
  assert.ok(top > 0 && foot > 0, `skirt tops ${top}, feet ${foot}`);
});

test('surfaceAge is continuous across the map and within 0..1', () => {
  let lo = 1, hi = 0;
  for (let k = 0; k < 4000; k++) {
    const x = -3000 + k * 1.7, z = 500 + k * 0.9;
    const a = surfaceAge(x, z);
    lo = Math.min(lo, a);
    hi = Math.max(hi, a);
    assert.ok(Math.abs(surfaceAge(x + 0.05, z + 0.05) - a) < 0.01, `step at ${x}, ${z}`);
  }
  assert.ok(lo >= 0 && hi <= 1 && hi - lo > 0.3, `range ${lo}..${hi}`);
});
