/**
 * Retaining walls (src/terrain/walls.ts). Run with: npm test. A synthetic fill wall on a flat tile.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Builder } from '../src/terrain/meshBuilder.ts';
import { parseRoadFile } from '../src/terrain/roads.ts';
import { emitWalls, parseWalls } from '../src/terrain/walls.ts';

const CELLS = 16, APRON = 1, CELL = 10;

test('walls: parsed from road files, optional', () => {
  const file = parseRoadFile({ names: [], roads: [{ id: 0, c: 0, n: -1, p: [0, 0, 1000, 0] }] });
  assert.deepEqual(file.walls, []);
  // Face along z = 20 m from x = 10 to 50 m, top 5 m, cap back to z = 10 m.
  const walls = parseWalls([{ r: 0, k: -1, p: [100, 200, 500, 100, 100, 200, 0, 0, 200, 0, 200, 0, 0, 200, 0] }]);
  assert.equal(walls.length, 1);
  assert.deepEqual(Array.from(walls[0].xs), [10, 30, 50]);
  assert.deepEqual(Array.from(walls[0].bzs), [10, 10, 10]);
  assert.deepEqual(Array.from(walls[0].tops), [5, 5, 5]);
});

test('walls: faces from the top into the ground, once per tile, facing away from the cap', () => {
  const n = CELLS + 1 + 2 * APRON;
  const h = new Float32Array(n * n).fill(1); // flat ground at 1 m
  const walls = parseWalls([{ r: 0, k: -1, p: [100, 200, 500, 100, 100, 200, 0, 0, 200, 0, 200, 0, 0, 200, 0] }]);
  const out = new Builder();
  const p = { tileCells: CELLS, apron: APRON, cellSize: CELL, offsetX: 0, offsetZ: 0, colour: [0.5, 0.5, 0.5], sink: 0.5 };
  emitWalls(out, walls, h, p);
  // 2 segments × (face + cap) + 2 end faces, 4 vertices each.
  assert.equal(out.pos.length / 3, 6 * 4);
  const ys = out.pos.filter((_, i) => i % 3 === 1);
  assert.equal(Math.max(...ys), 5);
  assert.equal(Math.min(...ys), 0.5);
  // The first face's normal points +z (away from the cap at z = 10).
  assert.deepEqual(out.nrm.slice(0, 3).map((v) => v + 0), [0, 0, 1]);
  // A neighbouring tile does not draw them again.
  const other = new Builder();
  emitWalls(other, walls, h, { ...p, offsetX: CELLS * CELL });
  assert.equal(other.pos.length, 0);
});

test('walls: drawn from a road file without bridges, in their own colour', () => {
  // Walls do not depend on bridges: a road file with walls and no bridges still has them.
  const file = parseRoadFile({
    names: [],
    roads: [{ id: 0, c: 0, n: -1, p: [0, 0, 1000, 0] }],
    walls: [{ r: 0, k: 1, p: [100, 200, 500, 100, 100, 200, 0, 0, 200, 0, 200, 0, 0, 200, 0] }],
  });
  assert.equal(file.bridges.length, 0);
  assert.equal(file.walls.length, 1);
  const n = CELLS + 1 + 2 * APRON;
  const h = new Float32Array(n * n).fill(1);
  const out = new Builder();
  emitWalls(out, file.walls, h, { tileCells: CELLS, apron: APRON, cellSize: CELL, offsetX: 0, offsetZ: 0, colour: [0.8, 0.4, 0.2], sink: 0.6 });
  // Face in the wall colour, cap darker (walls.ts CAP_SHADE).
  assert.deepEqual(out.col.slice(0, 3), [204, 102, 51]);
  assert.deepEqual(out.col.slice(12, 15), [Math.round(0.8 * 0.85 * 255), Math.round(0.4 * 0.85 * 255), Math.round(0.2 * 0.85 * 255)]);
  // The face reaches sink metres below the ground.
  assert.equal(Math.min(...out.pos.filter((_, i) => i % 3 === 1)), 1 - 0.6);
});
