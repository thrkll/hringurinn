/**
 * Junction shapes (src/terrain/junctions.ts) and how ribbons meet them (roads.ts). Run with: npm test.
 * Synthetic roads on flat tiles: class 0 a main road (driven half 3 m), class 1 a minor one (1.5 m).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoadMesh, findJunctions, parseRoadFile, pointAt, type RoadLine, type RoadMeshParams } from '../src/terrain/roads.ts';
import { buildJunctions, emitJunctions, junctionsDrawn, type Junction, type JunctionOptions } from '../src/terrain/junctions.ts';

const T = 16;
const A = 1;
const cell = 10;
const half = [3, 1.5];
const options: JunctionOptions = { cornerRadius: 6, maxTrim: 30, mergeAngle: 30, openAngle: 150, skip: [false, false] };
const flat = new Float32Array((T + 1 + 2 * A) ** 2);

function params(over: Partial<RoadMeshParams> = {}): RoadMeshParams {
  return { tileCells: T, apron: A, cellSize: cell, offsetX: 0, offsetZ: 0, halfWidths: [4, 2], lifts: [0.03, 0.03], spacing: 3, drivenHalf: half, junctions: options, ...over };
}

/** Road lines from raw points in metres (encoded like the pipeline: delta-coded decimetres). */
function roads(...lines: [number, [number, number][]][]): RoadLine[] {
  const raw = lines.map(([cls, pts], i) => {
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
    return { id: i + 1, c: cls, n: -1, p };
  });
  return parseRoadFile({ names: [], roads: raw }).roads;
}

function build(rs: RoadLine[]): Junction[] {
  const meets: number[] = [];
  findJunctions(rs, half, 32, meets);
  return buildJunctions(rs, meets, half, options);
}

function area(xs: number[], zs: number[]): number {
  let a = 0;
  for (let i = 0; i < xs.length; i++) {
    const k = (i + 1) % xs.length;
    a += xs[i] * zs[k] - xs[k] * zs[i];
  }
  return a / 2;
}

function inside(j: Junction, x: number, z: number): boolean {
  let c = false;
  for (let i = 0, k = j.xs.length - 1; i < j.xs.length; k = i++) {
    if (j.zs[i] > z !== j.zs[k] > z && x < ((j.xs[k] - j.xs[i]) * (z - j.zs[i])) / (j.zs[k] - j.zs[i]) + j.xs[i]) c = !c;
  }
  return c;
}

function simple(j: Junction): boolean {
  const n = j.xs.length;
  for (let i = 0; i < n; i++) {
    for (let k = i + 2; k < n; k++) {
      if ((k + 1) % n === i) continue;
      const [ax, az, bx, bz] = [j.xs[i], j.zs[i], j.xs[(i + 1) % n], j.zs[(i + 1) % n]];
      const [cx, cz, dx, dz] = [j.xs[k], j.zs[k], j.xs[(k + 1) % n], j.zs[(k + 1) % n]];
      const den = (bx - ax) * (dz - cz) - (bz - az) * (dx - cx);
      if (Math.abs(den) < 1e-12) continue;
      const u = ((cx - ax) * (dz - cz) - (cz - az) * (dx - cx)) / den;
      const v = ((cx - ax) * (bz - az) - (cz - az) * (bx - ax)) / den;
      if (u > 1e-6 && u < 1 - 1e-6 && v > 1e-6 && v < 1 - 1e-6) return false;
    }
  }
  return true;
}

/** Ribbon centre-line vertices (x, z, s) of a road mesh, junction patches left out. */
function centres(rs: RoadLine[], js: Junction[], p = params()): { pts: number[]; patchArea: number } {
  const drawn = junctionsDrawn(js, p.halfWidths);
  const m = buildRoadMesh(rs, flat, p, undefined, { drawn, emit: (out) => emitJunctions(js, drawn, flat, p, out) })!;
  const pts: number[] = [];
  let patchArea = 0;
  for (let v = 0; v < m.road.length / 4; v++) {
    if (m.road[v * 4] === 0 && m.road[v * 4 + 3] < 64) pts.push(m.positions[v * 3] + p.offsetX, m.positions[v * 3 + 2] + p.offsetZ, m.road[v * 4 + 1]);
  }
  for (let t = 0; t < m.indices.length; t += 3) {
    const [a, b, c] = [m.indices[t], m.indices[t + 1], m.indices[t + 2]];
    if (m.road[a * 4 + 3] < 64) continue;
    const P = m.positions;
    patchArea += Math.abs((P[b * 3] - P[a * 3]) * (P[c * 3 + 2] - P[a * 3 + 2]) - (P[c * 3] - P[a * 3]) * (P[b * 3 + 2] - P[a * 3 + 2])) / 2;
  }
  return { pts, patchArea };
}

test('a T junction: one simple outline over the meeting point, both roads cut back, kerbs on the corners', () => {
  const rs = roads([0, [[0, 80], [160, 80]]], [1, [[80, 80], [80, 150]]]);
  const js = build(rs);
  assert.equal(js.length, 1);
  const j = js[0];
  assert.ok(simple(j), 'outline is simple');
  assert.ok(inside(j, 80, 80), 'covers the meeting point');
  const [main, minor] = rs;
  // The main road is cut on both sides of the T, the minor road from its start.
  assert.equal(main.cuts!.length, 3);
  assert.ok(main.cuts![0] < 80 - 3 && main.cuts![1] > 80 + 3, `main cut ${main.cuts!.slice(0, 2)}`);
  assert.equal(minor.cuts![0], 0);
  assert.ok(minor.cuts![1] > half[0] + 3, `minor cut back ${minor.cuts![1].toFixed(1)} m`);
  // Two rounded corners (the minor road's class) and the main road's own far edge.
  assert.equal(j.kerbs.length, 3);
  assert.deepEqual(j.kerbs.map((k) => k.cls).sort(), [0, 1, 1]);
  const far = j.kerbs.find((k) => k.cls === 0)!;
  for (let i = 0; i < far.zs.length; i++) assert.ok(Math.abs(far.zs[i] - (80 - half[0])) < 0.05, 'far kerb on the main road edge');
});

test('ribbons end exactly at the shape, never inside it, and the patch covers the outline', () => {
  const rs = roads([0, [[0, 80], [70, 80.4], [160, 80]]], [1, [[80, 80], [83, 120], [80, 150]]], [1, [[80, 80], [40, 20]]]);
  const js = build(rs);
  assert.equal(js.length, 1);
  const { pts, patchArea } = centres(rs, js);
  for (const r of rs) {
    const c = r.cuts!;
    for (let q = 0; q < c.length; q += 3) {
      for (const s of [c[q], c[q + 1]]) {
        if (s < 0.01 || s > r.length - 0.01) continue;
        const [x, z] = pointAt(r, s);
        let found = false;
        for (let i = 0; i < pts.length; i += 3) if (Math.hypot(pts[i] - x, pts[i + 1] - z) < 0.02) found = true;
        assert.ok(found, `road ${r.id}: a ribbon ends at its cut s=${s.toFixed(2)}`);
      }
    }
  }
  // No ribbon centre point inside the junction (on its outline is fine: the cut ends).
  const j = js[0];
  const edge = (x: number, z: number) => {
    let d = Infinity;
    for (let k = 0; k < j.xs.length; k++) {
      const [ax, az, bx, bz] = [j.xs[k], j.zs[k], j.xs[(k + 1) % j.xs.length], j.zs[(k + 1) % j.xs.length]];
      const l2 = (bx - ax) ** 2 + (bz - az) ** 2;
      const u = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / l2));
      d = Math.min(d, Math.hypot(x - ax - (bx - ax) * u, z - az - (bz - az) * u));
    }
    return d;
  };
  for (let i = 0; i < pts.length; i += 3) {
    assert.ok(!inside(j, pts[i], pts[i + 1]) || edge(pts[i], pts[i + 1]) < 0.02, `ribbon point ${pts[i].toFixed(1)},${pts[i + 1].toFixed(1)} inside the patch`);
  }
  const a = Math.abs(area(j.xs, j.zs));
  assert.ok(Math.abs(patchArea - a) < 0.01 * a, `patch ${patchArea.toFixed(1)} m² vs outline ${a.toFixed(1)} m²`);
});

test('a ribbon reaches a cut that ends a few centimetres before a road vertex', () => {
  const [r] = roads([0, [[0, 80], [50, 80], [50.5, 80], [150, 80]]]);
  // Cut from 3 cm before the vertex at s = 50 to the far end of the road.
  r.cuts = [49.97, r.length, 0];
  const p = params({ junctions: null });
  const m = buildRoadMesh([r], flat, p, undefined, { drawn: new Uint8Array([1]), emit: () => {} })!;
  let last = -1;
  for (let v = 0; v < m.road.length / 4; v++) if (m.road[v * 4] === 0) last = Math.max(last, m.road[v * 4 + 1]);
  assert.ok(Math.abs(last - 49.97) < 1e-3, `the ribbon ends at ${last.toFixed(3)}`);
});

test('a road joining a roundabout ring at the ring\'s start is a junction, not a continuation', () => {
  // Ring of radius 20 round (80, 80), starting and ending at (100, 80), heading south (+z) there.
  const ring: [number, number][] = [];
  for (let k = 0; k <= 48; k++) ring.push([80 + 20 * Math.cos((k / 48) * 2 * Math.PI), 80 + 20 * Math.sin((k / 48) * 2 * Math.PI)]);
  // An entry arriving 25° off the ring's direction: under 30°, so it once counted as the same street.
  const a = (25 * Math.PI) / 180;
  const rs = roads([0, ring], [1, [[100 + 40 * Math.sin(a), 80 - 40 * Math.cos(a)], [100, 80]]]);
  const js = build(rs);
  assert.ok(rs[1].cuts && rs[1].cuts.length > 0, 'the entry is cut back into a junction shape');
  assert.ok(js.some((j) => inside(j, 100, 80)), 'a shape covers the entry');
  assert.equal(rs[1].through ?? 0, 0, 'not marked as running straight on');
});

test('two junctions close together along a road meet half way instead of one being dropped', () => {
  // Two side roads 14 m apart: each junction wants more than 7 m of the main road.
  const rs = roads([0, [[0, 80], [160, 80]]], [1, [[73, 80], [73, 140]]], [1, [[87, 80], [87, 140]]]);
  const js = build(rs);
  assert.equal(js.length, 2);
  const c = rs[0].cuts!;
  assert.equal(c.length, 6);
  const [lo1, hi1, lo2, hi2] = c[0] < c[3] ? [c[0], c[1], c[3], c[4]] : [c[3], c[4], c[0], c[1]];
  assert.ok(lo1 < hi1 && hi1 <= lo2 + 1e-9 && lo2 < hi2, `cuts ${[lo1, hi1, lo2, hi2].map((v) => v.toFixed(2))}`);
  assert.ok(Math.abs(hi1 - 80) < 0.1 && Math.abs(lo2 - 80) < 0.1, 'they meet half way');
  for (const j of js) assert.ok(simple(j));
});

/** A divided road (carriageways of class `cc` at z = zn and zs, west to east) and a side road of
 *  class `cs` from the far carriageway southwards across the near one: a T on a dual carriageway. */
function dual(zn: number, zs: number, cc: number, cs: number) {
  const rs = roads([cc, [[0, zn], [160, zn]]], [cc, [[0, zs], [160, zs]]], [cs, [[80, zn], [80, 150]]]);
  const js = build(rs);
  assert.equal(js.length, 1);
  assert.ok(simple(js[0]), 'outline is simple');
  // Both carriageways are cut to the same place on each side of the side road.
  const [n, s] = [rs[0].cuts!, rs[1].cuts!];
  assert.ok(Math.abs(n[0] - s[0]) < 0.2 && Math.abs(n[1] - s[1]) < 0.2, `cuts ${n.slice(0, 2).map((v) => v.toFixed(2))} and ${s.slice(0, 2).map((v) => v.toFixed(2))}`);
  return { j: js[0], cut: n };
}

test('a divided road\'s median ends in a rounded nose, square across both carriageways', () => {
  // Minor carriageways (edges 1.5 m from their centres) 6.5 m apart: a 3.5 m median.
  const { j } = dual(70, 76.5, 1, 0);
  const noses = j.kerbs.filter((k) => k.width !== undefined);
  assert.equal(noses.length, 2, 'a nose on each side of the side road');
  for (const k of noses) {
    assert.ok(Math.abs(k.width! - 1.75) < 0.05, `kerb no wider than half the median: ${k.width}`);
    for (let i = 0; i < k.xs.length; i++) assert.ok(k.zs[i] > 71.5 - 0.05 && k.zs[i] < 75 + 0.05, `nose point ${k.xs[i].toFixed(1)},${k.zs[i].toFixed(1)} in the median`);
    // Rounded towards the junction, by half the median, from its ends to its tip.
    const d = k.xs.map((x) => Math.abs(x - 80));
    const depth = Math.max(d[0], d[d.length - 1]) - Math.min(...d);
    assert.ok(Math.abs(depth - 1.75) < 0.1, `nose ${depth.toFixed(2)} m deep`);
  }
});

test('no kerb across carriageways that touch, where a side road joins them', () => {
  // Centres 6 m apart: the carriageways' edges meet.
  const { j } = dual(74, 80, 0, 1);
  for (const k of j.kerbs) for (let i = 0; i < k.zs.length; i++) assert.ok(k.zs[i] < 74 || k.zs[i] > 80, `kerb point ${k.xs[i].toFixed(1)},${k.zs[i].toFixed(1)} between the carriageways`);
});

test('a median\'s end is rounded where one carriageway is cut short, the other\'s edge running to it', () => {
  // As above, but the near carriageway ends 7 m past the side road: the far one is cut further out.
  const rs = roads([1, [[0, 70], [160, 70]]], [1, [[0, 76.5], [87, 76.5]]], [0, [[80, 70], [80, 150]]]);
  const js = build(rs);
  assert.equal(js.length, 1);
  assert.ok(simple(js[0]), 'outline is simple');
  const far = rs[0].cuts![1], near = rs[1].cuts![1];
  assert.ok(far > near + 2, `cut ${far.toFixed(2)} beyond ${near.toFixed(2)}`);
  const k = js[0].kerbs.find((q) => q.width !== undefined && q.xs[0] > 80)!;
  assert.ok(k, 'a kerb round the median\'s east end');
  // From the far carriageway's mouth along its edge, round the end, to the near one's mouth.
  assert.ok(Math.abs(k.xs[0] - far) < 0.05 && Math.abs(k.zs[0] - 71.5) < 0.05, `starts at ${k.xs[0].toFixed(2)},${k.zs[0].toFixed(2)}`);
  const n = k.xs.length - 1;
  assert.ok(Math.abs(k.xs[n] - near) < 0.05 && Math.abs(k.zs[n] - 75) < 0.05, `ends at ${k.xs[n].toFixed(2)},${k.zs[n].toFixed(2)}`);
  for (let i = 0; i <= n; i++) {
    assert.ok(k.zs[i] > 71.5 - 0.05 && k.zs[i] < 75 + 0.05, `point ${k.xs[i].toFixed(1)},${k.zs[i].toFixed(1)} in the median`);
    if (k.xs[i] > near + 0.05) assert.ok(Math.abs(k.zs[i] - 71.5) < 0.05, 'along the far carriageway\'s edge beyond the near cut');
  }
  assert.ok(Math.abs(Math.min(...k.xs) - (near - 1.75)) < 0.1, `rounded ${(near - Math.min(...k.xs)).toFixed(2)} m deep`);
});

test('a ramp leaving a carriageway at a shallow angle is left to the ribbons; a side road gets a shape', () => {
  const line = (id: number, cls: number, name: number, pts: [number, number][]) => {
    const p: number[] = [];
    let px = 0, pz = 0;
    for (const [x, z] of pts) {
      const qx = Math.round(x * 10), qz = Math.round(z * 10);
      p.push(qx - px, qz - pz);
      px = qx;
      pz = qz;
    }
    return { id, c: cls, n: name, p };
  };
  const shapes = (third: [number, number][]) => {
    const rs = parseRoadFile({
      names: ['Vegur'],
      roads: [line(1, 0, 0, [[0, 80], [40, 80], [80, 80]]), line(2, 0, 0, [[80, 80], [120, 80], [160, 80]]), line(3, 1, -1, third)],
    }).roads;
    return build(rs);
  };
  assert.equal(shapes([[80, 80], [120, 88], [160, 100]]).length, 0, 'a split: no shape');
  assert.equal(shapes([[80, 80], [80, 120], [80, 160]]).length, 1, 'a T: a shape');
});

test('a junction on a bridge deck is drawn at the deck\'s height, without kerbs; one half on a deck is not drawn', () => {
  const deck = (r: RoadLine, s0: number, s1: number, y0: number, y1: number) => {
    const ss: number[] = [], ys: number[] = [];
    for (let s = s0; s <= s1 + 1e-9; s += 2) {
      ss.push(s);
      ys.push(y0 + ((y1 - y0) * (s - s0)) / (s1 - s0));
    }
    r.spans = [{ s0, s1, ss, ys, half: 5 }];
  };
  let rs = roads([0, [[0, 80], [160, 80]]], [1, [[80, 80], [80, 150]]]);
  deck(rs[0], 20, 140, 30, 32);
  deck(rs[1], 0, 60, 31, 31);
  const js = build(rs);
  assert.equal(js.length, 1);
  const j = js[0];
  assert.ok(j.ys && j.ys.length === j.xs.length, 'deck heights on the outline');
  assert.equal(j.kerbs.length, 0, 'the decks draw their own kerbs');
  for (let i = 0; i < j.xs.length; i++) assert.ok(Math.abs(j.ys![i] - 31) < 0.3, `outline ${j.ys![i].toFixed(2)} m at the deck's height`);
  const p = params();
  const drawn = junctionsDrawn(js, p.halfWidths);
  const m = buildRoadMesh(rs, flat, p, undefined, { drawn, emit: (out) => emitJunctions(js, drawn, flat, p, out) })!;
  let patch = 0;
  for (let v = 0; v < m.road.length / 4; v++) {
    if (m.road[v * 4 + 3] < 64) continue;
    patch++;
    assert.ok(Math.abs(m.positions[v * 3 + 1] - 31) < 0.4, `patch vertex at ${m.positions[v * 3 + 1].toFixed(2)} m on the deck, not the ground`);
  }
  assert.ok(patch > 0, 'the patch is drawn');
  // The side road on the ground: ribbons only.
  rs = roads([0, [[0, 80], [160, 80]]], [1, [[80, 80], [80, 150]]]);
  deck(rs[0], 20, 140, 30, 32);
  assert.equal(build(rs).length, 0);
});
