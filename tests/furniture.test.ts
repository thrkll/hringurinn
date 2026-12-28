/**
 * Road furniture (src/terrain/furniture.ts): edge posts and guard rails. Run with: npm test.
 * Uses synthetic tiles and the generated Hengill data in public/terrain/hengill.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BridgeIndex } from '../src/terrain/bridges.ts';
import { decodeTile, sampleGrid } from '../src/terrain/heightGrid.ts';
import type { RootManifest, TerrainManifest } from '../src/terrain/manifest.ts';
import { findJunctions, parseRoadFile, type RoadLine } from '../src/terrain/roads.ts';
import { buildFurniture, parseRailFile, placeRails, RoadIndex, type FurnitureArrays, type FurnitureParams, type RailLine } from '../src/terrain/furniture.ts';

const T = 16;
const A = 1;
const n = T + 1 + 2 * A;
const cell = 10;
const SIZE = T * cell;
const DRIVEN = [3, 1.5];
const KINDS = ['beam', 'wire', 'pipe', 'concrete'];
const GRAY = [0.5, 0.5, 0.5];

function params(offsetX = 0, offsetZ = 0, over: Partial<FurnitureParams> = {}): FurnitureParams {
  return {
    tileCells: T,
    apron: A,
    cellSize: cell,
    offsetX,
    offsetZ,
    drivenHalf: DRIVEN,
    postOffsets: [5, 0],
    postRightOnly: [0, 0],
    postSpacing: 50,
    postSize: [1, 0.12, 0.05, 0.25],
    postGap: 8,
    postSkip: [1],
    townMaterials: [2],
    townDistance: 30,
    railStep: 2,
    colours: { post: GRAY, band: GRAY, reflector: GRAY, steel: GRAY, cable: GRAY, concrete: GRAY, railPost: GRAY },
    ...over,
  };
}

/** Roads from raw points in metres (encoded like the pipeline: delta-coded decimetres). */
function roads(lines: [number, [number, number][]][]): RoadLine[] {
  const raw = lines.map(([c, pts], id) => {
    const p: number[] = [];
    let px = 0;
    let pz = 0;
    for (const [x, z] of pts) {
      p.push(Math.round(x * 10) - px, Math.round(z * 10) - pz);
      px = Math.round(x * 10);
      pz = Math.round(z * 10);
    }
    return { id, c, n: -1, p };
  });
  const f = parseRoadFile({ names: [], roads: raw });
  findJunctions(f.roads, DRIVEN);
  return f.roads;
}

/** A rail from points in metres (the file stores absolute decimetres). */
function rail(id: number, kind: string, median: boolean, pts: [number, number][]): RailLine {
  return parseRailFile({ kinds: KINDS, rails: [[id, KINDS.indexOf(kind), median ? 1 : 0, ...pts.flatMap(([x, z]) => [x * 10, z * 10])]] }).rails[0];
}

const flat = (y = 20) => new Float32Array(n * n).fill(y);
const slope = () => {
  const h = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h[j * n + i] = 50 + (i - A) * cell * 0.1 + (j - A) * cell * 0.05;
  return h;
};

/** Posts in the mesh: the centres of their reflector pairs (8 corner-coded vertices a post). */
function posts(m: FurnitureArrays | null): [number, number][] {
  if (!m) return [];
  const out: [number, number][] = [];
  for (let v = 0; v < m.glow.length; v++) {
    if (!m.glow[v]) continue;
    let x = 0;
    let z = 0;
    for (let k = 0; k < 8; k++) {
      assert.ok(m.glow[v + k] >= 1 && m.glow[v + k] <= 4);
      x += m.positions[3 * (v + k)] / 8;
      z += m.positions[3 * (v + k) + 2] / 8;
    }
    out.push([Math.round(x * 10) / 10, Math.round(z * 10) / 10]);
    v += 7;
  }
  // Reflector vertices come in whole posts.
  assert.equal(m.glow.filter((g) => g > 0).length, out.length * 8);
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** Every triangle faces its vertices' normal; every vertex stands near the ground. */
function checkMesh(m: FurnitureArrays, h: Float32Array, p: FurnitureParams): void {
  const P = m.positions;
  const N = m.normals;
  for (let t = 0; t < m.indices.length; t += 3) {
    const [a, b, c] = [m.indices[t], m.indices[t + 1], m.indices[t + 2]];
    const ux = P[3 * b] - P[3 * a], uy = P[3 * b + 1] - P[3 * a + 1], uz = P[3 * b + 2] - P[3 * a + 2]; // prettier-ignore
    const vx = P[3 * c] - P[3 * a], vy = P[3 * c + 1] - P[3 * a + 1], vz = P[3 * c + 2] - P[3 * a + 2]; // prettier-ignore
    const dot = (uy * vz - uz * vy) * N[3 * a] + (uz * vx - ux * vz) * N[3 * a + 1] + (ux * vy - uy * vx) * N[3 * a + 2];
    assert.ok(dot >= -1e-6, `triangle ${t / 3} faces away from its normal`);
  }
  for (let v = 0; v < P.length / 3; v++) {
    const ground = sampleGrid(h, p.tileCells, p.apron, P[3 * v] / p.cellSize, P[3 * v + 2] / p.cellSize);
    const up = P[3 * v + 1] - ground;
    assert.ok(up > -0.3 && up < 1.05, `vertex ${v} at ${up.toFixed(2)} m above the ground`);
  }
}

test('parseRailFile reads decimetres, kinds, medians and lengths', () => {
  const f = parseRailFile({ kinds: KINDS, rails: [[7, 1, 0, 100, 200, 130, 240], [8, 3, 1, 0, 0, 0, 100, 50, 100], [9, 0, 0, 5, 5]] });
  assert.equal(f.rails.length, 2, 'single-point rails are dropped');
  const [a, b] = f.rails;
  assert.deepEqual([a.id, RAIL_KIND(a), a.median, a.face, a.length], [7, 'wire', false, 1, 5]);
  assert.deepEqual([a.xs, a.zs], [[10, 13], [20, 24]]);
  assert.deepEqual([b.id, RAIL_KIND(b), b.median, b.face, b.length], [8, 'concrete', true, 0, 15]);
  assert.deepEqual([b.minX, b.minZ, b.maxX, b.maxZ], [0, 0, 5, 10]);
});

function RAIL_KIND(r: RailLine): string {
  return KINDS[r.kind];
}

test('placeRails pushes rails off the carriageway and faces them to the road', () => {
  const rs = roads([[0, [[-100, 80], [300, 80]]]]);
  const index = new RoadIndex(rs, DRIVEN);
  const east = rail(1, 'beam', false, [[20, 82], [60, 82]]); // on the carriageway, road to its north
  const west = rail(2, 'beam', false, [[60, 87], [20, 87]]); // clear of it, road to its north
  const median = rail(3, 'concrete', true, [[20, 80.5], [60, 80.5]]);
  placeRails([east, west, median], index.closestRoad(), 0.6, 3);
  for (const z of east.zs) assert.ok(Math.abs(z - 83.6) < 1e-6, `pushed to ${z}`);
  assert.ok(east.xs.length >= 14, 'densified to 3 m');
  assert.ok(Math.abs(east.length - 40) < 1e-6);
  for (const z of west.zs) assert.equal(z, 87);
  for (const z of median.zs) assert.equal(z, 80, 'a median on a road drawn as one line goes on its centreline');
  // Left of an eastward rail is north (−z), where the road is; of a westward one, south.
  assert.deepEqual([east.face, west.face, median.face], [1, -1, 0]);
});

test('placeRails drops rail points deep in a carriageway and splits the rail there', () => {
  // A rail crossing a road (the survey and the road disagree, or the rail runs past a junction):
  // nothing of it stays on the carriageway; the pieces either side keep the rail's id and a new one.
  const rs = roads([[0, [[-100, 80], [300, 80]]]]);
  const index = new RoadIndex(rs, DRIVEN);
  const cross = rail(5, 'beam', false, [[40, 40], [40, 120]]);
  const placed = placeRails([cross], index.closestRoad(), { clearance: 0.6, step: 2 });
  assert.equal(placed.length, 2);
  assert.deepEqual(placed.map((r) => r.id).sort((a, b) => a - b), [5, 5 * 64 + 1]);
  for (const r of placed) {
    for (let k = 0; k < r.xs.length; k++) assert.ok(Math.abs(r.zs[k] - 80) >= 3 - 1e-6, `rail point at z ${r.zs[k]}`);
    for (let k = 0; k + 1 < r.xs.length; k++) assert.ok(Math.abs((r.zs[k] + r.zs[k + 1]) / 2 - 80) >= 3 - 1e-6, 'segment over the road');
  }
  // Between a ramp and its main road: pushed off one, the rail must not land on the other.
  const two = roads([
    [0, [[-100, 80], [300, 80]]],
    [0, [[-100, 87.5], [300, 87.5]]],
  ]);
  const gore = rail(6, 'beam', false, [[0, 83.8], [100, 83.8]]);
  const left = placeRails([gore], new RoadIndex(two, DRIVEN).closestRoad(), { clearance: 0.6, step: 2 });
  const idx2 = new RoadIndex(two, DRIVEN);
  for (const r of left) for (let k = 0; k < r.xs.length; k++) assert.ok(!(idx2.closest(r.xs[k], r.zs[k], 20) && idx2.clear < -0.3), 'rail on a carriageway');
  // A rail deep inside a wide road drawn as one line is its median barrier: on the centreline.
  const wide = roads([[0, [[-100, 80], [300, 80]]]]);
  const wideIndex = new RoadIndex(wide, [8, 1.5]);
  const barrier = rail(7, 'wire', false, [[0, 82], [100, 82]]);
  const [m] = placeRails([barrier], wideIndex.closestRoad(), { clearance: 0.6, step: 2, medianHalf: 6 });
  assert.ok(m.median && m.face === 0);
  for (const z of m.zs) assert.ok(Math.abs(z - 80) < 1e-6, `median at z ${z}`);
  assert.ok(Math.abs(m.length - 100) < 1e-6);
});

test('placeRails puts a median down the middle of one road line, and leaves one between carriageways', () => {
  // Hellisheiði: a road drawn as one line in two pieces, its surveyed median barrier wandering up
  // to 4 m off the centreline (into a lane) and past the road's end, where it is dropped.
  const one = roads([
    [0, [[-100, 80], [100, 80]]],
    [0, [[100, 80], [200, 80]]],
  ]);
  const wire = rail(8, 'wire', true, [[0, 81], [60, 84], [120, 79], [190, 80.5], [230, 80.5]]);
  const [m, ...rest] = placeRails([wire], new RoadIndex(one, [6, 1.5]).closestRoad(), { clearance: 0.6, step: 2, medianHalf: 6 });
  assert.equal(rest.length, 0);
  assert.ok(m.median && m.face === 0);
  for (const z of m.zs) assert.ok(Math.abs(z - 80) < 1e-6, `median at z ${z}`);
  assert.ok(Math.abs(m.xs[0]) < 1e-6 && Math.abs(m.xs[m.xs.length - 1] - 200) < 1e-6, `median from x ${m.xs[0]} to ${m.xs[m.xs.length - 1]}`);
  for (let k = 1; k < m.xs.length; k++) assert.ok(m.xs[k] - m.xs[k - 1] >= 0.2, 'no coinciding points');
  // Two carriageways drawn as two lines: the median between them stays where it was surveyed.
  const two = roads([
    [0, [[-100, 80], [300, 80]]],
    [0, [[300, 88], [-100, 88]]],
  ]);
  const between = rail(9, 'concrete', true, [[0, 84.5], [100, 84.5]]);
  const [b] = placeRails([between], new RoadIndex(two, DRIVEN).closestRoad(), { clearance: 0.6, step: 2, medianHalf: 6 });
  assert.ok(b.median && b.face === 0);
  for (const z of b.zs) assert.equal(z, 84.5);
});

test('placeRails keeps surveyed medians where surveyed with keepMedians, cut only at bridge decks', () => {
  // Drawn road surfaces follow the survey: a median rail between two one-way carriageways drawn
  // as lines whose driven widths overlap it stays put (it would otherwise be dropped as deep in one).
  const two = roads([
    [0, [[-100, 80], [300, 80]]],
    [0, [[300, 85], [-100, 85]]],
  ]);
  const wire = rail(10, 'wire', true, [[0, 82.5], [100, 82.5]]);
  const edge = rail(11, 'beam', false, [[0, 81], [100, 81]]);
  const placed = placeRails([wire, edge], new RoadIndex(two, DRIVEN).closestRoad(), {
    clearance: 0.6, step: 2, keepMedians: true, skip: (x) => x > 40 && x < 60,
  });
  const pieces = placed.filter((r) => r.median);
  assert.deepEqual(pieces.map((r) => r.id), [10, 10 * 64 + 1], 'split at the deck');
  assert.deepEqual([pieces[0].xs[0], pieces[0].xs.at(-1), pieces[1].xs[0], pieces[1].xs.at(-1)], [0, 40, 60, 100]);
  for (const r of pieces) assert.equal(r.face, 0);
  for (const r of pieces) for (let k = 0; k < r.xs.length; k++) assert.equal(r.zs[k], 82.5, 'kept as surveyed');
  assert.ok(!placed.some((r) => !r.median && r.zs.some((z, k) => Math.abs(z - 81) < 1e-6 && (r.xs[k] <= 40 || r.xs[k] >= 60))), 'other rails are still placed off the carriageway');
});

test('edge posts stand every 50 m on both sides, beyond the shoulder, on the tile only', () => {
  const rs = roads([[0, [[-100, 80], [300, 80]]]]);
  const index = new RoadIndex(rs, DRIVEN);
  const h = flat();
  const p = params();
  const m = buildFurniture(rs, index, null, h, null, p)!;
  // Arc length from the road's start at x = −100: posts at x = 0, 50, 100, 150.
  assert.deepEqual(posts(m).map(([x]) => x), [0, 0, 50, 50, 100, 100, 150, 150]);
  for (const [, z] of posts(m)) assert.ok(Math.abs(Math.abs(z - 80) - 5) < 0.05, `post at z ${z}`);
  checkMesh(m, h, p);
  // The next tile east carries the next ones, without repeats, and none at the road's end (x 300).
  const next = posts(buildFurniture(rs, index, null, h, null, params(SIZE)));
  assert.deepEqual(next.map(([x]) => x), [40, 40, 90, 90]);
  // The second class has no posts.
  assert.equal(buildFurniture(roads([[1, [[-100, 80], [300, 80]]]]), index, null, h, null, p), null);
  // A one-way carriageway has them on the right only (driving east, the south side: z > 80).
  const right = posts(buildFurniture(rs, index, null, h, null, params(0, 0, { postRightOnly: [1, 0] })));
  assert.deepEqual(right.map(([x]) => x), [0, 50, 100, 150]);
  for (const [, z] of right) assert.ok(Math.abs(z - 85) < 0.05, `post at z ${z}`);
});

test('no edge posts in junctions, near line ends, in towns or on water', () => {
  const h = flat();
  const crossing = roads([
    [0, [[-100, 80], [300, 80]]],
    [0, [[100, -100], [100, 300]]],
  ]);
  const m = buildFurniture(crossing, new RoadIndex(crossing, DRIVEN), null, h, null, params());
  const ps = posts(m);
  assert.ok(ps.length > 0);
  for (const [x, z] of ps) assert.ok(Math.hypot(x - 100, z - 80) > 12, `post at ${x}, ${z} in the crossing`);

  // A line ending on the tile: none within the gap of its end (s = 0 at x = 50 here).
  const end = roads([[0, [[50, 80], [300, 80]]]]);
  assert.deepEqual(posts(buildFurniture(end, new RoadIndex(end, DRIVEN), null, h, null, params())).map(([x]) => x), [100, 100, 150, 150]);

  const straight = roads([[0, [[-100, 80], [300, 80]]]]);
  const index = new RoadIndex(straight, DRIVEN);
  // Town on both sides 30 m out: no posts. On one side only (a road corridor through the
  // country, or the edge of a town): posts.
  const town = new Uint8Array(n * n).fill(2);
  assert.equal(buildFurniture(straight, index, null, h, town, params()), null);
  const half = new Uint8Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) half[j * n + i] = (j - A) * cell < 80 ? 2 : 0;
  assert.equal(posts(buildFurniture(straight, index, null, h, half, params())).length, 8);
  // Water under a post: that post goes.
  const water = new Uint8Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) water[j * n + i] = (j - A) * cell > 82 ? 1 : 0;
  const dry = posts(buildFurniture(straight, index, null, h, water, params()));
  assert.equal(dry.length, 4);
  for (const [, z] of dry) assert.ok(z < 80);
});

test('no edge posts on a stretch inside a junction shape (RoadLine.cuts)', () => {
  const h = flat();
  const rs = roads([[0, [[-100, 80], [300, 80]]]]);
  const index = new RoadIndex(rs, DRIVEN);
  // Posts at x = 0, 50, 100, 150 (s = 100 … 250); a shape over s 140–160 (x 40–60), 8 m gap.
  rs[0].cuts = [140, 160, 0];
  assert.deepEqual(posts(buildFurniture(rs, index, null, h, null, params())).map(([x]) => x), [0, 0, 100, 100, 150, 150]);
});

test('guard rails stand on the tile surface, face the road and replace the posts beside them', () => {
  const rs = roads([[0, [[-100, 80], [300, 80]]]]);
  const index = new RoadIndex(rs, DRIVEN);
  const h = slope();
  const p = params();
  for (const kind of KINDS) {
    const r = rail(1, kind, false, [[30, 84], [130, 84]]);
    placeRails([r], index.closestRoad(), 0.6, 3);
    const m = buildFurniture(rs, index, [r], h, null, p)!;
    checkMesh(m, h, p);
    // Posts at x = 50 and 100 on the rail's side (z = 85) are gone; the other side keeps them.
    assert.deepEqual(posts(m).map(([x, z]) => `${x}:${z > 80 ? 'S' : 'N'}`), ['0:N', '0:S', '50:N', '100:N', '150:N', '150:S'], kind);
    // The rail spans its length on this tile, from about 0.45 m (beam) to 0.85 m (wire) high.
    let minX = Infinity;
    let maxX = -Infinity;
    let top = 0;
    for (let v = 0; v < m.positions.length / 3; v++) {
      if (m.glow[v]) continue;
      const x = m.positions[3 * v], z = m.positions[3 * v + 2]; // prettier-ignore
      if (Math.abs(z - 84) > 0.5) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      top = Math.max(top, m.positions[3 * v + 1] - sampleGrid(h, T, A, x / cell, z / cell));
    }
    assert.ok(minX < 30.5 && maxX > 129.5, `${kind} from ${minX} to ${maxX}`);
    assert.ok(top > 0.7 && top < 0.9, `${kind} top ${top}`);
  }
  // A rail crossing into the next tile is split at the seam without gaps or overlap.
  const long = rail(2, 'beam', false, [[100, 84], [220, 84]]);
  placeRails([long], index.closestRoad(), 0.6, 3);
  const xs = (m: FurnitureArrays | null, off: number) => {
    const out: number[] = [];
    for (let v = 0; m && v < m.positions.length / 3; v++) if (!m.glow[v] && Math.abs(m.positions[3 * v + 2] - 84) < 0.01) out.push(m.positions[3 * v] + off);
    return out;
  };
  const a = xs(buildFurniture(rs, index, [long], flat(), null, params()), 0);
  const b = xs(buildFurniture(rs, index, [long], flat(), null, params(SIZE)), SIZE);
  assert.ok(Math.abs(Math.max(...a) - SIZE) < 1e-3 && Math.abs(Math.min(...b) - SIZE) < 1e-3, 'meet at the seam');
  assert.ok(Math.min(...a) > 99.9 && Math.max(...b) < 220.1);
});

test('Hengill furniture: rails beside the roads, posts along them, on the drawn surface', () => {
  const dir = new URL('../public/terrain/hengill/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as TerrainManifest;
  assert.ok(manifest.roads && manifest.rails, 'manifest has roads and rails');
  const classes = manifest.roads.classes;
  const shoulder: Record<string, number> = { paved: 1.1, gravel: 0.5, track: 0 };
  const postClasses = ['motorway', 'trunk_wide', 'trunk', 'paved', 'paved_narrow', 'gravel', 'gravel_narrow'];
  const drivenHalf = classes.map((c) => c.width / 2);
  const file = parseRoadFile(JSON.parse(gunzipSync(readFileSync(new URL('roads/0_0.bin', dir))).toString()));
  findJunctions(file.roads, drivenHalf);
  const index = new RoadIndex(file.roads, drivenHalf);
  const rails = parseRailFile(JSON.parse(readFileSync(new URL('rails/0_0.json', dir), 'utf8'))).rails;
  assert.equal(rails.length, manifest.rails.count);
  // As the tile worker places them; parts on bridge decks are left to the decks' parapets.
  const decks = new BridgeIndex(file.bridges);
  placeRails(rails, index.closestRoad(), { clearance: 0.6, medianHalf: 6, onOther: index.onOtherRoad(), skip: (x, z) => Number.isFinite(decks.heightAt(x, z, 2)) });
  // Rails (other than medians) end up off the carriageway of the road they belong to.
  let samples = 0;
  let onRoad = 0;
  for (const r of rails) {
    if (r.median) continue;
    for (let k = 0; k < r.xs.length; k++) {
      samples++;
      if (index.closest(r.xs[k], r.zs[k], 20) && index.clear < 0.5) onRoad++;
    }
  }
  assert.ok(onRoad < samples * 0.02, `${onRoad} of ${samples} rail samples on a carriageway`);

  const materials = manifest.landcover!.materials;
  const tc = manifest.tiling.tileCells;
  const nn = tc + 1 + 2 * manifest.tiling.apron;
  const e = manifest.encoding;
  const root = JSON.parse(readFileSync(new URL('roots/0_0.json', dir), 'utf8')) as RootManifest;
  let tiles = 0;
  let postCount = 0;
  let time = 0;
  for (const [x, y] of root.tiles['0']) {
    const buf = gunzipSync(readFileSync(new URL(`0/${x}_${y}.bin`, dir)));
    const tile = decodeTile(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), nn, { scale: e.scale, offset: e.offset, noData: e.noData, fallback: manifest.fallbackElevation });
    const p = params(x * tc * manifest.grid.resolution, y * tc * manifest.grid.resolution, {
      tileCells: tc,
      apron: manifest.tiling.apron,
      cellSize: manifest.grid.resolution,
      drivenHalf,
      postOffsets: classes.map((c) => (postClasses.includes(c.name) ? c.width / 2 + (shoulder[c.surface] ?? 0) + 0.5 : 0)),
      postRightOnly: classes.map(() => 0),
      postSkip: ['water', 'none'].map((m) => materials.indexOf(m)),
      townMaterials: [materials.indexOf('urban')],
    });
    const t0 = performance.now();
    const m = buildFurniture(file.roads, index, rails, tile.heights, tile.materials, p, decks);
    time += performance.now() - t0;
    if (!m) continue;
    tiles++;
    postCount += posts(m).length;
    checkMesh(m, tile.heights, p);
  }
  assert.ok(tiles > 20, `furniture on ${tiles} tiles`);
  assert.ok(postCount > 1000, `${postCount} posts`);
  assert.ok(time / tiles < 50, `${(time / tiles).toFixed(1)} ms a tile`);
});
