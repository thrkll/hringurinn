/** Town ground areas and building margins (src/terrain/ground.ts). Run with: npm test */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { config } from '../src/config.ts';
import { BuildingSet } from '../src/terrain/buildings.ts';
import { buildingHalo, GROUND_CLASSES, triangulateGround, type GroundFile } from '../src/terrain/ground.ts';

const triangleArea = (v: Float32Array, t: number) => {
  const o = t * 12;
  return Math.abs((v[o + 4] - v[o]) * (v[o + 9] - v[o + 1]) - (v[o + 8] - v[o]) * (v[o + 5] - v[o + 1])) / 2;
};

test('areas: triangulated to their own area, classes mapped, unknown classes dropped', () => {
  const file: GroundFile = {
    version: 1,
    classes: ['paved', 'lawn', 'pond'],
    areas: [
      [0, 0, 0, 0, 100, 100, 100, 100, 0], // 10 m x 10 m, paved
      [1, 0, 0, 0, 200, 200, 200, 200, 100, 100, 100, 100, 0], // an L of 300 m², lawn
      [2, 0, 0, 0, 50, 50, 50], // unknown: dropped
    ],
  };
  const m = triangulateGround(file);
  let paved = 0, lawn = 0;
  for (let t = 0; t < m.count / 3; t++) {
    const code = m.vertices[t * 12 + 3];
    if (code === GROUND_CLASSES.indexOf('paved') * 100) paved += triangleArea(m.vertices, t);
    else if (code === GROUND_CLASSES.indexOf('lawn') * 100) lawn += triangleArea(m.vertices, t);
    else assert.fail(`unexpected code ${code}`);
  }
  assert.ok(Math.abs(paved - 100) < 1e-6, `paved ${paved} m²`);
  assert.ok(Math.abs(lawn - 300) < 1e-6, `lawn ${lawn} m²`);
});

test('building margins: one band per wall, reaching out of the footprint', () => {
  const set = new BuildingSet({ version: 1, kinds: ['house'], buildings: [[0, 60, 0, 1000, 1000, 1000, 1060, 1100, 1060, 1100, 1000]] }, 256);
  const m = buildingHalo(set, [0], config.ground.halo, config.ground.contact.width, 0, 0);
  assert.equal(m.count, 4 * 6);
  const [cls, reach] = config.ground.halo.house;
  for (let k = 0; k < m.count; k++) {
    const x = m.vertices[k * 4], z = m.vertices[k * 4 + 1], d = m.vertices[k * 4 + 2], code = m.vertices[k * 4 + 3];
    assert.equal(code, GROUND_CLASSES.indexOf(cls as 'lawn') * 100 + reach);
    if (d === 0) assert.ok(set.contains(x, z, 0.01), 'the inner edge is under the wall');
    else {
      assert.equal(d, reach);
      assert.ok(!set.contains(x, z, reach - 0.01), 'the outer edge is `reach` out');
    }
  }
});

test('the region ground files are valid and listed in the manifest', () => {
  for (const region of ['hengill', 'sw']) {
    const manifest = JSON.parse(readFileSync(new URL(`../public/terrain/${region}/manifest.json`, import.meta.url), 'utf8'));
    const info = manifest.ground as { path: string; roots: [number, number, number][]; count: number };
    assert.equal(info.roots.reduce((n, r) => n + r[2], 0), info.count, 'the per-file counts add up');
    const [rx, ry, count] = info.roots[0];
    const file = JSON.parse(readFileSync(new URL(`../public/terrain/${region}/${info.path.replace('{x}', String(rx)).replace('{y}', String(ry))}`, import.meta.url), 'utf8')) as GroundFile;
    assert.equal(file.areas.length, count);
    const m = triangulateGround(file);
    for (let k = 0; k < m.vertices.length; k++) assert.ok(Number.isFinite(m.vertices[k]));
    assert.ok(m.count > 0);
  }
});
