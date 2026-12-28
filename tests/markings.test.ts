/**
 * Surveyed road markings (src/terrain/markings.ts). Run with: npm test. Synthetic lines along a
 * straight road running east: matching, the left/right swap for lines surveyed the other way,
 * the profile breaks, and the attribute the ribbons carry. Painted shapes: draped on the tile's
 * cell triangles.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoadMesh, parseRoadFile } from '../src/terrain/roads.ts';
import { emitMarkingAreas, MARK_PATTERNS, MARK_VALUES, markRoads, marksAt, PAINT_MODE, parseMarkingFile } from '../src/terrain/markings.ts';

const code = (name: string) => MARK_PATTERNS.indexOf(name);
const KINDS = ['centre', 'edge', 'lane'];
const PATTERNS = ['solid', '3/9', 'solid|3/9', '2/2'];

// A 200 m road along z = 50 m (east), class 0, driven half width 4 m.
const road = () => parseRoadFile({ names: [], roads: [{ id: 1, c: 0, n: -1, p: [0, 500, 2000, 0] }] }).roads;

test('markings: centre and edge patterns along a road, swapped for reversed lines', () => {
  const roads = road();
  markRoads(roads, parseMarkingFile({
    kinds: KINDS,
    patterns: PATTERNS,
    lines: [
      [0, 0, 0, 500, 1000, 0], // solid centre, x 0–100 m
      [0, 2, 2000, 501, -1000, 0], // solid|3/9 surveyed westwards, x 200–100 m: solid on its left = the road's right
      [1, 0, 0, 465, 2000, 0], // solid edge on the left (north, z 46.5)
      [1, 3, 0, 532, 2000, 0], // broken edge on the right, 3.2 m out
      [2, 1, 0, 482, 2000, 0], // a broken lane line on the left, 1.8 m out
    ],
  }), [4]);
  const r = roads[0];
  assert.ok(r.marks, 'surveyed');
  const m = new Array<number>(MARK_VALUES).fill(0);
  marksAt(r, 50, m);
  assert.deepEqual(m.slice(0, 4), [code('solid'), 0, code('solid'), code('2/2')]);
  assert.ok(Math.abs(m[4] - 3.5) < 1e-3 && Math.abs(m[5] - 3.2) < 1e-3, `edge offsets ${m[4]}, ${m[5]}`);
  assert.deepEqual(m.slice(6), [code('3/9'), 0]);
  marksAt(r, 150, m);
  assert.equal(m[0], code('3/9|solid'));
  assert.equal(m[1], 0, 'small offsets are dropped on a two-lane road');
  assert.deepEqual(r.markBreaks, [100]);
});

test('markings: a side with no surveyed edge anywhere keeps the class edge line', () => {
  const roads = road();
  markRoads(roads, parseMarkingFile({ kinds: KINDS, patterns: PATTERNS, lines: [[0, 1, 0, 500, 2000, 0], [1, 0, 0, 465, 2000, 0]] }), [4]);
  const m = new Array<number>(MARK_VALUES).fill(0);
  marksAt(roads[0], 100, m);
  assert.equal(m[2], code('solid'));
  assert.equal(m[3], -1);
});

test('markings: roads with too little surveyed keep the shader markings', () => {
  const roads = road();
  markRoads(roads, parseMarkingFile({ kinds: KINDS, patterns: PATTERNS, lines: [[0, 0, 0, 500, 300, 0]] }), [4]);
  assert.equal(roads[0].marks, undefined);
  const m = new Array<number>(MARK_VALUES).fill(0);
  marksAt(roads[0], 10, m);
  assert.equal(m[0], -1);
});

test('markings: ribbons carry the profile, with a sharp change at a break', () => {
  const roads = road();
  markRoads(roads, parseMarkingFile({
    kinds: KINDS,
    patterns: PATTERNS,
    lines: [[0, 0, 0, 500, 1000, 0], [0, 1, 1000, 500, 1000, 0]],
  }), [4]);
  const h = new Float32Array(19 * 19);
  const mesh = buildRoadMesh(roads, h, {
    tileCells: 16, apron: 1, cellSize: 20, offsetX: 0, offsetZ: 0,
    halfWidths: [4.35], lifts: [0.03], spacing: 10, drivenHalf: [4],
  })!;
  assert.equal(mesh.mark.length, mesh.road.length);
  assert.equal(mesh.mark2.length, mesh.road.length);
  // Every vertex has the pattern of its own side of x = 100 m (no code in between).
  for (let v = 0; v < mesh.mark.length / 4; v++) {
    const x = mesh.positions[v * 3];
    if (Math.abs(x - 100) < 0.025) continue;
    assert.equal(mesh.mark[v * 4], x < 100 ? code('solid') : code('3/9'), `vertex at x ${x}`);
  }
});

test('markings: painted shapes are draped on the cell triangles, holes left out', () => {
  // A 16 m square at x, z 12–28 m with a 2 m hole, on a 4-cell tile of 10 m cells (apron 1)
  // whose surface is a plane: y = 0.1 x + 0.05 z.
  const file = parseMarkingFile({
    kinds: [], patterns: [], lines: [], areaKinds: ['stop'],
    areas: [[0, 2, 4, 1200, 1200, 1600, 0, 0, 1600, -1600, 0, 4, 1400, 1400, 0, 200, 200, 0, 0, -200]],
  });
  const T = 4, c = 10, n = T + 3;
  const h = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h[j * n + i] = 0.1 * (i - 1) * c + 0.05 * (j - 1) * c;
  const params = { tileCells: T, apron: 1, cellSize: c, offsetX: 0, offsetZ: 0, halfWidths: [4], lifts: [0.03], spacing: 2, drivenHalf: [4] };
  const emit = (offsetX: number, skip?: () => boolean) => {
    const out = { pos: [] as number[], nrm: [] as number[], att: [] as number[], jn: [] as number[], idx: [] as number[] };
    emitMarkingAreas(file, h, { ...params, offsetX }, out, 0.04, skip);
    return out;
  };
  const out = emit(0);
  let area = 0;
  for (let t = 0; t < out.idx.length; t += 3) {
    const v = [0, 1, 2].map((k) => [out.pos[out.idx[t + k] * 3], out.pos[out.idx[t + k] * 3 + 2]]);
    const cross = (v[1][1] - v[0][1]) * (v[2][0] - v[0][0]) - (v[1][0] - v[0][0]) * (v[2][1] - v[0][1]);
    assert.ok(cross >= 0, 'faces up');
    area += cross / 2;
    // Inside one cell, on one side of its diagonal (heightGrid.ts).
    const cx = v.reduce((q, p) => q + p[0], 0) / 3, cz = v.reduce((q, p) => q + p[1], 0) / 3;
    const X0 = Math.floor(cx / c) * c, Z0 = Math.floor(cz / c) * c, side = Math.sign(cx + cz - X0 - Z0 - c);
    for (const [x, z] of v) {
      assert.ok(x >= X0 - 1e-6 && x <= X0 + c + 1e-6 && z >= Z0 - 1e-6 && z <= Z0 + c + 1e-6, 'within a cell');
      assert.ok(side * (x + z - X0 - Z0 - c) >= -1e-6, 'one side of the diagonal');
    }
  }
  assert.ok(Math.abs(area - (16 * 16 - 2 * 2)) < 1e-6, `painted area ${area}`);
  for (let k = 0; k < out.pos.length; k += 3) {
    assert.ok(Math.abs(out.pos[k + 1] - (0.1 * out.pos[k] + 0.05 * out.pos[k + 2] + 0.04)) < 1e-4, 'on the surface, lifted');
  }
  assert.ok(out.att.every((v, k) => k % 4 !== 3 || v === PAINT_MODE));
  assert.equal(emit(40).idx.length, 0, 'not on a tile it does not touch');
  assert.equal(emit(0, () => true).idx.length, 0, 'refused by skip');
});
