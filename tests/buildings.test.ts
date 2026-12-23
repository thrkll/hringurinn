/** Building footprints and their geometry (src/terrain/buildings.ts). Run with: npm test */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { config } from '../src/config.ts';
import { BuildingSet, buildingGeometry, CLADDINGS, ROOF_PITCHED, type BuildingFile } from '../src/terrain/buildings.ts';

// A 10 m x 6 m gable house (counter-clockwise seen from above: x east, z south) and an L-shaped flat building.
const file: BuildingFile = {
  version: 1,
  kinds: ['house', 'cabin', 'farm', 'industrial', 'greenhouse', 'apartments', 'church'],
  buildings: [
    [0, 60, 15, 1000, 1000, 1000, 1060, 1100, 1060, 1100, 1000],
    [3, 80, 0, 2000, 2000, 2000, 2200, 2200, 2200, 2200, 2100, 2100, 2100, 2100, 2000],
  ],
};

test('footprints: point-in-polygon with a margin, including concave shapes', () => {
  const set = new BuildingSet(file, 256);
  assert.equal(set.count, 2);
  assert.ok(set.contains(105, 103, 0), 'inside the house');
  assert.ok(!set.contains(105, 108, 0), 'outside the house');
  assert.ok(set.contains(105, 107, 1.5), 'within the margin');
  assert.ok(set.contains(205, 215, 0), 'inside the L');
  assert.ok(!set.contains(215, 205, 0), 'in the notch of the L');
});

test('geometry: closed walls from below the ground to the eaves, a gable ridge, outward normals', () => {
  const set = new BuildingSet(file, 256);
  const slope = (gx: number) => 50 + 0.1 * gx; // ground rising to the east
  const mesh = buildingGeometry(set, [0, 1], (gx) => slope(gx), () => 0, config.buildings.palette, 0, 0)!;
  assert.ok(mesh);
  const p = mesh.positions, n = mesh.normals;
  let minY = Infinity, maxY = -Infinity;
  for (let k = 0; k < 4 * 3 * 2 * 3; k += 3) { // the house's wall vertices come first
    minY = Math.min(minY, p[k + 1]);
    maxY = Math.max(maxY, p[k + 1]);
  }
  const lo = slope(100), hi = slope(110);
  assert.ok(Math.abs(minY - (lo - 0.3)) < 1e-4, `walls start below the lowest ground (${minY})`);
  assert.ok(Math.abs(maxY - ((lo + hi) / 2 + 6 - 1.5)) < 1e-4, `eaves at floor + height - roof (${maxY})`);
  let top = -Infinity;
  for (let k = 1; k < mesh.count * 3; k += 3) if (p[k - 1] < 150) top = Math.max(top, p[k]);
  assert.ok(Math.abs(top - ((lo + hi) / 2 + 6)) < 1e-4, `ridge at floor + height (${top})`);
  // Every triangle's winding agrees with its normal (front faces outward).
  for (let t = 0; t < mesh.count / 3; t++) {
    const o = t * 9;
    const ux = p[o + 3] - p[o], uy = p[o + 4] - p[o + 1], uz = p[o + 5] - p[o + 2];
    const vx = p[o + 6] - p[o], vy = p[o + 7] - p[o + 1], vz = p[o + 8] - p[o + 2];
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
    assert.ok(fx * n[o] + fy * n[o + 1] + fz * n[o + 2] >= -1e-6, `triangle ${t} faces its normal`);
  }
  // Wall normals point away from the footprint's centre.
  const cx = 105, cz = 103;
  for (let t = 0; t < 8; t++) {
    const o = t * 9;
    const mx = (p[o] + p[o + 3] + p[o + 6]) / 3, mz = (p[o + 2] + p[o + 5] + p[o + 8]) / 3;
    assert.ok((mx - cx) * n[o] + (mz - cz) * n[o + 2] > 0, `wall ${t} faces outward`);
  }
});

test('window pattern data: wall vertices know their place on the wall, roofs have none', () => {
  const set = new BuildingSet(file, 256);
  const mesh = buildingGeometry(set, [0, 1], () => 50, () => 0, config.buildings.palette, 0, 0)!;
  const f = mesh.facade, p = mesh.positions, n = mesh.normals;
  assert.equal(f.length, (mesh.count / 3) * 12);
  const style = config.buildings.palette.windows.house;
  for (let v = 0; v < mesh.count; v++) {
    const wallVertex = n[v * 3 + 1] === 0;
    const w = f[v * 4 + 3];
    if (!wallVertex) { assert.equal(w, 0, `roof vertex ${v} has no windows`); continue; }
    if (w === 0) continue; // a gable triangle
    const half = f[v * 4 + 2] % 1000; // + 1000 × the building's seed
    assert.ok(Math.abs(Math.abs(f[v * 4]) - half) < 2e-3, `wall vertex ${v} sits at a wall end (u = ±half)`);
    assert.ok(Math.abs(f[v * 4 + 1] - (p[v * 3 + 1] - 50)) < 1e-4, `v is the height above the floor`);
  }
  // The house's first wall (6 m long, eaves 4.5 m above the floor): half length, style and wall height.
  assert.ok(Math.abs((f[2] % 1000) - 3) < 2e-3);
  const seed = Math.floor(f[2] / 1000);
  assert.ok(seed >= 0 && seed < 32, `seed ${seed} in 0–31`);
  assert.ok(Math.abs(f[3] - (style * 1000 + 4.5)) < 1e-4);
  // One door, on the house's longest wall (10 m): the 500 flag on that wall's 6 vertices only.
  const doorWalls = new Set<number>();
  for (let v = 0; v < 4 * 6; v++) if (f[v * 4 + 3] % 1000 >= 500) doorWalls.add(Math.floor(v / 6));
  assert.equal(doorWalls.size, 1);
  const wall = [...doorWalls][0];
  assert.ok(Math.abs((f[wall * 6 * 4 + 2] % 1000) - 5) < 2e-3, 'the door is on a 10 m wall');
});

test('geometry waits for the ground', () => {
  const set = new BuildingSet(file, 256);
  assert.equal(buildingGeometry(set, [0], () => null, () => 0, config.buildings.palette, 0, 0), null);
});

test('the Hengill building files are valid and listed in the manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('../public/terrain/hengill/manifest.json', import.meta.url), 'utf8'));
  const info = manifest.buildings as { path: string; roots: [number, number, number][]; count: number };
  assert.equal(info.roots.reduce((n, r) => n + r[2], 0), info.count, 'the per-file counts add up');
  const [rx, ry, count] = info.roots[0];
  const path = info.path.replace('{x}', String(rx)).replace('{y}', String(ry));
  const data = JSON.parse(readFileSync(new URL(`../public/terrain/hengill/${path}`, import.meta.url), 'utf8')) as BuildingFile;
  const set = new BuildingSet(data, config.buildings.cell);
  assert.equal(set.count, count);
  assert.ok(set.count > 1000, `${set.count} buildings`);
  const mesh = buildingGeometry(set, Array.from({ length: set.count }, (_, i) => i), () => 100, () => 0, config.buildings.palette, 0, 0)!;
  for (let k = 0; k < mesh.count * 3; k++) assert.ok(Number.isFinite(mesh.positions[k]));
  console.log(`  ${set.count} buildings, ${mesh.count / 3} triangles, ${set.cells.size} cells`);
});

test('format 3: shop front on the first wall, tagged cladding and colour, skin per vertex', () => {
  const v3: BuildingFile = {
    version: 3,
    kinds: file.kinds,
    claddings: ['metal', 'plaster', 'concrete', 'wood', 'brick', 'glass'],
    buildings: [
      // flags: shop front on wall 0 (bit 0), cladding 4 = wood (bits 2–4); red walls; roof untagged.
      [0, 60, 15, 1 | (4 << 2), 0xff0000, -1, 1000, 1000, 1000, 1060, 1100, 1060, 1100, 1000],
      [3, 80, 0, 0, -1, -1, 2000, 2000, 2000, 2200, 2200, 2200, 2200, 2100, 2100, 2100, 2100, 2000],
    ],
  };
  const set = new BuildingSet(v3, 256);
  assert.equal(set.flags[0] & 3, 1);
  assert.equal(set.flags[0] >> 2, CLADDINGS.indexOf('wood') + 1);
  assert.equal(set.wallColour[0], 0xff0000);
  assert.equal(set.roofColour[0], -1);
  assert.ok(set.contains(105, 103, 0), 'coordinates start after the six header values');
  const mesh = buildingGeometry(set, [0, 1], () => 50, () => 0, config.buildings.palette, 0, 0)!;
  const f = mesh.facade, sk = mesh.skin, n = mesh.normals, c = mesh.colours, p = mesh.positions;
  assert.equal(sk.length, mesh.count * 2);
  const style = config.buildings.palette.windows.house;
  // Wall 0 (6 m, not the door wall) carries the shop flag; the 10 m door wall does not.
  assert.ok(Math.abs(f[3] - (style * 1000 + 4.5 + 250)) < 1e-4, `shop flag on the first wall (${f[3]})`);
  assert.ok(Math.abs(f[6 * 4 + 3] - (style * 1000 + 4.5 + 500)) < 1e-4, 'the door wall has no shop flag');
  // Tagged red, toned: 0.12 + 0.8 × channel.
  assert.ok(Math.abs(c[0] - 0.92) < 1e-6 && Math.abs(c[1] - 0.12) < 1e-6);
  const untagged = (config.buildings.palette.cladding.industrial).map((e) => e[0]);
  for (let v = 0; v < mesh.count; v++) {
    const wall = n[v * 3 + 1] === 0;
    const isHouse = p[v * 3] < 150;
    if (!wall) {
      assert.ok(sk[v * 2] >= ROOF_PITCHED, `roof vertex ${v} has a roof skin`);
      continue;
    }
    if (isHouse) assert.equal(sk[v * 2], CLADDINGS.indexOf('wood') + 1);
    else assert.ok(untagged.includes(sk[v * 2]), `untagged walls get their kind's cladding (${sk[v * 2]})`);
    // Height above the ground (50): the wall foot is 0.3 m under it.
    assert.ok(Math.abs(sk[v * 2 + 1] - (p[v * 3 + 1] - 50)) < 1e-4, `vertex ${v}: height above the ground`);
  }
});
