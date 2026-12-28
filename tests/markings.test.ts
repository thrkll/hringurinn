/**
 * Surveyed road markings (src/terrain/markings.ts). Run with: npm test. Synthetic lines along a
 * straight road running east: matching, the left/right swap for lines surveyed the other way,
 * the profile breaks, and the attribute the ribbons carry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoadMesh, parseRoadFile } from '../src/terrain/roads.ts';
import { MARK_PATTERNS, MARK_VALUES, markRoads, marksAt, parseMarkingFile } from '../src/terrain/markings.ts';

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
