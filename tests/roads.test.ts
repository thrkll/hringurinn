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
import { BridgeIndex } from '../src/terrain/bridges.ts';
import { buildRoadMesh, dropInside, findJunctions, parseRoadFile, type RoadMeshArrays, type RoadMeshParams } from '../src/terrain/roads.ts';
import { RoadIndex } from '../src/terrain/furniture.ts';

const T = 16;
const A = 1;
const n = T + 1 + 2 * A;
const cell = 10;

function params(offsetX: number, offsetZ: number, over: Partial<RoadMeshParams> = {}): RoadMeshParams {
  return { tileCells: T, apron: A, cellSize: cell, offsetX, offsetZ, halfWidths: [4, 2], lifts: [0.1, 0.1], spacing: 3, drivenHalf: [3, 1.5], ...over };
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
  const decks = new BridgeIndex(file.bridges); // ribbons follow the deck there (tests/bridges.test.ts)
  const tc = manifest.tiling.tileCells;
  const nn = tc + 1 + 2 * manifest.tiling.apron;
  const e = manifest.encoding;
  let tiles = 0;
  let folded = 0;
  let triangles = 0;
  let checked = 0;
  let raised = 0;
  let maxRaise = 0;
  let maxRaise0 = 0;
  let centre = 0;
  let centreRaised = 0;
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
        drivenHalf: manifest.roads.classes.map((c) => c.width / 2),
      };
      const m = buildRoadMesh(file.roads, heights, p);
      if (!m) continue;
      tiles++;
      const ys = triangleNormalsY(m);
      folded += ys.filter((ny) => ny < 0).length;
      triangles += ys.length;
      if (level === 0) {
        for (let v = 1; v < m.positions.length / 3; v += 3) { // centre column
          if (Number.isFinite(decks.heightAt(m.positions[3 * v] + p.offsetX, m.positions[3 * v + 2] + p.offsetZ, 2))) continue;
          const want = sampleGrid(heights, tc, manifest.tiling.apron, m.positions[3 * v] / cs, m.positions[3 * v + 2] / cs) + 0.2;
          centre++;
          if (m.positions[3 * v + 1] - want > 0.05) centreRaised++;
          maxRaise0 = Math.max(maxRaise0, m.positions[3 * v + 1] - want);
        }
      }
      for (let v = 0; v < m.positions.length / 3; v += 7) {
        const px: number = m.positions[3 * v];
        const pz: number = m.positions[3 * v + 2];
        if (Number.isFinite(decks.heightAt(px + p.offsetX, pz + p.offsetZ, 2))) continue;
        const want: number = sampleGrid(heights, tc, manifest.tiling.apron, px / cs, pz / cs) + 0.2;
        const up: number = m.positions[3 * v + 1] - want;
        assert.ok(up > -1e-3, 'never below terrain + lift');
        checked++;
        if (up > 1e-3) raised++;
        maxRaise = Math.max(maxRaise, up);
      }
    }
  }
  assert.ok(tiles > 20, `ribbons on ${tiles} tiles`);
  // Ribbons rise above the terrain only where it creases between their vertices, a little, and
  // hardly ever under the wheels (the centre on the base level).
  assert.ok(raised < checked * 0.03, `${raised} of ${checked} vertices raised`);
  assert.ok(maxRaise <= 0.015 * manifest.grid.resolution * 4 + 1e-3, `raised up to ${maxRaise} m`);
  assert.ok(maxRaise0 <= 0.015 * manifest.grid.resolution + 1e-3 && centreRaised < centre * 1e-3, `centre: ${centreRaised} of ${centre} raised, up to ${maxRaise0} m`);
  // Only slivers on the inside of hairpins tighter than the half width may fold (culled).
  assert.ok(folded <= triangles * 1e-4, `${folded} of ${triangles} triangles folded`);
});

test('junctions: crossings on both sides, a T on its side, a split way runs straight on', () => {
  const file = parseRoadFile({
    names: [],
    roads: [
      road(1, 0, [[0, 50], [80, 50], [160, 50]]), // east
      road(2, 0, [[80, 0], [80, 80], [80, 160]]), // south, crossing road 1 at (80, 50)
      road(3, 1, [[40, 50.5], [40, 20], [40, 0]]), // ends on road 1 from the north: a T
      road(4, 0, [[0, 180], [30, 180], [60, 180]]), // one street split in two ways at (60, 180)
      road(5, 0, [[60, 180], [100, 180], [160, 180]]),
    ],
  });
  const [r1, r2, r3, r4, r5] = file.roads;
  findJunctions(file.roads, [3, 1.5]);
  const joins = (r: typeof r1) => {
    const out: [number, number, number][] = [];
    for (let k = 0; k < r.joins!.length; k += 4) out.push([Math.round(r.joins![k]), r.joins![k + 1], r.joins![k + 2]]);
    return out.sort((a, b) => a[0] - b[0]);
  };
  // Road 1: the T at 40 m from the north (left when heading east), the crossing at 80 m (both).
  assert.deepEqual(joins(r1), [[40, 1.5, -1], [80, 3, 0]]);
  assert.deepEqual(joins(r2), [[50, 3, 0]]);
  assert.deepEqual(joins(r3), [[0, 2.5, 0]], 'the joining road stops its sidewalks at the kerb');
  assert.equal(r3.through, 0);
  assert.deepEqual(joins(r4), []);
  assert.deepEqual(joins(r5), []);
  assert.equal(r4.through, 2, 'road 4 runs on at its end');
  assert.equal(r5.through, 1, 'road 5 runs on at its start');
  // Ribbon data: inside the crossing on road 1 every distance is negative; the T only on the left.
  const h = new Float32Array(n * n).fill(10);
  const m = buildRoadMesh([r1], h, params(0, 0, { tileCells: 16, cellSize: 10 }))!;
  let atCross = 0, atT = 0;
  for (let v = 0; v < m.join.length / 4; v++) {
    const s = m.road[v * 4 + 1];
    const [l, r, c] = [m.join[v * 4], m.join[v * 4 + 1], m.join[v * 4 + 2]];
    if (Math.abs(s - 80) < 1) { atCross++; assert.ok(l < 0 && r < 0 && c < 0, `crossing at s ${s}`); }
    if (Math.abs(s - 40) < 1) { atT++; assert.ok(l < 0 && r > 0 && c > 0, `T at s ${s}: ${l} ${r} ${c}`); }
    assert.ok(m.join[v * 4 + 3] >= 0 && m.join[v * 4 + 3] < 1);
  }
  assert.ok(atCross > 0 && atT > 0);
  // A joining road that is not drawn on this tile (half width 0) opens nothing.
  const hidden = buildRoadMesh([r1], h, params(0, 0, { tileCells: 16, cellSize: 10, halfWidths: [4, 0] }))!;
  for (let v = 0; v < hidden.join.length / 4; v++) {
    if (Math.abs(hidden.road[v * 4 + 1] - 40) < 1) assert.ok(hidden.join[v * 4] > 0, 'no opening for an undrawn class');
  }
  // The split way's markings do not fade where it runs on.
  const h2 = new Float32Array(25 * 25).fill(10);
  const m4 = buildRoadMesh([r4], h2, params(0, 0, { tileCells: 22, cellSize: 10 }))!;
  let maxEnd = 0;
  for (let v = 0; v < m4.road.length / 4; v++) if (m4.road[v * 4 + 1] > 55) maxEnd = Math.max(maxEnd, m4.road[v * 4 + 2]);
  assert.ok(maxEnd > 50, 'no line end at the split');
});

test('copies: a road lying on another along all its length is dropped; stubs inside a carriageway too', () => {
  const file = parseRoadFile({
    names: [],
    roads: [
      road(1, 0, [[0, 50], [200, 50]]),
      road(2, 0, [[0, 50.2], [120, 50.1]]), // a shorter copy of road 1 (the register's nested sections)
      road(3, 0, [[0, 80], [200, 80]]), // two copies of equal length: the lower id stays
      road(4, 0, [[0, 80], [200, 80]]),
      road(5, 1, [[50, 49], [60, 52]]), // a minor stub on road 1's carriageway
      road(6, 1, [[100, 50], [100, 120]]), // a minor road joining road 1: stays
      road(7, 0, [[0, 52], [100, 70]]), // leaves road 1: not a copy
    ],
  });
  assert.deepEqual(file.roads.map((r) => r.id), [1, 3, 5, 6, 7]);
  dropInside(file, [3, 1.5]);
  assert.deepEqual(file.roads.map((r) => r.id), [1, 3, 6, 7]);
});

test('merges: a ramp drawn to a divided road centreline is cut back to its carriageway; a crossing road is not', () => {
  const file = parseRoadFile({
    names: [],
    roads: [
      road(1, 0, [[0, 50], [400, 50]]), // divided road, driven half 8
      road(2, 1, [[100, 80], [200, 58], [260, 50]]), // ramp ending on the centreline at a shallow angle
      road(3, 1, [[300, 120], [300, 50]]), // side road meeting it square: keeps its line
    ],
  });
  dropInside(file, [8, 2.5]);
  const ramp = file.roads.find((r) => r.id === 2)!, side = file.roads.find((r) => r.id === 3)!;
  const end = ramp.xs.length - 1;
  assert.ok(Math.abs(ramp.zs[end] - 50 - 7) < 1, `ramp ends ${ramp.zs[end] - 50} m from the centreline`);
  assert.ok(ramp.xs[0] === 100 && Math.abs(ramp.cum[end] - ramp.length) < 1e-9);
  assert.equal(side.zs[side.zs.length - 1], 50);
});

test('overlap mask: where a road runs on another carriageway its edge opens and its centre stops', () => {
  // A ramp merging into a main road at a shallow angle, then running beside it.
  const file = parseRoadFile({
    names: [],
    roads: [
      road(1, 0, [[0, 50], [160, 50]]),
      road(2, 1, [[0, 60], [60, 52], [160, 52]]), // its centre 2 m from road 1's: on it
    ],
  });
  findJunctions(file.roads, [3, 1.5]);
  const index = new RoadIndex(file.roads, [3, 1.5]);
  const p = params(0, 0);
  const overlap = (x: number, z: number, r: (typeof file.roads)[0], centre: boolean) => index.clearOf(x, z, r, p.halfWidths, centre ? r.cls : Infinity, centre);
  const h = new Float32Array(n * n).fill(10);
  const ramp = buildRoadMesh([file.roads[1]], h, p, overlap)!;
  let merged = 0, apart = 0;
  for (let v = 0; v < ramp.join.length / 4; v++) {
    const s = ramp.road[v * 4 + 1];
    const [l, r, c] = [ramp.join[v * 4], ramp.join[v * 4 + 1], ramp.join[v * 4 + 2]];
    if (s > 100 && s < 150) {
      merged++;
      // Its left edge (north, z 50.5) and its centre (z 52) lie on road 1; its right edge (south,
      // z 53.5) is beyond road 1's driven edge (z 53).
      assert.ok(l < 0 && c < 0, `merged at s ${s}: ${l} ${r} ${c}`);
      assert.ok(r > 0, `outer edge at s ${s} stays: ${r}`);
    }
    if (s < 5) {
      apart++;
      assert.ok(l > 0 && r > 0 && c > 0, `apart at s ${s}: ${l} ${r} ${c}`);
    }
  }
  assert.ok(merged > 0 && apart > 0);
  // The main road keeps its centre markings (the ramp is more minor) but opens its edge.
  const main = buildRoadMesh([file.roads[0]], h, p, overlap)!;
  for (let v = 0; v < main.join.length / 4; v++) {
    const s = main.road[v * 4 + 1];
    if (s > 100 && s < 150) assert.ok(main.join[v * 4 + 2] > 0 && main.join[v * 4 + 1] < 0, `main at s ${s}`);
  }
});

test('taper: a carriageway running on into a narrower one of the same road narrows to it; others do not', () => {
  const named = (id: number, cls: number, name: number, pts: [number, number][]) => ({ ...road(id, cls, pts), n: name });
  const file = parseRoadFile({
    names: ['Vegur'],
    roads: [
      named(1, 0, 0, [[0, 80], [50, 80], [100, 80]]), // two lanes (driven half 3) ...
      named(2, 1, 0, [[100, 80], [130, 80], [160, 80]]), // ... running on as one (1.5)
      named(3, 0, -1, [[0, 20], [50, 20], [100, 20]]), // unnamed: no taper into road 4
      named(4, 1, -1, [[100, 20], [130, 20], [160, 20]]),
    ],
  });
  const [r1, r2, r3] = file.roads;
  findJunctions(file.roads, [3, 1.5]);
  assert.deepEqual(r1.onward, [0, 1.5]);
  assert.deepEqual(r2.onward, [3, 0], 'a wider road running on (no taper: taperAt only narrows)');
  assert.deepEqual(r3.onward, [0, 0]);
  const h = new Float32Array(n * n).fill(10);
  const halfAt = (m: RoadMeshArrays, s: number) => {
    let w = 0;
    for (let v = 0; v < m.road.length / 4; v++) if (Math.abs(m.road[v * 4 + 1] - s) < 0.5) w = Math.max(w, Math.abs(m.road[v * 4]));
    return w;
  };
  const m = buildRoadMesh([r1], h, params(0, 0, { taper: 40 }))!;
  assert.ok(Math.abs(halfAt(m, 50) - 4) < 1e-6, 'full width before the taper');
  assert.ok(Math.abs(halfAt(m, 100) - 2.5) < 1e-6, `narrowed by 1.5 m at the joint: ${halfAt(m, 100)}`);
  const mid = halfAt(m, 80) || halfAt(m, 81) || halfAt(m, 79) || halfAt(m, 82);
  assert.ok(mid < 4 && mid > 2.5, `tapering: ${mid}`);
  // The shader gets the narrowing in the class attribute's fraction (metres / 10).
  let frac = 0;
  for (let v = 0; v < m.road.length / 4; v++) if (Math.abs(m.road[v * 4 + 1] - 100) < 0.5) frac = Math.max(frac, m.road[v * 4 + 3]);
  assert.ok(Math.abs(frac - 0.15) < 1e-6, `class attribute ${frac}`);
  assert.ok(Math.abs(halfAt(buildRoadMesh([r3], h, params(0, 0, { taper: 40 }))!, 100) - 4) < 1e-6, 'no taper into another road');
});
