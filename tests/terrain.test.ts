/**
 * Run with: npm test  (Node's built-in test runner; TypeScript types are stripped by Node).
 * Uses the generated Hengill tiles in public/terrain/hengill.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import RAPIER from '@dimforge/rapier3d-compat';
import proj4 from 'proj4';
import { buildTileIndices, buildTileMesh, buildWaterMesh, decodeTile, sampleGrid, toRapierHeights, type ColourParams, type DecodedTile } from '../src/terrain/heightGrid.ts';
import type { TerrainManifest } from '../src/terrain/manifest.ts';

const dir = new URL('../public/terrain/hengill/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as TerrainManifest;
const { tileCells: T, apron: A } = manifest.tiling;
const n = T + 1 + 2 * A;

function readTile(level: number, x: number, y: number): DecodedTile {
  const buf = gunzipSync(readFileSync(new URL(`${level}/${x}_${y}.bin`, dir)));
  const e = manifest.encoding;
  return decodeTile(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), n, {
    scale: e.scale,
    offset: e.offset,
    noData: e.noData,
    fallback: manifest.fallbackElevation,
  });
}

const loadTile = (level: number, x: number, y: number): Float32Array => readTile(level, x, y).heights;

/** No underwater tint or wet shore. */
const DRY: ColourParams['underwater'] = { shallow: [1, 1, 1], deep: [0, 0, 0], absorb: 0, wetBand: 1, wet: 0 };

test('sampleGrid matches Rapier heightfield raycasts on a real tile', async () => {
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const cell = manifest.grid.resolution;
  const size = T * cell;
  const h = loadTile(0, 7, 6);
  world.createCollider(
    RAPIER.ColliderDesc.heightfield(T, T, toRapierHeights(h, T, A), { x: size, y: 1, z: size }).setTranslation(size / 2, 0, size / 2),
  );
  world.step();
  let maxErr = 0;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let k = 0; k < 2000; k++) {
    const x = rnd() * size;
    const z = rnd() * size;
    const hit = world.castRay(new RAPIER.Ray({ x, y: 5000, z }, { x: 0, y: -1, z: 0 }), 10000, true);
    if (!hit) throw new Error(`ray missed at ${x},${z}`);
    const physics = 5000 - hit.timeOfImpact;
    const sampled = sampleGrid(h, T, A, x / cell, z / cell);
    maxErr = Math.max(maxErr, Math.abs(physics - sampled));
  }
  assert.ok(maxErr < 0.01, `max difference ${maxErr} m`);
});

test('mesh vertices equal the grid samples and normals point up', () => {
  const h = loadTile(2, 1, 1);
  const cell = manifest.grid.resolution * 4;
  const mesh = buildTileMesh(h, null, {
    tileCells: T,
    apron: A,
    cellSize: cell,
    skirtDepth: 10,
    originX: 0,
    originY: 0,
    colours: { lowland: [0, 0, 0], upland: [0, 0, 0], highland: [0, 0, 0], rock: [0, 0, 0], shore: [0, 0, 0], snow: [1, 1, 1], uplandStart: 1, highlandStart: 2, snowStart: 3, curvatureShading: 0, variation: 0, seaLevel: 0, palette: [], defaultDetail: [0, 0, 0, 0], rockDetail: [0, 0, 0, 0], underwater: DRY },
  });
  for (const [i, j] of [[0, 0], [T, 0], [5, 77], [T, T]]) {
    const o = (j * (T + 1) + i) * 3;
    assert.equal(mesh.positions[o], i * cell);
    assert.equal(mesh.positions[o + 2], j * cell);
    assert.ok(Math.abs(mesh.positions[o + 1] - sampleGrid(h, T, A, i, j)) < 1e-4);
    assert.ok(mesh.normals[o + 1] > 0);
  }
  const idx = buildTileIndices(T);
  const vertexCount = mesh.positions.length / 3;
  assert.ok(Math.max(...idx) < vertexCount);
  // Every surface triangle faces upwards (counter-clockwise seen from +y).
  for (let t = 0; t < 6 * T * T; t += 3) {
    const [a, b, c] = [idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3];
    const ux = mesh.positions[b] - mesh.positions[a], uz = mesh.positions[b + 2] - mesh.positions[a + 2];
    const vx = mesh.positions[c] - mesh.positions[a], vz = mesh.positions[c + 2] - mesh.positions[a + 2];
    assert.ok(uz * vx - ux * vz > 0, 'triangle faces down');
  }
});

test('neighbouring tiles share edge heights at every level', () => {
  for (let level = 0; level < manifest.tiling.levels - 1; level++) {
    const a = loadTile(level, 0, 0);
    const b = loadTile(level, 1, 0);
    for (let j = 0; j <= T; j++) assert.equal(sampleGrid(a, T, A, T, j), sampleGrid(b, T, A, 0, j));
  }
});

test('tiles carry a land-cover layer that matches across tile edges', () => {
  const names = manifest.landcover!.materials;
  assert.equal(names[0], 'none');
  for (let level = 0; level < manifest.tiling.levels - 1; level++) {
    const a = readTile(level, 0, 0).materials!;
    const b = readTile(level, 1, 0).materials!;
    assert.equal(a.length, n * n);
    for (let j = 0; j < n; j++) assert.equal(a[j * n + A + T], b[j * n + A]);
    assert.ok(Math.max(...a) < names.length);
  }
  // Hengill is mostly moss-covered lava.
  const counts = new Map<number, number>();
  for (const m of readTile(manifest.tiling.levels - 1, 0, 0).materials!) counts.set(m, (counts.get(m) ?? 0) + 1);
  const top = [...counts.entries()].sort((p, q) => q[1] - p[1])[0][0];
  assert.equal(names[top], 'moss');
});

test('material palette colours the mesh and blends at boundaries', () => {
  const h = new Float32Array(n * n).fill(100);
  const mats = new Uint8Array(n * n).fill(1);
  for (let j = 0; j < n; j++) for (let i = A + 64; i < n; i++) mats[j * n + i] = 2;
  // none, red (detail channel 0), blue (detail channel 3)
  const palette = [-1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1];
  const z = [0, 0, 0];
  const mesh = buildTileMesh(h, mats, {
    tileCells: T, apron: A, cellSize: 10, skirtDepth: 10, originX: 0, originY: 0,
    colours: { lowland: z, upland: z, highland: z, rock: z, shore: z, snow: z, uplandStart: 1e4, highlandStart: 1e4, snowStart: 1e4, curvatureShading: 0, variation: 0, seaLevel: -100, palette, defaultDetail: [0, 0, 0, 0], rockDetail: [0, 0, 0, 0], underwater: DRY },
  });
  const colour = (i: number) => [...mesh.colours.subarray((10 * (T + 1) + i) * 3, (10 * (T + 1) + i) * 3 + 3)];
  assert.deepEqual(colour(10), [65535, 0, 0]);
  assert.deepEqual(colour(100), [0, 0, 65535]);
  // Vertices either side of the boundary blend ¼ / ¾ of the two colours (in sRGB, then linearised).
  const lin = (c: number) => Math.round(Math.pow((c + 0.055) / 1.055, 2.4) * 65535);
  assert.deepEqual(colour(63), [lin(0.75), 0, lin(0.25)]);
  assert.deepEqual(colour(64), [lin(0.25), 0, lin(0.75)]);
  // Detail weights blend the same way.
  const detail = (i: number) => [...mesh.detail.subarray((10 * (T + 1) + i) * 4, (10 * (T + 1) + i) * 4 + 4)];
  assert.deepEqual(detail(10), [255, 0, 0, 0]);
  assert.deepEqual(detail(64), [64, 0, 0, 191]);
});

test('projected spawn point converts to the configured longitude/latitude', () => {
  const [lon, lat] = proj4(manifest.crs.proj4, 'EPSG:4326', [manifest.spawn.x, manifest.spawn.y]);
  const region = JSON.parse(readFileSync(new URL('../pipeline/regions/hengill.json', import.meta.url), 'utf8')) as { spawn_lonlat: [number, number] };
  const [lon0, lat0] = region.spawn_lonlat;
  assert.ok(Math.abs(lon - lon0) < 1e-5 && Math.abs(lat - lat0) < 1e-5, `${lon}, ${lat} vs ${lon0}, ${lat0}`);
});

test('tiles carry a water layer: surfaces over carved beds, matching across tile edges', () => {
  assert.ok(manifest.tiling.layers.includes('water'), 'the Hengill build has a water layer');
  const names = manifest.landcover!.materials;
  const WATER = names.indexOf('water');
  let lake = 0;
  let carved = 0;
  for (const [x, y] of [[12, 0], [13, 0], [14, 0], [12, 1], [13, 1], [14, 1]]) {
    const t = readTile(0, x, y);
    assert.ok(t.water && t.water.length === n * n);
    for (let k = 0; k < n * n; k++) {
      if (t.materials![k] !== WATER) continue;
      lake++;
      if (t.water[k] - t.heights[k] >= 0.25) carved++;
    }
  }
  assert.ok(lake > 1000, `${lake} lake samples (Þingvallavatn's south shore)`);
  assert.ok(carved > 0.95 * lake, `${carved} of ${lake} lake samples lie at least 0.25 m under the surface`);
  for (let level = 0; level < manifest.tiling.levels - 1; level++) {
    const a = readTile(level, 0, 0).water!;
    const b = readTile(level, 1, 0).water!;
    for (let j = 0; j < n; j++) assert.ok(Object.is(a[j * n + A + T], b[j * n + A]), 'shared edge sample');
  }
});

test('buildWaterMesh draws the cells with water above the ground, with depth and downhill flow', () => {
  // A 10 × 10-cell pond at 50 m over a 48 m bed in the north-west, and a river sloping 1:100
  // eastwards along rows 60–62; elsewhere no water.
  const h = new Float32Array(n * n).fill(60);
  const w = new Float32Array(n * n).fill(NaN);
  const at = (i: number, j: number) => (j + A) * n + (i + A);
  for (let j = 0; j <= 10; j++) for (let i = 0; i <= 10; i++) [h[at(i, j)], w[at(i, j)]] = [48, 50];
  for (let j = 60; j <= 62; j++) for (let i = -A; i <= T + A; i++) [h[at(i, j)], w[at(i, j)]] = [20 - i * 0.1 - 1, 20 - i * 0.1];
  const mesh = buildWaterMesh(h, w, { tileCells: T, apron: A, cellSize: 10, speedPerSlope: 100, maxSpeed: 2, steepSpeed: 0, mistSteep: 0.35, mistParticles: 3 })!;
  assert.equal(mesh.indices.length / 6, 10 * 10 + 2 * T, 'pond and river cells');
  const v = mesh.positions.length / 3;
  for (let q = 0; q < v; q++) {
    const [x, y, z] = [mesh.positions[q * 3], mesh.positions[q * 3 + 1], mesh.positions[q * 3 + 2]];
    const [depth, fx, fz, steep] = mesh.flow.subarray(q * 4, q * 4 + 4);
    if (z <= 100) {
      assert.equal(y, 50);
      assert.equal(depth, 2);
      assert.deepEqual([fx, fz, steep], [0, 0, 0], 'a pond is still and flat');
    } else {
      assert.ok(Math.abs(depth - 1) < 1e-4);
      assert.ok(Math.abs(fx - 1) < 1e-3 && Math.abs(fz) < 1e-6, `the river flows east at 1 m/s: ${fx}, ${fz} at ${x}`);
      assert.ok(Math.abs(steep - 0.01) < 1e-4, 'a gentle river is 1 % steep');
    }
  }
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [mesh.indices[t] * 3, mesh.indices[t + 1] * 3, mesh.indices[t + 2] * 3];
    const ux = mesh.positions[b] - mesh.positions[a], uz = mesh.positions[b + 2] - mesh.positions[a + 2];
    const vx = mesh.positions[c] - mesh.positions[a], vz = mesh.positions[c + 2] - mesh.positions[a + 2];
    assert.ok(uz * vx - ux * vz > 0, 'water faces up');
  }
  assert.equal(mesh.mist, null, 'no falls, no mist');
  assert.equal(buildWaterMesh(h.fill(80), w, { tileCells: T, apron: A, cellSize: 10, speedPerSlope: 100, maxSpeed: 2, steepSpeed: 0, mistSteep: 0.35, mistParticles: 3 }), null, 'all under the banks');
});

test('buildWaterMesh marks a fall as steep, speeds it up and puts mist over it', () => {
  // A river flowing south down rows, dropping 12 m between rows 40 and 41.
  const h = new Float32Array(n * n).fill(200);
  const w = new Float32Array(n * n).fill(NaN);
  const at = (i: number, j: number) => (j + A) * n + (i + A);
  for (let j = -A; j <= T + A; j++) for (let i = 20; i <= 23; i++) {
    const s = 100 - (j > 40 ? 12 : 0) - j * 0.02;
    [h[at(i, j)], w[at(i, j)]] = [s - 1, s];
  }
  const mesh = buildWaterMesh(h, w, { tileCells: T, apron: A, cellSize: 10, speedPerSlope: 500, maxSpeed: 2.5, steepSpeed: 9, mistSteep: 0.35, mistParticles: 3 })!;
  const v = mesh.positions.length / 3;
  let top = -1, calm = -1;
  for (let q = 0; q < v; q++) {
    if (mesh.positions[q * 3] !== 210) continue;
    const z = mesh.positions[q * 3 + 2];
    if (z === 400) top = q;
    if (z === 100) calm = q;
  }
  assert.ok(Math.abs(mesh.flow[top * 4 + 3] - 1.202) < 1e-3, `the fall's lip drops 12 m in 10 m: ${mesh.flow[top * 4 + 3]}`);
  assert.ok(mesh.flow[calm * 4 + 3] < 0.01, 'upstream the river is calm');
  assert.ok(mesh.flow[top * 4 + 2] > 5, `the fall runs fast: ${mesh.flow[top * 4 + 2]} m/s south`);
  assert.ok(mesh.flow[calm * 4 + 2] <= 2.5 + 9 * 0.002 + 1e-6, 'the river at its usual pace');
  assert.ok(mesh.mist && mesh.mist.length > 0 && mesh.mist.length % 5 === 0, 'mist over the fall');
  for (let k = 0; k < mesh.mist!.length; k += 5) {
    const mz: number = mesh.mist![k + 2];
    assert.ok(mz === 400 || mz === 410, `mist rises from the lip and the foot only: ${mz}`);
    assert.ok(mesh.mist![k + 3] >= 0 && mesh.mist![k + 3] < 1 && mesh.mist![k + 4] > 0 && mesh.mist![k + 4] <= 1);
  }
});

test('ground under water is tinted by depth and wet just above it', () => {
  const h = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h[j * n + i] = 10 - 0.1 * (i - A); // 10 m falling 0.1 m per cell eastwards
  const w = new Float32Array(n * n).fill(8);
  const grey = [0.5, 0.5, 0.5];
  const mesh = buildTileMesh(h, null, {
    tileCells: T, apron: A, cellSize: 10, skirtDepth: 10, originX: 0, originY: 0,
    colours: { lowland: grey, upland: grey, highland: grey, rock: grey, shore: grey, snow: grey, uplandStart: 1e4, highlandStart: 1e4, snowStart: 1e4, curvatureShading: 0, variation: 0, seaLevel: -100, palette: [], defaultDetail: [0, 0, 0, 0], rockDetail: [0, 0, 0, 0], underwater: { shallow: [1, 1, 1], deep: [0, 0, 1], absorb: 0.5, wetBand: 0.5, wet: 0.2 } },
  }, w);
  const colour = (i: number) => [...mesh.colours.subarray(i * 3, i * 3 + 3)];
  const dry = colour(0), wet = colour(18), shallow = colour(25), deep = colour(120);
  assert.ok(wet[0] < dry[0] && wet[2] === wet[0], 'wet ground is darker, not bluer');
  assert.ok(shallow[2] > shallow[0] && shallow[0] < dry[0], 'shallow water tints towards the deep colour');
  assert.ok(deep[0] < 300 && deep[2] > 60000, `deep water is the deep colour: ${deep}`);
});
