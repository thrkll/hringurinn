/**
 * Bridges (src/terrain/bridges.ts, the span parts of roads.ts, RoadNetwork's deck queries). Run
 * with: npm test. Synthetic roads over a flat valley floor at 0 m, plus the generated Hengill data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BridgeIndex, emitBridges, type BridgeParams } from '../src/terrain/bridges.ts';
import { decodeTile, sampleGrid } from '../src/terrain/heightGrid.ts';
import { TileIndex, type RootManifest, type TerrainManifest } from '../src/terrain/manifest.ts';
import { Builder } from '../src/terrain/meshBuilder.ts';
import { RoadNetwork } from '../src/terrain/RoadNetwork.ts';
import { buildRoadMesh, findJunctions, parseRoadFile, spanAt, spanHeight, type RawRoadFile, type RoadFile, type RoadMeshParams } from '../src/terrain/roads.ts';

const T = 16;
const A = 1;
const n = T + 1 + 2 * A;
const cell = 10;
const size = T * cell;

/** Delta-coded decimetres, as the pipeline writes road lines. */
function road(id: number, cls: number, pts: [number, number][]) {
  const p: number[] = [];
  let px = 0, pz = 0;
  for (const [x, z] of pts) {
    const qx = Math.round(x * 10), qz = Math.round(z * 10);
    p.push(qx - px, qz - pz);
    px = qx;
    pz = qz;
  }
  return { id, c: cls, n: -1, p };
}

/** A straight bridge on road `r` from a to b at deck height y(t), points every 4 m. */
function bridge(r: number, a: [number, number], b: [number, number], width: number, y: (t: number) => number, kind = 0) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const steps = Math.ceil(len / 4);
  const p: number[] = [];
  let px = 0, pz = 0, py = 0;
  for (let j = 0; j <= steps; j++) {
    const t = j / steps;
    const qx = Math.round((a[0] + (b[0] - a[0]) * t) * 10), qz = Math.round((a[1] + (b[1] - a[1]) * t) * 10), qy = Math.round(y(t) * 100);
    p.push(qx - px, qz - pz, qy - py);
    px = qx;
    pz = qz;
    py = qy;
  }
  return { r, k: kind, m: 0, w: Math.round(width * 10), n: -1, p };
}

/** East-west road 1 at z = 75 with a 100 m deck at 10 m (x 100–200, 7 m wide); north-south
 *  road 2 at x = 150 crossing under it, with a deck of its own at 20 m (z 50–100); north-south
 *  road 3 at x = 50 crossing road 1 on the ground. */
function file(): RoadFile {
  const raw: RawRoadFile = {
    names: [],
    roads: [road(1, 0, [[-50, 75], [350, 75]]), road(2, 0, [[150, -40], [150, 200]]), road(3, 0, [[50, -40], [50, 200]])],
    bridges: [bridge(1, [100, 75], [200, 75], 7, () => 10), bridge(2, [150, 50], [150, 100], 9, (t) => 20 + t)],
  };
  return parseRoadFile(raw);
}

function params(offsetX: number, offsetZ: number): RoadMeshParams {
  return { tileCells: T, apron: A, cellSize: cell, offsetX, offsetZ, halfWidths: [4, 2], lifts: [0.1, 0.1], spacing: 3, drivenHalf: [3, 1.5] };
}

test('bridge spans are projected onto their roads with their deck heights', () => {
  const f = file();
  const [r1, r2, r3] = f.roads;
  assert.equal(f.bridges.length, 2);
  assert.equal(r1.spans!.length, 1);
  const sp = r1.spans![0];
  assert.ok(Math.abs(sp.s0 - 150) < 0.01 && Math.abs(sp.s1 - 250) < 0.01, 'arc lengths from the road start at x = −50');
  assert.equal(sp.half, 3.5);
  assert.equal(spanHeight(sp, 200), 10);
  assert.ok(Math.abs(spanHeight(r2.spans![0], 115) - 20.5) < 0.02, 'heights interpolate along the span');
  assert.equal(spanAt(r1, 149), null);
  assert.equal(spanAt(r1, 149, 2), sp);
  assert.equal(r3.spans, undefined);
  const b = f.bridges[0];
  assert.ok(b.xs.length >= 50, 'deck centreline every 2 m');
  assert.ok(Math.abs(b.length - 100) < 0.01 && b.minX === 100 && b.maxX === 200 && b.minZ === 75);
  assert.ok(b.ys.every((y) => y === 10));
});

test('ribbons take the deck heights on a span and narrow to the deck between the kerbs', () => {
  const f = file();
  const r1 = f.roads[0];
  const h = new Float32Array(n * n); // flat ground at 0 under the deck
  let onDeck = 0;
  for (const ox of [0, size]) {
    const m = buildRoadMesh([r1], h, params(ox, 0))!;
    for (let v = 0; v < m.positions.length / 3; v++) {
      const x = m.positions[3 * v] + ox, y = m.positions[3 * v + 1], z = m.positions[3 * v + 2];
      const off = Math.abs(z - 75);
      if (x > 100.5 && x < 199.5) {
        onDeck++;
        assert.ok(Math.abs(y - 10.1) < 1e-3, `deck height + lift at x = ${x}`);
        assert.ok(off <= 3 + 1e-3, 'within the kerbs (3.5 − 0.5)');
        assert.ok(m.normals[3 * v + 1] > 0.999, 'flat deck normal');
      } else if (x < 90 || x > 210) {
        assert.ok(Math.abs(y - 0.1) < 1e-3, 'on the ground off the bridge');
        assert.ok(off < 1e-3 || Math.abs(off - 4) < 1e-3, 'the class width off the bridge');
      }
    }
  }
  assert.ok(onDeck > 20);
});

test('junctions are not found where roads cross at different levels', () => {
  const f = file();
  const [r1, r2, r3] = f.roads;
  findJunctions(f.roads, [3, 3]);
  const at = (r: typeof r1) => {
    const out: number[] = [];
    for (let k = 0; k < r.joins!.length; k += 4) out.push(Math.round(r.joins![k]));
    return out.sort((a, b) => a - b);
  };
  assert.deepEqual(at(r1), [100], 'the ground crossing with road 3 only (x = 50)');
  assert.deepEqual(at(r2), [], 'road 2 passes over road 1');
  assert.deepEqual(at(r3), [115]);
});

test('BridgeIndex: deck heights, overlapping decks by reference height and by road', () => {
  const f = file();
  const idx = new BridgeIndex(f.bridges);
  idx.add(f.bridges[0]); // the same bridge from a neighbouring root's file
  assert.equal(idx.count, 2);
  assert.equal(idx.heightAt(120, 75), 10);
  assert.equal(idx.bridge, f.bridges[0]);
  assert.equal(idx.heightAt(120, 78.4), 10, 'inside the half width');
  assert.ok(Number.isNaN(idx.heightAt(120, 80)), 'beside the deck');
  assert.equal(idx.heightAt(120, 80, 2), 10, 'with a margin');
  assert.ok(Number.isNaN(idx.heightAt(90, 75)), 'beyond the abutment');
  assert.ok(Number.isNaN(idx.heightAt(50, 75)));
  assert.ok(Math.abs(idx.heightAt(150, 75) - 20.5) < 0.02, 'the higher deck by default');
  assert.equal(idx.heightAt(150, 75, 0, 11), 10, 'the deck nearer the reference height');
  assert.equal(idx.heightAt(150, 75, 0, Infinity, f.roads[0].id), 10, 'one road only');
  idx.clear();
  assert.ok(Number.isNaN(idx.heightAt(120, 75)));
});

test('emitBridges: deck on its heights, faces wound to their normals, piers down to the ground', () => {
  const f = file();
  const h = new Float32Array(n * n);
  const colours = { concrete: [0.7, 0.7, 0.7], deck: [0.3, 0.3, 0.3], steel: [0.4, 0.5, 0.5], railing: [0.7, 0.7, 0.7], timber: [0.4, 0.3, 0.2], cable: [0.3, 0.3, 0.3] };
  for (const kind of [0, 1, 2, 3, 4]) {
    for (const material of [0, 1]) {
      const b = { ...f.bridges[0], kind, material };
      const p: BridgeParams = { tileCells: T, apron: A, cellSize: cell, offsetX: 0, offsetZ: 0, detail: true, colours };
      const out = new Builder();
      emitBridges(out, [b], h, p, null);
      assert.ok(out.idx.length > 0, `kind ${kind} material ${material}`);
      const P = out.pos, N = out.nrm;
      let top = 0, minY = Infinity, maxY = -Infinity;
      for (let v = 0; v < P.length / 3; v++) {
        const x = P[3 * v], y = P[3 * v + 1], z = P[3 * v + 2];
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        if (Math.abs(y - 9.99) < 1e-3 && N[3 * v + 1] > 0.99 && Math.abs(z - 75) <= 3.01) top++; // just under the ribbon
        assert.ok(x > -45 && x < size + 45, 'near the tile');
      }
      assert.ok(top >= 4, 'deck top vertices at the deck height');
      assert.ok(minY < 0.5, 'supports reach the ground');
      assert.ok(maxY < 10 + 40, 'within the tile bound allowance');
      for (let t = 0; t < out.idx.length; t += 3) {
        const [a, bb, c] = [out.idx[t] * 3, out.idx[t + 1] * 3, out.idx[t + 2] * 3];
        const ux = P[bb] - P[a], uy = P[bb + 1] - P[a + 1], uz = P[bb + 2] - P[a + 2];
        const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
        const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
        const area = Math.hypot(cx, cy, cz);
        if (area < 1e-6) continue;
        const dot = (cx * N[a] + cy * N[a + 1] + cz * N[a + 2]) / area;
        assert.ok(dot > -1e-3, `kind ${kind}: triangle ${t / 3} faces its normal`);
      }
    }
  }
});

test('emitBridges: no piers on another road', () => {
  const f = file();
  const h = new Float32Array(n * n);
  const colours = { concrete: [0.7, 0.7, 0.7], deck: [0.3, 0.3, 0.3], steel: [0.4, 0.5, 0.5], railing: [0.7, 0.7, 0.7], timber: [0.4, 0.3, 0.2], cable: [0.3, 0.3, 0.3] };
  const p: BridgeParams = { tileCells: T, apron: A, cellSize: cell, offsetX: 0, offsetZ: 0, detail: false, colours };
  const low = (out: Builder) => {
    let k = 0;
    for (let v = 0; v < out.pos.length / 3; v++) if (out.pos[3 * v + 1] < 1) k++;
    return k;
  };
  const free = new Builder(), blocked = new Builder();
  emitBridges(free, [f.bridges[0]], h, p, null);
  emitBridges(blocked, [f.bridges[0]], h, p, { onRoad: () => true });
  assert.ok(low(blocked) < low(free), 'piers left out');
});

// --- Generated data ---------------------------------------------------------------------------

const dir = new URL('../public/terrain/hengill/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as TerrainManifest;

test('generated bridges: decks over carved ground, deck-aware road queries', { skip: !manifest.roads?.bridges && 'no bridges in this data' }, async () => {
  const index = new TileIndex(manifest, dir.href);
  index.addRoot(JSON.parse(readFileSync(new URL('roots/0_0.json', dir), 'utf8')) as RootManifest);
  const read = async (url: string): Promise<RoadFile> => parseRoadFile(JSON.parse(gunzipSync(readFileSync(new URL(url))).toString('utf8')));
  const net = new RoadNetwork(index, 0, 0, read);
  net.update(10000, 10000);
  await net.idle();
  assert.ok(net.bridges.count > 0);
  assert.equal(manifest.roads!.bridges!.count >= net.bridges.count, true);
  // The drawn (and physics) ground under the middle of each deck, on the base level.
  const tc = manifest.tiling.tileCells, ap = manifest.tiling.apron, res = manifest.grid.resolution, e = manifest.encoding;
  const ground = (x: number, z: number) => {
    const tx = Math.floor(x / (tc * res)), tz = Math.floor(z / (tc * res));
    const buf = gunzipSync(readFileSync(new URL(`0/${tx}_${tz}.bin`, dir)));
    const { heights } = decodeTile(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), tc + 1 + 2 * ap, { scale: e.scale, offset: e.offset, noData: e.noData, fallback: manifest.fallbackElevation });
    return sampleGrid(heights, tc, ap, x / res - tx * tc, z / res - tz * tc);
  };
  let checked = 0;
  for (const b of net.bridges.bridges) {
    const k = b.xs.length >> 1;
    const x = b.xs[k], z = b.zs[k], y = b.ys[k];
    // Under the deck mid-span; a metre clear on long bridges (the 10 m grid keeps the first cell
    // at each end at deck height, so short bridges have little room).
    const at = `${b.length.toFixed(0)} m bridge at ${x.toFixed(0)}, ${z.toFixed(0)}`;
    assert.ok(ground(x, z) <= y + 0.01, `ground under the deck mid-span (${at})`);
    if (b.length > 40) assert.ok(ground(x, z) < y - 1, `ground clear of the deck mid-span (${at})`);
    assert.equal(net.deckAt(x, z), y);
    assert.ok(net.onRoad(x, z, 0, y + 0.3), 'on the road at deck height');
    if (!net.onRoad(x, z, 0, y - 10)) checked++; // unless another road passes beneath
  }
  assert.ok(checked > 0, 'a road on a deck is not found 10 m below it');
});
