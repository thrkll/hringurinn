/**
 * Road ribbons (src/terrain/roads.ts). Run with: npm test.
 * Uses synthetic tiles and the generated Hengill data in public/terrain/hengill.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { decodeTile, sampleGrid } from '../src/terrain/heightGrid.ts';
import type { RootManifest, TerrainManifest } from '../src/terrain/manifest.ts';
import { buildRoadMesh, parseRoadFile, type RoadMeshArrays, type RoadMeshParams } from '../src/terrain/roads.ts';

const T = 16;
const A = 1;
const n = T + 1 + 2 * A;
const cell = 10;

function params(offsetX: number, offsetZ: number, over: Partial<RoadMeshParams> = {}): RoadMeshParams {
  return { tileCells: T, apron: A, cellSize: cell, offsetX, offsetZ, halfWidths: [4, 2], lifts: [0.1, 0.1], spacing: 3, ...over };
}

/** A road from raw points in metres (encoded like the pipeline: delta-coded decimetres). */
function road(id: number, cls: number, pts: [number, number][]) {
  const p: number[] = [];
  let px = 0;
  let pz = 0;
  for (const [x, z] of pts) {
    const qx = Math.round(x * 10);
    const qz = Math.round(z * 10);
    p.push(qx - px, qz - pz);
    px = qx;
    pz = qz;
  }
  return { id, c: cls, n: -1, p };
}

function triangleNormalsY(m: RoadMeshArrays): number[] {
  const out: number[] = [];
  const P = m.positions;
  for (let t = 0; t < m.indices.length; t += 3) {
    const [a, b, c] = [m.indices[t] * 3, m.indices[t + 1] * 3, m.indices[t + 2] * 3];
    const ux = P[b] - P[a], uz = P[b + 2] - P[a + 2]; // prettier-ignore
    const vx = P[c] - P[a], vz = P[c + 2] - P[a + 2]; // prettier-ignore
    out.push(uz * vx - ux * vz); // y of (b−a)×(c−a)
  }
  return out;
}

test('parseRoadFile decodes delta-coded decimetres and arc lengths', () => {
  const f = parseRoadFile({ names: ['Testvegur'], roads: [{ ...road(7, 1, [[10, 20], [13, 24], [16, 28]]), n: 0 }] });
  const r = f.roads[0];
  assert.deepEqual([...r.xs], [10, 13, 16]);
  assert.deepEqual([...r.zs], [20, 24, 28]);
  assert.equal(r.length, 10);
  assert.deepEqual([r.minX, r.maxX, r.minZ, r.maxZ], [10, 16, 20, 28]);
  assert.equal(f.names[r.name], 'Testvegur');
});

test('rounded bends preserve endpoints, width and marking phase across a tile boundary', () => {
  // The tangent arc starts exactly on the seam at x=160.
  const source = road(1, 0, [[125, 60], [195, 60], [195, 60], [275, 80]]);
  const [r] = parseRoadFile({ names: [], roads: [source] }).roads;
  assert.deepEqual([r.xs[0], r.zs[0], r.xs.at(-1), r.zs.at(-1)], [125, 60, 275, 80]);
  assert.ok(r.xs.length > 4);
  assert.ok(r.length < 70 + Math.hypot(80, 20));
  let heading = 0;
  for (let i = 1; i < r.xs.length; i++) {
    const next = Math.atan2(r.zs[i] - r.zs[i - 1], r.xs[i] - r.xs[i - 1]);
    assert.ok(Math.abs(next - heading) < 0.11);
    assert.ok(r.cum[i] > r.cum[i - 1]);
    heading = next;
  }
  const h = new Float32Array(n * n);
  const left = buildRoadMesh([r], h, params(0, 0))!;
  const right = buildRoadMesh([r], h, params(160, 0, { spacing: 14 }))!;
  assert.deepEqual(left.road.slice(-12), right.road.slice(0, 12));
  for (let i = 0; i < 9; i++) {
    const offset = i % 3 === 0 ? 160 : 0;
    assert.ok(Math.abs(left.positions.at(i - 9)! - offset - right.positions[i]) < 1e-4);
  }
  for (const mesh of [left, right]) {
    assert.ok(triangleNormalsY(mesh).every(y => y > 0));
    const p = mesh.positions;
    for (let i = 0; i < p.length; i += 9) {
      assert.ok(Math.abs(Math.hypot(p[i] - p[i + 6], p[i + 2] - p[i + 8]) - 8) < 0.02);
    }
  }
});

test('ribbons are clipped to the tile, face up, lie on the surface and continue across tiles', () => {
  const size = T * cell;
  // Sloping surface: h = 100 + 0.1·x_global + 0.05·z_global.
  const tile = (ox: number, oz: number) => {
    const h = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h[j * n + i] = 100 + 0.1 * (ox + (i - A) * cell) + 0.05 * (oz + (j - A) * cell);
    return h;
  };
  const roads = parseRoadFile({ names: [], roads: [road(1, 0, [[-50, 75], [2 * size + 50, 75]])] }).roads;
  const meshes = [0, size].map((ox) => buildRoadMesh(roads, tile(ox, 0), params(ox, 0))!);
  for (const [k, m] of meshes.entries()) {
    assert.ok(m, 'tile has a ribbon');
    assert.ok(triangleNormalsY(m).every((y) => y > 0), 'all triangles face up');
    const count = m.positions.length / 3;
    for (let v = 0; v < count; v++) {
      const x = m.positions[3 * v];
      const z = m.positions[3 * v + 2];
      const across = m.road[4 * v];
      const along = m.road[4 * v + 1];
      if (across === 0) {
        assert.ok(x >= -1e-6 && x <= size + 1e-6, 'centreline clipped to the tile');
        assert.ok(Math.abs(along - (x + k * size + 50)) < 1e-3, 'along = distance from the line start');
      }
      assert.ok([-4, 0, 4].includes(across));
      assert.ok(Math.abs(z - (75 - across)) < 1e-4, 'left of travel (east) is north (−z)');
      const expected = 100 + 0.1 * (x + k * size) + 0.05 * z + 0.1;
      assert.ok(Math.abs(m.positions[3 * v + 1] - expected) < 1e-3, 'height = surface + lift');
      assert.ok(m.normals[3 * v + 1] > 0.99, 'terrain normal');
    }
  }
  // The second tile starts where the first ends.
  const lastAlong = Math.max(...meshes[0].road.filter((_, i) => i % 4 === 1));
  const firstAlong = Math.min(...meshes[1].road.filter((_, i) => i % 4 === 1));
  assert.ok(Math.abs(lastAlong - firstAlong) < 1e-3);
  assert.ok(Math.abs(lastAlong - (size + 50)) < 1e-3);
});

test('minor classes are drawn first; roads outside the tile give no mesh', () => {
  const h = new Float32Array(n * n);
  const roads = parseRoadFile({
    names: [],
    roads: [road(1, 0, [[0, 40], [160, 40]]), road(2, 1, [[80, 0], [80, 160]]), road(3, 0, [[500, 500], [600, 500]])],
  }).roads;
  const m = buildRoadMesh(roads, h, params(0, 0))!;
  assert.equal(m.road[3], 1, 'class 1 (minor) first');
  assert.equal(m.road[m.road.length - 1], 0, 'class 0 (major) last');
  assert.equal(buildRoadMesh(roads.slice(2), h, params(0, 0)), null);
  // A line that leaves and re-enters the tile gives two runs (no ribbon across the gap).
  const loop = parseRoadFile({ names: [], roads: [road(4, 0, [[20, 20], [20, 200], [140, 200], [140, 20]])] }).roads;
  const ml = buildRoadMesh(loop, h, params(0, 0))!;
  for (let v = 0; v < ml.positions.length / 3; v++) assert.ok(ml.positions[3 * v + 2] <= T * cell + 1e-6 || ml.road[4 * v] !== 0);
});

test('Hengill road ribbons follow the drawn surface of each tile', () => {
  const dir = new URL('../public/terrain/hengill/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as TerrainManifest;
  assert.ok(manifest.roads, 'manifest has roads');
  const file = parseRoadFile(JSON.parse(gunzipSync(readFileSync(new URL('roads/0_0.bin', dir))).toString()));
  assert.ok(file.roads.length > 20);
  assert.ok(file.names.includes('Hringvegur'));
  const tc = manifest.tiling.tileCells;
  const nn = tc + 1 + 2 * manifest.tiling.apron;
  const e = manifest.encoding;
  let tiles = 0;
  let folded = 0;
  let triangles = 0;
  for (const level of [0, 2]) {
    const cs = manifest.grid.resolution * 2 ** level;
    const root = JSON.parse(readFileSync(new URL('roots/0_0.json', dir), 'utf8')) as RootManifest;
    for (const [x, y] of root.tiles[String(level)]) {
      const buf = gunzipSync(readFileSync(new URL(`${level}/${x}_${y}.bin`, dir)));
      const { heights } = decodeTile(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), nn, {
        scale: e.scale,
        offset: e.offset,
        noData: e.noData,
        fallback: manifest.fallbackElevation,
      });
      const p: RoadMeshParams = {
        tileCells: tc,
        apron: manifest.tiling.apron,
        cellSize: cs,
        offsetX: x * tc * cs,
        offsetZ: y * tc * cs,
        halfWidths: manifest.roads.classes.map((c) => c.width / 2 + 0.5),
        lifts: manifest.roads.classes.map(() => 0.2),
        spacing: Math.max(2, cs * 0.35),
      };
      const m = buildRoadMesh(file.roads, heights, p);
      if (!m) continue;
      tiles++;
      const ys = triangleNormalsY(m);
      folded += ys.filter((ny) => ny < 0).length;
      triangles += ys.length;
      for (let v = 0; v < m.positions.length / 3; v += 7) {
        const px: number = m.positions[3 * v];
        const pz: number = m.positions[3 * v + 2];
        const want: number = sampleGrid(heights, tc, manifest.tiling.apron, px / cs, pz / cs) + 0.2;
        assert.ok(Math.abs(m.positions[3 * v + 1] - want) < 1e-3);
      }
    }
  }
  assert.ok(tiles > 20, `ribbons on ${tiles} tiles`);
  // Only slivers on the inside of hairpins tighter than the half width may fold (culled).
  assert.ok(folded <= triangles * 1e-4, `${folded} of ${triangles} triangles folded`);
});
