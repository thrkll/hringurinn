/**
 * Road surface polygons (src/terrain/surfaces.ts): parsing, drawing on a tile's grid triangles
 * and point queries. Run with: npm test. Synthetic tiles on flat ground.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emitSurfaces, LINE_MODE, parseSurfaceTile, SURFACE_GRAVEL, SURFACE_MODE, SURFACE_OUTER, SURFACE_PAVED,
  SurfaceIndex, surfaceKey, type RawSurfaceTile, type SurfaceFile,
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
