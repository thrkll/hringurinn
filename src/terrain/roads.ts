/**
 * Road lines and road ribbon meshes. Pure functions (no Three.js or DOM): used by the tile worker,
 * the main thread (RoadNetwork) and the Node tests.
 *
 * Road files (pipeline/demtiles/roads.py) hold centrelines in decimetres relative to the grid
 * origin (x east, z south), delta coded. Each tile mesh job at a low level also builds the road
 * ribbons lying on that tile: centrelines are clipped to the tile, resampled, and get three
 * vertices across (left edge, centre, right edge) whose heights come from the tile's own height
 * grid, so the ribbon follows exactly the surface that is drawn (at any level of detail), plus a
 * small lift against z-fighting.
 */
import { sampleGrid } from './heightGrid.ts';
import { marksAt } from './markings.ts';
import type { JunctionOptions } from './junctions.ts';
import { parseWalls, type RawWall, type Wall } from './walls.ts';
import { config } from '../config.ts';

export interface RoadClassInfo {
  name: string;
  /** paved | gravel | track */
  surface: string;
  /** Driven surface width (metres). */
  width: number;
}

export interface RoadLine {
  id: number;
  cls: number;
  /** Index into RoadFile.names, or -1. */
  name: number;
  /** Vertices in metres relative to the grid origin (x east, z south). */
  xs: Float64Array;
  zs: Float64Array;
  /** Arc length at each vertex. */
  cum: Float64Array;
  length: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  /** Junctions on this road (findJunctions): [s, reach, side, class of the joining road] each;
   *  side -1 left, 1 right, 0 both. */
  joins?: number[];
  /** Ends that run straight on into another road (a split way, no junction): bit 1 start, bit 2 end. */
  through?: number;
  /** Driven half width of the same road (same name) running straight on at the start and at the
   *  end (0: none, -1: more than one): where it is narrower (a carriageway losing a lane), the
   *  ribbon tapers to it. A road joining another at a shallow angle (a ramp) tapers to LANE_END. */
  onward?: [number, number];
  /** Bridge spans on this road, in order along it (see Bridge). */
  spans?: RoadSpan[];
  /** Stretches inside junction shapes (junctions.ts): [s0, s1, junction index] each. Where the
   *  junction is drawn, the ribbon stops there and the junction's patch takes over. */
  cuts?: number[];
  /** Cached isRing. */
  ring?: boolean;
  /** Wear age 0–1 (roadAge): shared by every line of one named road (the carriageways and
   *  sections of a divided road), else from the id. */
  age?: number;
  /** Surveyed marking profile (markings.ts markRoads), and the arc lengths where it changes. */
  marks?: Float32Array;
  markBreaks?: number[];
}

/** A stretch of a road on a bridge deck: arc lengths and deck heights along the road. */
export interface RoadSpan {
  s0: number;
  s1: number;
  /** Arc length (increasing) and deck height (metres above sea level) of the deck points. */
  ss: number[];
  ys: number[];
  /** Half the deck width, parapet to parapet (metres). */
  half: number;
}

/**
 * A bridge (pipeline/demtiles/bridges.py): a span of one road with the deck's structure. Its deck
 * centreline follows the (rounded) road line, so deck, ribbon and colliders agree; points every
 * 2 m in grid metres with the deck height.
 */
export interface Bridge {
  road: RoadLine;
  span: RoadSpan;
  /** Index into BRIDGE_KINDS / BRIDGE_MATERIALS. */
  kind: number;
  material: number;
  /** Deck width, parapet to parapet (metres). */
  width: number;
  /** Index into RoadFile.names, or -1. */
  name: number;
  xs: Float64Array;
  zs: Float64Array;
  ys: Float64Array;
  cum: Float64Array;
  length: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  /** The structure this deck belongs to (decks that touch on one level, e.g. an interchange whose
   *  ramps join on the bridge; -1 alone): the same id on every deck of it, in every road file. */
  group: number;
  /** Edge stretches lying on another deck of the structure, which have no kerb, railing or parapet:
   *  side (1 left, -1 right of the direction of travel), from, to (metres along the deck) each. */
  open: number[];
  /** Ends lying on another deck of the structure (no abutment): bit 1 start, bit 2 end. */
  inner: number;
}

/** Whether the deck's edge on `side` (1 left, -1 right) at arc length s lies on another deck. */
export function edgeOpen(b: Bridge, side: number, s: number): boolean {
  const o = b.open;
  for (let i = 0; i < o.length; i += 3) if (o[i] === side && s >= o[i + 1] && s <= o[i + 2]) return true;
  return false;
}

export const BRIDGE_KINDS = ['girder', 'slab', 'arch', 'suspension', 'truss'];
export const BRIDGE_MATERIALS = ['concrete', 'steel', 'timber'];

export interface RoadFile {
  names: string[];
  roads: RoadLine[];
  bridges: Bridge[];
  /** Retaining walls (walls.ts). */
  walls: Wall[];
}

export interface RawRoadFile {
  names: string[];
  roads: { id: number; c: number; n: number; p: number[] }[];
  /** Bridge spans: road id, kind, material, width (dm), name, deck points as delta-coded x, z
   *  (decimetres) and height (centimetres); the structure id, open edge stretches (side, from, to
   *  in decimetres from the deck's start) and inner ends (bit 1 start, bit 2 end). */
  bridges?: { r: number; k: number; m: number; w: number; n: number; p: number[]; g?: number; o?: number[]; e?: number }[];
  /** Retaining walls (walls.ts RawWall). */
  walls?: RawWall[];
}

// Replace each corner with a tangent circular arc. Work on whole lines so overlapping
// roots, tile workers and the driving surface all get identical geometry and dash phase.
function roundBends(points: number[]) {
  const bends = config.roads.bends;
  const xs: number[] = [];
  const zs: number[] = [];
  function add(x: number, z: number) {
    if (xs.length && Math.hypot(x - xs[xs.length - 1], z - zs[zs.length - 1]) < 1e-7) return;
    xs.push(x);
    zs.push(z);
  }
  add(points[0], points[1]);
  for (let i = 2; i < points.length - 2; i += 2) {
    const x = points[i], z = points[i + 1];
    const ax = x - points[i - 2], az = z - points[i - 1];
    const bx = points[i + 2] - x, bz = points[i + 3] - z;
    const turn = Math.atan2(ax * bz - az * bx, ax * bx + az * bz);
    const angle = Math.abs(turn);
    const incoming = Math.hypot(ax, az);
    // Half-leg trims cannot overlap. The original vertex is trim*tan(angle/4)
    // from the arc midpoint. Leave negligible kinks and reversals alone.
    const factor = Math.tan(angle / 4);
    const trim = Math.min(incoming / 2, Math.hypot(bx, bz) / 2, bends.maxTrim, bends.maxOffset / factor);
    if (trim * factor <= bends.chordError || Math.PI - angle < 1e-6) {
      add(x, z);
      continue;
    }
    const radius = trim / Math.tan(angle / 2);
    const step = Math.min(bends.maxStepDegrees * Math.PI / 180,
      2 * Math.acos(Math.max(0, 1 - bends.chordError / radius)));
    const count = Math.ceil(angle / step);
    const ux = ax / incoming, uz = az / incoming;
    for (let j = 0; j <= count; j++) {
      const t = angle * j / count;
      const forward = radius * Math.sin(t) - trim;
      const side = Math.sign(turn) * radius * (1 - Math.cos(t));
      add(x + ux * forward - uz * side, z + uz * forward + ux * side);
    }
  }
  add(points[points.length - 2], points[points.length - 1]);
  return { xs: new Float64Array(xs), zs: new Float64Array(zs) };
}

export function parseRoadFile(raw: RawRoadFile): RoadFile {
  const roads: RoadLine[] = [];
  for (const r of raw.roads) {
    const points: number[] = [];
    let x = 0, z = 0;
    for (let i = 0; i < r.p.length; i += 2) {
      x += r.p[i];
      z += r.p[i + 1];
      if (!i || r.p[i] || r.p[i + 1]) points.push(x / 10, z / 10);
    }
    if (points.length < 4) continue;
    const { xs, zs } = roundBends(points);
    const n = xs.length;
    if (n < 2) continue;
    const cum = new Float64Array(n);
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (let k = 0; k < n; k++) {
      if (k > 0) cum[k] = cum[k - 1] + Math.hypot(xs[k] - xs[k - 1], zs[k] - zs[k - 1]);
      minX = Math.min(minX, xs[k]);
      maxX = Math.max(maxX, xs[k]);
      minZ = Math.min(minZ, zs[k]);
      maxZ = Math.max(maxZ, zs[k]);
    }
    const name = r.n >= 0 ? raw.names[r.n] : undefined;
    roads.push({ id: r.id, cls: r.c, name: r.n, xs, zs, cum, length: cum[n - 1], minX, minZ, maxX, maxZ, age: name ? roadAge(nameHash(name)) : roadAge(r.id) });
  }
  const kept = dropCovered(roads);
  return { names: raw.names, roads: kept, bridges: parseBridges(raw.bridges ?? [], kept), walls: parseWalls(raw.walls ?? []) };
}

/** Roads up to this long (metres) that lie wholly on another road's carriageway are dropped. */
const STUB_LENGTH = 80;

/**
 * Leaves out short roads lying wholly on the carriageway of a road at least as major (every point
 * 0.3 m or more inside its driven half width `drivenHalf`): fragments of one source's street left
 * inside the other source's junction, which would draw kerbs and markings across it. Roads on a
 * bridge deck stay. For drawing (the tile worker); deterministic for a given file.
 */
export function dropInside(file: RoadFile, drivenHalf: number[]): void {
  const cell = 32;
  const hash = new Map<number, number[]>();
  const key = (cx: number, cz: number) => (cx + 0x8000) * 0x10000 + (cz + 0x8000);
  const roads = file.roads;
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    for (let k = 0; k + 1 < road.xs.length; k++) {
      const cx0 = Math.floor(Math.min(road.xs[k], road.xs[k + 1]) / cell), cx1 = Math.floor(Math.max(road.xs[k], road.xs[k + 1]) / cell);
      const cz0 = Math.floor(Math.min(road.zs[k], road.zs[k + 1]) / cell), cz1 = Math.floor(Math.max(road.zs[k], road.zs[k + 1]) / cell);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const kk = key(cx, cz);
          let list = hash.get(kk);
          if (!list) hash.set(kk, (list = []));
          list.push(r, k);
        }
      }
    }
  }
  const dropped = new Uint8Array(roads.length);
  const inside = (x: number, z: number, self: number) => {
    const list = hash.get(key(Math.floor(x / cell), Math.floor(z / cell)));
    if (!list) return false;
    const own = roads[self];
    for (let i = 0; i < list.length; i += 2) {
      const q = list[i];
      if (q === self || dropped[q]) continue;
      const road = roads[q];
      if (road.cls > own.cls || (road.cls === own.cls && road.length <= own.length)) continue;
      const k = list[i + 1];
      const ax = road.xs[k], az = road.zs[k], dx = road.xs[k + 1] - ax, dz = road.zs[k + 1] - az;
      const l2 = dx * dx + dz * dz;
      const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
      if (spanAt(road, road.cum[k] + Math.sqrt(l2) * t, 1)) continue;
      if (Math.hypot(x - ax - dx * t, z - az - dz * t) < (drivenHalf[road.cls] ?? 0) - 0.3) return true;
    }
    return false;
  };
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    if (road.length > STUB_LENGTH || road.spans) continue;
    let all = true;
    const n = Math.max(1, Math.ceil(road.length / 2));
    for (let j = 0; j <= n && all; j++) {
      const [x, z] = pointAt(road, (road.length * j) / n);
      all = inside(x, z, r);
    }
    if (all) dropped[r] = 1;
  }
  if (dropped.some((d) => d)) file.roads = roads.filter((_, r) => !dropped[r]);
  trimMerges(file.roads, drivenHalf);
}

/** Roads at least this wide (driven half width, metres) are divided: merging lines are trimmed. */
const MERGE_HALF = 6;
/** Cosine of the widest angle at which an ending road counts as merging. */
const MERGE_COS = Math.cos((35 * Math.PI) / 180);

/**
 * Ramps and slip roads drawn to a divided road's centreline (register lines meet there) are cut back
 * to 1 m inside its carriageway, so they neither cross its lanes nor run into its median barrier. Only
 * ends meeting the wide road at a shallow angle count: side roads at a crossing keep their line, and
 * with it the opening in the median. Roads with bridge spans, rings and roads running on from the wide
 * road's end are left alone.
 */
function trimMerges(roads: RoadLine[], drivenHalf: number[]): void {
  // Distance from (x, z) to a road's line; the unit direction of the nearest segment in nx, nz.
  let nx = 0, nz = 0, px = 0, pz = 0;
  const distTo = (road: RoadLine, x: number, z: number) => {
    let best = Infinity;
    for (let k = 0; k + 1 < road.xs.length; k++) {
      const ax = road.xs[k], az = road.zs[k], dx = road.xs[k + 1] - ax, dz = road.zs[k + 1] - az;
      const l2 = dx * dx + dz * dz;
      if (l2 <= 0) continue;
      const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2));
      const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
      if (d < best) {
        best = d;
        nx = dx / Math.sqrt(l2);
        nz = dz / Math.sqrt(l2);
        px = ax + dx * t;
        pz = az + dz * t;
      }
    }
    return best;
  };
  for (const own of roads) {
    if (own.spans || own.length < 12 || (drivenHalf[own.cls] ?? 0) >= MERGE_HALF) continue;
    const last = own.xs.length - 1;
    if (Math.hypot(own.xs[last] - own.xs[0], own.zs[last] - own.zs[0]) < 1) continue; // a ring
    let from = 0, to = own.length;
    for (let end = 0; end < 2; end++) {
      const s0 = end ? own.length : 0, dir = end ? -1 : 1;
      const [ex, ez] = pointAt(own, s0);
      const [ix, iz] = pointAt(own, s0 + dir * 8);
      const tl = Math.hypot(ex - ix, ez - iz);
      if (tl < 1) continue;
      for (const other of roads) {
        const half = drivenHalf[other.cls] ?? 0;
        if (other === own || half < MERGE_HALF) continue;
        if (ex < other.minX - half || ex > other.maxX + half || ez < other.minZ - half || ez > other.maxZ + half) continue;
        if (distTo(other, ex, ez) >= half - 1) continue;
        // Running on from the wide road's end (the road narrows): no merge.
        const oe = other.xs.length - 1;
        if (Math.min(Math.hypot(px - other.xs[0], pz - other.zs[0]), Math.hypot(px - other.xs[oe], pz - other.zs[oe])) < 2 * half) continue;
        if (Math.abs(((ex - ix) * nx + (ez - iz) * nz) / tl) < MERGE_COS) continue;
        // Walk in from the end until the line is no more than 1 m inside the carriageway.
        const limit = Math.min(60, own.length - 6);
        let s = 1;
        while (s < limit) {
          const [x, z] = pointAt(own, s0 + dir * s);
          if (distTo(other, x, z) >= half - 1) break;
          s += 1;
        }
        if (s >= limit) continue;
        if (end) to = Math.min(to, own.length - s);
        else from = Math.max(from, s);
        break;
      }
    }
    if (from > 0 || to < own.length) cutRoad(own, from, to);
  }
}

/** Shortens a road (in place) to the stretch from `from` to `to` metres along it. */
function cutRoad(road: RoadLine, from: number, to: number): void {
  const xs: number[] = [], zs: number[] = [];
  const [x0, z0] = pointAt(road, from);
  xs.push(x0);
  zs.push(z0);
  for (let k = 0; k < road.xs.length; k++) {
    if (road.cum[k] > from + 0.05 && road.cum[k] < to - 0.05) {
      xs.push(road.xs[k]);
      zs.push(road.zs[k]);
    }
  }
  const [x1, z1] = pointAt(road, to);
  xs.push(x1);
  zs.push(z1);
  const n = xs.length;
  const cum = new Float64Array(n);
  road.minX = road.maxX = xs[0];
  road.minZ = road.maxZ = zs[0];
  for (let k = 1; k < n; k++) {
    cum[k] = cum[k - 1] + Math.hypot(xs[k] - xs[k - 1], zs[k] - zs[k - 1]);
    road.minX = Math.min(road.minX, xs[k]);
    road.maxX = Math.max(road.maxX, xs[k]);
    road.minZ = Math.min(road.minZ, zs[k]);
    road.maxZ = Math.max(road.maxZ, zs[k]);
  }
  road.xs = Float64Array.from(xs);
  road.zs = Float64Array.from(zs);
  road.cum = cum;
  road.length = cum[n - 1];
}

/** A road this close (metres) along all of its length to another one is a copy of it. */
const COPY_DISTANCE = 1;

/**
 * Leaves out roads that are copies of others: every point (every 2 m) within COPY_DISTANCE of one
 * other road's centreline. The source data has such overlapping copies (Vegagerðin's register
 * splits some sections into nested features with the same start), and each would be drawn,
 * marked and given junctions of its own. Of a copy and its original the more major class stays,
 * then the longer line, then the lower id. Deterministic for a given file.
 */
function dropCovered(roads: RoadLine[]): RoadLine[] {
  const cell = 16;
  const hash = new Map<number, number[]>();
  const key = (cx: number, cz: number) => (cx + 0x8000) * 0x10000 + (cz + 0x8000);
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    for (let k = 0; k + 1 < road.xs.length; k++) {
      const cx0 = Math.floor((Math.min(road.xs[k], road.xs[k + 1]) - COPY_DISTANCE) / cell), cx1 = Math.floor((Math.max(road.xs[k], road.xs[k + 1]) + COPY_DISTANCE) / cell);
      const cz0 = Math.floor((Math.min(road.zs[k], road.zs[k + 1]) - COPY_DISTANCE) / cell), cz1 = Math.floor((Math.max(road.zs[k], road.zs[k + 1]) + COPY_DISTANCE) / cell);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const kk = key(cx, cz);
          let list = hash.get(kk);
          if (!list) hash.set(kk, (list = []));
          list.push(r, k);
        }
      }
    }
  }
  // Does road q come before road r (r is the copy to drop)?
  const before = (q: RoadLine, r: RoadLine) =>
    q.cls !== r.cls ? q.cls < r.cls : Math.abs(q.length - r.length) > 0.5 ? q.length > r.length : q.id < r.id;
  const dropped = new Uint8Array(roads.length);
  const near = (x: number, z: number, q: number) => {
    const list = hash.get(key(Math.floor(x / cell), Math.floor(z / cell)));
    if (!list) return false;
    const road = roads[q];
    for (let i = 0; i < list.length; i += 2) {
      if (list[i] !== q) continue;
      const k = list[i + 1];
      const ax = road.xs[k], az = road.zs[k], dx = road.xs[k + 1] - ax, dz = road.zs[k + 1] - az;
      const l2 = dx * dx + dz * dz;
      const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
      if (Math.hypot(x - ax - dx * t, z - az - dz * t) <= COPY_DISTANCE) return true;
    }
    return false;
  };
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    // Candidates: roads near the start that would win against this one.
    const list = hash.get(key(Math.floor(road.xs[0] / cell), Math.floor(road.zs[0] / cell)));
    if (!list) continue;
    const tried = new Set<number>();
    for (let i = 0; i < list.length && !dropped[r]; i += 2) {
      const q = list[i];
      if (q === r || dropped[q] || tried.has(q) || !before(roads[q], road)) continue;
      tried.add(q);
      let all = true;
      const n = Math.max(1, Math.ceil(road.length / 2));
      for (let j = 0; j <= n && all; j++) {
        const [x, z] = pointAt(road, (road.length * j) / n);
        all = near(x, z, q);
      }
      if (all) dropped[r] = 1;
    }
  }
  return roads.filter((_, r) => !dropped[r]);
}

/** Arc length of the point on road r nearest to (x, z), searching segments whose arc length lies
 *  within [lo, hi]. */
function project(r: RoadLine, x: number, z: number, lo: number, hi: number): number {
  let best = Infinity;
  let bestS = 0;
  for (let k = 0; k + 1 < r.xs.length; k++) {
    if (r.cum[k + 1] < lo || r.cum[k] > hi) continue;
    const ax = r.xs[k], az = r.zs[k], dx = r.xs[k + 1] - ax, dz = r.zs[k + 1] - az;
    const l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
    const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
    if (d < best) {
      best = d;
      bestS = r.cum[k] + (r.cum[k + 1] - r.cum[k]) * t;
    }
  }
  return bestS;
}

/** Spans on their roads (projected onto the rounded lines) and the bridges' deck centrelines. */
function parseBridges(raw: NonNullable<RawRoadFile['bridges']>, roads: RoadLine[]): Bridge[] {
  const byId = new Map<number, RoadLine>();
  for (const r of roads) byId.set(r.id, r);
  const out: Bridge[] = [];
  for (const b of raw) {
    const road = byId.get(b.r);
    if (!road || b.p.length < 6) continue;
    const ss: number[] = [];
    const ys: number[] = [];
    let x = 0, z = 0, y = 0;
    let prev = -1;
    for (let i = 0; i + 2 < b.p.length; i += 3) {
      x += b.p[i];
      z += b.p[i + 1];
      y += b.p[i + 2];
      const s = prev < 0 ? project(road, x / 10, z / 10, 0, road.length) : project(road, x / 10, z / 10, prev - 2, prev + 20);
      if (prev >= 0 && s <= prev + 1e-3) continue; // keep arc lengths increasing
      ss.push(s);
      ys.push(y / 100);
      prev = s;
    }
    if (ss.length < 2) continue;
    const span: RoadSpan = { s0: ss[0], s1: ss[ss.length - 1], ss, ys, half: b.w / 20 };
    (road.spans ??= []).push(span);
    // The deck centreline: the road line every 2 m (and at its vertices) between the span's ends.
    const dx: number[] = [], dz: number[] = [], dy: number[] = [];
    const n = Math.max(1, Math.ceil((span.s1 - span.s0) / 2));
    for (let j = 0; j <= n; j++) {
      const s = span.s0 + ((span.s1 - span.s0) * j) / n;
      const [px, pz] = pointAt(road, s);
      dx.push(px);
      dz.push(pz);
      dy.push(spanHeight(span, s));
    }
    const cum = new Float64Array(dx.length);
    for (let k = 1; k < dx.length; k++) cum[k] = cum[k - 1] + Math.hypot(dx[k] - dx[k - 1], dz[k] - dz[k - 1]);
    out.push({
      road, span, kind: b.k, material: b.m, width: b.w / 10, name: b.n,
      xs: new Float64Array(dx), zs: new Float64Array(dz), ys: new Float64Array(dy), cum, length: cum[cum.length - 1],
      minX: Math.min(...dx), minZ: Math.min(...dz), maxX: Math.max(...dx), maxZ: Math.max(...dz),
      group: b.g ?? -1, open: (b.o ?? []).map((v, i) => (i % 3 ? v / 10 : v)), inner: b.e ?? 0,
    });
  }
  for (const r of roads) r.spans?.sort((a, b) => a.s0 - b.s0);
  return out;
}

/** Deck height of a span at arc length s (clamped to its ends). */
export function spanHeight(span: RoadSpan, s: number): number {
  const ss = span.ss;
  if (s <= ss[0]) return span.ys[0];
  if (s >= ss[ss.length - 1]) return span.ys[ss.length - 1];
  let lo = 0, hi = ss.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ss[mid] <= s) lo = mid;
    else hi = mid;
  }
  return span.ys[lo] + ((span.ys[hi] - span.ys[lo]) * (s - ss[lo])) / (ss[hi] - ss[lo]);
}

/** Roads whose surfaces differ by more than this (metres) where they cross are on different levels. */
export const LEVEL_GAP = 2;

/** The deck height of road r at arc length s (within `margin` metres of a span's ends), or NaN
 *  where the road is on the ground. */
export function deckLevel(r: RoadLine, s: number, margin = 0): number {
  const sp = spanAt(r, s, margin);
  return sp ? spanHeight(sp, s) : NaN;
}

/** Whether two road surfaces (deckLevel: NaN on the ground) are on one level: both on the ground,
 *  or both on decks of about the same height (an interchange whose ramps join on the bridge). */
export function sameLevel(ya: number, yb: number): boolean {
  if (Number.isNaN(ya) || Number.isNaN(yb)) return Number.isNaN(ya) && Number.isNaN(yb);
  return Math.abs(ya - yb) <= LEVEL_GAP;
}

/** The span of road r at arc length s (within `margin` metres of its ends), or null. */
export function spanAt(r: RoadLine, s: number, margin = 0): RoadSpan | null {
  if (!r.spans) return null;
  for (const sp of r.spans) if (s >= sp.s0 - margin && s <= sp.s1 + margin) return sp;
  return null;
}

/** Sides of a junction on a road (left of its direction of travel, right, or a crossing). */
const LEFT = -1, RIGHT = 1, BOTH = 0;

/**
 * Finds where roads meet, so ribbons can stop their sidewalks and markings there (stored on the
 * roads: `joins`, `through`). `drivenHalf` = driven half width per class. Deterministic for a
 * given file (every tile worker finds the same junctions). Cases:
 * - a crossing: centrelines intersect away from both roads' ends → a junction on both, both sides;
 * - a T: a road's end lies on another road's carriageway away from its ends → a junction on that
 *   road, on the side the joining road comes from, and one on both sides of the joining road's
 *   end, as far as the other road's driven edge;
 * - ends meeting ends: straight on (under 30°) is the same street split into two ways (`through`,
 *   no junction); otherwise the other ends there get a junction on the joining road's side;
 * - a road joining at a shallow angle (under 30°: a T along the road, or ends side by side, as
 *   ramps merge and split off) gets no junction zone: the overlap mask opens the edges there.
 *   Its meeting point is still recorded for junctions.ts.
 * With `meets`, every meeting point is appended as x, z, road a, s on a, road b, s on b (indices
 * into `roads`) and 1 for ends running straight on (else 0), for junctions.ts.
 */
/** Width a merging or diverging lane tapers to at its end (driven half width, metres). */
const LANE_END = 0.3;

export function findJunctions(roads: RoadLine[], drivenHalf: number[], cell = 32, meets?: number[]): void {
  // A road (a ramp) joining or leaving a more major road, at least as wide, at a shallow angle
  // tapers to nothing there, like an acceleration or deceleration lane (unless the same road runs on).
  const laneEnd = (b: RoadLine, atEnd: boolean, a: RoadLine) => {
    if (b.cls <= a.cls || (a.name >= 0 && a.name === b.name) || (drivenHalf[b.cls] ?? 3) > (drivenHalf[a.cls] ?? 3) + 0.25) return;
    const e = atEnd ? 1 : 0;
    if (!b.onward![e]) b.onward![e] = LANE_END;
  };
  const hash = new Map<number, number[]>(); // cell → road index, segment index pairs
  const key = (cx: number, cz: number) => (cx + 0x8000) * 0x10000 + (cz + 0x8000);
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    road.joins = [];
    road.through = 0;
    road.onward = [0, 0];
    for (let k = 0; k + 1 < road.xs.length; k++) {
      const cx0 = Math.floor(Math.min(road.xs[k], road.xs[k + 1]) / cell), cx1 = Math.floor(Math.max(road.xs[k], road.xs[k + 1]) / cell);
      const cz0 = Math.floor(Math.min(road.zs[k], road.zs[k + 1]) / cell), cz1 = Math.floor(Math.max(road.zs[k], road.zs[k + 1]) / cell);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const kk = key(cx, cz);
          let list = hash.get(kk);
          if (!list) hash.set(kk, (list = []));
          list.push(r, k);
        }
      }
    }
  }
  const half = (r: RoadLine) => drivenHalf[r.cls] ?? 3;
  // Side of point (x, z) relative to road r at arc length s: left of its direction of travel or right.
  const sideAt = (r: RoadLine, s: number, x: number, z: number) => {
    const [px, pz, tx, tz] = pointAt(r, s);
    return (x - px) * tz - (z - pz) * tx > 0 ? LEFT : RIGHT; // left normal = (tz, -tx)
  };
  // 1. Crossings.
  const seen = new Set<number>();
  for (const [kk, list] of hash) {
    for (let i = 0; i < list.length; i += 2) {
      for (let j = i + 2; j < list.length; j += 2) {
        const ra = list[i], rb = list[j];
        if (ra === rb) continue;
        const a = roads[ra], b = roads[rb], ka = list[i + 1], kb = list[j + 1];
        const ax = a.xs[ka], az = a.zs[ka], adx = a.xs[ka + 1] - ax, adz = a.zs[ka + 1] - az;
        const bx = b.xs[kb], bz = b.zs[kb], bdx = b.xs[kb + 1] - bx, bdz = b.zs[kb + 1] - bz;
        const den = adx * bdz - adz * bdx;
        if (Math.abs(den) < 1e-9) continue;
        const t = ((bx - ax) * bdz - (bz - az) * bdx) / den;
        const u = ((bx - ax) * adz - (bz - az) * adx) / den;
        if (t < 0 || t > 1 || u < 0 || u > 1) continue;
        const x = ax + adx * t, z = az + adz * t;
        if (key(Math.floor(x / cell), Math.floor(z / cell)) !== kk) continue; // counted in its own cell only
        const sa = a.cum[ka] + (a.cum[ka + 1] - a.cum[ka]) * t, sb = b.cum[kb] + (b.cum[kb + 1] - b.cum[kb]) * u;
        const near = 1.5;
        if (sa < near || sa > a.length - near || sb < near || sb > b.length - near) continue; // ends: below
        if (!sameLevel(deckLevel(a, sa), deckLevel(b, sb))) continue; // one passes over the other on a bridge
        const pair = Math.min(ra, rb) * 1e6 + Math.max(ra, rb) + Math.round(sa) * 1e-3;
        if (seen.has(pair)) continue;
        seen.add(pair);
        a.joins!.push(sa, half(b), BOTH, b.cls);
        b.joins!.push(sb, half(a), BOTH, a.cls);
        meets?.push(x, z, ra, sa, rb, sb, 0);
      }
    }
  }
  // 2. Road ends: Ts, and ends meeting ends.
  for (let r = 0; r < roads.length; r++) {
    const b = roads[r];
    if (isRing(b)) continue; // no ends
    for (const atEnd of [false, true]) {
      const ex = atEnd ? b.xs[b.xs.length - 1] : b.xs[0], ez = atEnd ? b.zs[b.zs.length - 1] : b.zs[0];
      // A point a few metres into the joining road, to tell its side and direction.
      const into = Math.min(6, b.length / 2);
      const [qx, qz] = pointAt(b, atEnd ? b.length - into : into);
      const yb = deckLevel(b, atEnd ? b.length : 0, 0.5);
      const list = hash.get(key(Math.floor(ex / cell), Math.floor(ez / cell)));
      if (!list) continue;
      // The nearest point of every other road near this end.
      const best = new Map<number, [number, number]>(); // road → distance, s
      for (let i = 0; i < list.length; i += 2) {
        const ra = list[i];
        if (ra === r) continue;
        const a = roads[ra], k = list[i + 1];
        const sx = a.xs[k], sz = a.zs[k], dx = a.xs[k + 1] - sx, dz = a.zs[k + 1] - sz;
        const l2 = dx * dx + dz * dz;
        const t = l2 > 0 ? Math.min(1, Math.max(0, ((ex - sx) * dx + (ez - sz) * dz) / l2)) : 0;
        const d = Math.hypot(ex - sx - dx * t, ez - sz - dz * t);
        const prev = best.get(ra);
        if (!prev || d < prev[0]) best.set(ra, [d, a.cum[k] + (a.cum[k + 1] - a.cum[k]) * t]);
      }
      for (const [ra, [d, s]] of best) {
        const a = roads[ra];
        if (d > half(a) + 0.5) continue;
        // A ring's start is not an end: a road meeting it there is a T.
        const aEnd = isRing(a) ? 0 : s < 1.5 ? 1 : s > a.length - 1.5 ? 2 : 0;
        // A road ending on a deck meets only roads on that deck; one ending on the ground, only
        // roads on the ground (not a deck passing over it).
        if (!sameLevel(deckLevel(a, s, aEnd ? 0.5 : 0), yb)) continue;
        if (!aEnd) {
          // A T: an opening on a's side, and the joining road's own sidewalks stop at a's kerb. A
          // road joining at a shallow angle (a ramp merging or splitting off) gets no opening: the
          // overlap mask opens the edges where the two carriageways overlap.
          const [, , tax, taz] = pointAt(a, s);
          const ux = qx - ex, uz = qz - ez, ul = Math.hypot(ux, uz);
          const shallow = ul > 1e-6 && Math.abs((ux * tax + uz * taz) / ul) > Math.cos(Math.PI / 6);
          if (!shallow) a.joins!.push(s, half(b), sideAt(a, s, qx, qz), b.cls);
          if (!shallow && half(a) - d > 0.25) b.joins!.push(atEnd ? b.length : 0, half(a) - d, BOTH, a.cls);
          if (shallow) laneEnd(b, atEnd, a);
          if (meets) {
            const [px, pz] = pointAt(a, s);
            meets.push(px, pz, ra, s, r, atEnd ? b.length : 0, 0);
          }
          continue;
        }
        // Ends meet: straight on (a split way) or a corner.
        const [, , atx, atz] = pointAt(a, aEnd === 1 ? 0 : a.length);
        const [, , btx, btz] = pointAt(b, atEnd ? b.length : 0);
        // Directions leaving the meeting point along each road.
        const ox = aEnd === 1 ? atx : -atx, oz = aEnd === 1 ? atz : -atz;
        const px = atEnd ? -btx : btx, pz = atEnd ? -btz : btz;
        if (ox * px + oz * pz < -Math.cos(Math.PI / 6)) {
          b.through! |= atEnd ? 2 : 1;
          // The same road running on (same name): its width, for a taper; -1 where it splits.
          if (a.name >= 0 && a.name === b.name) {
            const cur = b.onward![atEnd ? 1 : 0];
            b.onward![atEnd ? 1 : 0] = cur && cur !== LANE_END ? -1 : half(a);
          }
          meets?.push(ex, ez, ra, aEnd === 1 ? 0 : a.length, r, atEnd ? b.length : 0, 1);
        } else {
          // Side by side from the meeting point (a merge or a split): no opening, as for a shallow T.
          if (ox * px + oz * pz < Math.cos(Math.PI / 6)) {
            a.joins!.push(aEnd === 1 ? 0 : a.length, half(b), sideAt(a, aEnd === 1 ? Math.min(1, a.length) : Math.max(0, a.length - 1), qx, qz), b.cls);
          } else laneEnd(b, atEnd, a);
          meets?.push(ex, ez, ra, aEnd === 1 ? 0 : a.length, r, atEnd ? b.length : 0, 0);
        }
      }
    }
  }
}

/** A closed road (a roundabout ring): its start and end are one point, not ends. */
export function isRing(r: RoadLine): boolean {
  return (r.ring ??= r.length > 20 && Math.hypot(r.xs[r.xs.length - 1] - r.xs[0], r.zs[r.zs.length - 1] - r.zs[0]) < 0.5);
}

/** Point and unit direction of road r at arc length s: [x, z, tx, tz]. */
export function pointAt(r: RoadLine, s: number): [number, number, number, number] {
  s = Math.min(r.length, Math.max(0, s));
  let lo = 0, hi = r.cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (r.cum[mid] <= s) lo = mid;
    else hi = mid;
  }
  const len = r.cum[hi] - r.cum[lo] || 1;
  const t = (s - r.cum[lo]) / len;
  const tx = (r.xs[hi] - r.xs[lo]) / len, tz = (r.zs[hi] - r.zs[lo]) / len;
  return [r.xs[lo] + (r.xs[hi] - r.xs[lo]) * t, r.zs[lo] + (r.zs[hi] - r.zs[lo]) * t, tx, tz];
}

/**
 * Per vertex at arc length s: how far (m, negative inside) s is from the nearest junction zone on
 * the left, on the right, and of a crossing; zones reach the joining road's driven half width
 * either side of the junction. Junctions with roads not drawn on this tile (`drawn` half width 0,
 * e.g. footpaths) do not count. 99 when there is none near.
 */
function junctionDistances(road: RoadLine, s: number, drawn: number[], out: number[], shapes?: Uint8Array): void {
  let l = 99, r = 99, c = 99;
  const j = road.joins;
  if (j) {
    for (let k = 0; k < j.length; k += 4) {
      if (!(drawn[j[k + 3]] > 0)) continue;
      if (shapes && inCut(road, j[k], shapes, 0.01)) continue; // the junction's shape draws it
      const d = Math.abs(s - j[k]) - j[k + 1];
      const side = j[k + 2];
      if (side !== RIGHT) l = Math.min(l, d);
      if (side !== LEFT) r = Math.min(r, d);
      if (side === BOTH) c = Math.min(c, d);
    }
  }
  out[0] = Math.min(l, 99);
  out[1] = Math.min(r, 99);
  out[2] = Math.min(c, 99);
}

/** Whether arc length s lies inside (within `margin` of) a cut of a junction drawn as a shape. */
export function inCut(road: RoadLine, s: number, shapes: Uint8Array, margin: number): boolean {
  const c = road.cuts;
  if (!c) return false;
  for (let k = 0; k < c.length; k += 3) {
    if (shapes[c[k + 2]] && s > c[k] - margin && s < c[k + 1] + margin) return true;
  }
  return false;
}

/** The wear age of a road (0–1), a hash of its id: the `join` attribute's fourth value. */
/** FNV-1a hash of a road name (so one named road gets one age in every root file). */
function nameHash(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193);
  return h | 0;
}

export function roadAge(id: number): number {
  let rh = Math.imul(id | 0, 0x9e3779b1);
  rh ^= rh >>> 15;
  rh = Math.imul(rh, 0x2c1b3c6d);
  return ((rh ^ (rh >>> 13)) >>> 0) / 4294967296;
}

/** Vertex and index lists of a road mesh being built (buildRoadMesh, junctions.ts). */
export interface RoadMeshOut {
  pos: number[];
  nrm: number[];
  att: number[];
  jn: number[];
  idx: number[];
}

/** Junction shapes on a tile (junctions.ts): which are drawn (by index), and what draws them. */
export interface RoadMeshJunctions {
  drawn: Uint8Array;
  emit: (out: RoadMeshOut) => void;
  /** Return what emit draws as RoadMeshArrays.shapes (no surveyed-marking attributes). */
  separate?: boolean;
}

/** Shapes drawn apart from the ribbons (surface polygons, lines, painted shapes): the same
 *  attributes but the surveyed markings, which only ribbons use. */
export interface RoadShapeArrays {
  positions: Float32Array;
  normals: Float32Array;
  road: Float32Array;
  join: Float32Array;
  indices: Uint16Array | Uint32Array;
}

export interface RoadMeshParams {
  tileCells: number;
  apron: number;
  cellSize: number;
  /** The tile's north-west corner relative to the grid origin (metres, x east, z south). */
  offsetX: number;
  offsetZ: number;
  /** Ribbon half width per class (driven half width plus the soft edge), metres; 0: not drawn. */
  halfWidths: number[];
  /** Height above the terrain surface per class (metres). */
  lifts: number[];
  /** Maximum distance between ribbon cross-sections (metres). */
  spacing: number;
  /** Driven half width per class (metres), for finding junctions. */
  drivenHalf: number[];
  /** Draw junction shapes on this tile (junctions.ts), and how they are built. */
  junctions?: JunctionOptions | null;
  /** Where a road runs straight on into a narrower one (a lane ends), it narrows to that road's
   *  width over this many metres (default 80). */
  taper?: number;
  /** Per class: drawn as surface polygons (surfaces.ts), so its ribbons only on bridge decks. */
  surfaced?: boolean[];
  /** The ground under surfaces and painted shapes (metres from the tile's corner), where it is
   *  not the terrain's (surfaces.ts surfaceGround: the surfaces' own heights). Set in the worker;
   *  null: the terrain's even where the surface files have heights. */
  ground?: ((x: number, z: number) => number) | null;
}

/**
 * Overlap with other roads, for ribbons (buildRoadMesh): how far grid point (x, z) lies beyond the
 * driven edge of another drawn road (negative inside its carriageway; 99: none near). `centre`
 * asks about a point on road's centreline: only roads at least as major count, and not roads
 * ending there. `level` is road's deck height there (NaN on the ground): only roads on that level
 * count (see furniture.ts RoadIndex.clearOf).
 */
export type RoadOverlap = (x: number, z: number, road: RoadLine, centre: boolean, level: number) => number;

/** An edge this far inside another carriageway opens (metres): touching roads do not. */
const OVERLAP_MARGIN = 0.4;

export interface RoadMeshArrays {
  positions: Float32Array;
  normals: Float32Array;
  /** Per vertex: across (signed metres from the centreline, + left), along (metres from the line's
   *  start), distance to the nearer line end (metres; ends running straight on into another road
   *  do not count), class index (+ 0.1 × how much narrower the driven half width is, see taperAt). */
  road: Float32Array;
  /** Per vertex: distance along the road to the nearest junction zone on the left, on the right
   *  and of a crossing (negative inside; 99: none near), and a hash of the road id (0–1). */
  join: Float32Array;
  /** Per vertex: surveyed markings (markings.ts MARK_VALUES, in two vec4s): centre pattern,
   *  centre offset, left and right edge patterns; -1 first where the road has none (the shader's
   *  own markings). */
  mark: Float32Array;
  /** ... and left and right edge offsets, left and right lane-line patterns. */
  mark2: Float32Array;
  indices: Uint16Array | Uint32Array;
  /** With junctions.separate: the shapes (the other arrays may then be empty). */
  shapes?: RoadShapeArrays;
}

/**
 * Builds the ribbons of `roads` lying on one tile, in tile-local coordinates (like the terrain
 * mesh). Minor classes come first so major roads are drawn over them at junctions (the material
 * is blended, so draw order decides). Returns null when no road crosses the tile.
 */
export function buildRoadMesh(roads: RoadLine[], h: Float32Array, p: RoadMeshParams, overlap?: RoadOverlap, junctions?: RoadMeshJunctions): RoadMeshArrays | null {
  const size = p.tileCells * p.cellSize;
  let maxHalf = 0;
  for (const w of p.halfWidths) maxHalf = Math.max(maxHalf, w);
  const x0 = p.offsetX - maxHalf;
  const z0 = p.offsetZ - maxHalf;
  const x1 = p.offsetX + size + maxHalf;
  const z1 = p.offsetZ + size + maxHalf;
  const order = roads
    .filter((r) => p.halfWidths[r.cls] > 0 && r.maxX >= x0 && r.minX <= x1 && r.maxZ >= z0 && r.minZ <= z1)
    .sort((a, b) => b.cls - a.cls || a.id - b.id);
  if (order.length === 0) return null;

  const pos: number[] = [];
  const nrm: number[] = [];
  const att: number[] = [];
  const jn: number[] = [];
  const mk: number[] = [];
  const mk2: number[] = [];
  const idx: number[] = [];
  // One run = a continuous piece of centreline inside the tile.
  const rx: number[] = [];
  const rz: number[] = [];
  const rs: number[] = [];
  const vertices: number[] = [];
  const ts: number[] = [];
  const cutTs: number[] = [];

  const shapes = junctions?.drawn;
  const flush = (road: RoadLine) => {
    if (rx.length >= 2) emitRun(road, rx, rz, rs, vertices, h, p, pos, nrm, att, jn, mk, mk2, idx, overlap, shapes);
    rx.length = rz.length = rs.length = vertices.length = 0;
  };

  for (const road of order) {
    const surfacedRoad = !!p.surfaced?.[road.cls];
    if (surfacedRoad && !road.spans) continue;
    for (let k = 0; k + 1 < road.xs.length; k++) {
      const ax = road.xs[k] - p.offsetX;
      const az = road.zs[k] - p.offsetZ;
      const dx = road.xs[k + 1] - road.xs[k];
      const dz = road.zs[k + 1] - road.zs[k];
      // Liang–Barsky clip of the segment to the tile square [0, size]².
      let t0 = 0;
      let t1 = 1;
      const edges = [-dx, ax, dx, size - ax, -dz, az, dz, size - az];
      for (let e = 0; e < 8 && t0 <= t1; e += 2) {
        const q = edges[e];
        const r = edges[e + 1];
        if (q === 0) {
          if (r < 0) t1 = -1;
        } else {
          const t = r / q;
          if (q < 0) t0 = Math.max(t0, t);
          else t1 = Math.min(t1, t);
        }
      }
      if (t0 > t1 || t1 - t0 < 1e-9) {
        flush(road);
        continue;
      }
      if (t0 > 0) flush(road); // entering the tile: start a new run
      const segLen = road.cum[k + 1] - road.cum[k];
      const steps = Math.max(1, Math.ceil(((t1 - t0) * segLen) / p.spacing));
      ts.length = 0;
      for (let s = rx.length > 0 ? 1 : 0; s <= steps; s++) ts.push(t0 + ((t1 - t0) * s) / steps);
      // The junction distances are V-shaped along the road: a vertex at each kink (a junction's
      // centre and the edges of its zone) keeps the interpolated distance exact.
      // Likewise the ends of bridge spans (deck and terrain meet) and of the taper to a narrow deck.
      const j = road.joins;
      const cuts = shapes ? road.cuts : undefined;
      const mb = road.markBreaks;
      if (((j && j.length > 0) || road.spans || cuts || mb) && segLen > 0) {
        const first = rx.length > 0 ? t0 + 1e-6 : t0;
        for (let q = 0; j && q < j.length; q += 4) {
          if (!(p.halfWidths[j[q + 3]] > 0)) continue;
          for (let e = -1; e <= 1; e++) {
            const t = (j[q] + e * j[q + 1] - road.cum[k]) / segLen;
            if (t > first && t < t1) ts.push(t);
          }
        }
        for (const sp of road.spans ?? []) {
          const taper = Math.max(0, p.halfWidths[road.cls] - deckHalf(sp)) / DECK_TAPER;
          for (const at of [sp.s0 - taper, sp.s0, sp.s1, sp.s1 + taper]) {
            const t = (at - road.cum[k]) / segLen;
            if (t > first && t < t1) ts.push(t);
          }
        }
        // Marking changes: a cross-section just before and just after, so the patterns switch
        // there instead of passing through other codes.
        for (let q = 0; mb && q < mb.length; q++) {
          for (let e = -1; e <= 1; e += 2) {
            const t = (mb[q] + e * 0.03 - road.cum[k]) / segLen;
            if (t > first && t < t1) ts.push(t);
          }
        }
        // Junction shapes: the ribbon ends exactly where the shape starts.
        cutTs.length = 0;
        for (let q = 0; cuts && q < cuts.length; q += 3) {
          if (!shapes![cuts[q + 2]]) continue;
          for (let e = 0; e < 2; e++) {
            const t = (cuts[q + e] - road.cum[k]) / segLen;
            if (t > first && t < t1) {
              ts.push(t);
              cutTs.push(t);
            }
          }
        }
        ts.sort((u, v) => u - v);
        const minStep = 0.05 / segLen;
        let w = 1;
        for (let r = 1; r < ts.length; r++) {
          if (ts[r] - ts[w - 1] >= minStep) ts[w++] = ts[r];
          // Of two points this close keep a cut's end (else the ribbon could stop a point short
          // of the shape), then the segment's end.
          else if (cutTs.includes(ts[r]) || (ts[r] === t1 && !cutTs.includes(ts[w - 1]))) ts[w - 1] = ts[r];
        }
        ts.length = w;
      }
      for (const t of ts) {
        const s = road.cum[k] + segLen * t;
        if (surfacedRoad && !onDeck(road, s)) {
          flush(road); // the surface polygons draw it
          continue;
        }
        if (cuts && inCut(road, s, shapes!, -1e-4)) {
          flush(road); // inside a junction shape
          continue;
        }
        rx.push(ax + dx * t);
        rz.push(az + dz * t);
        vertices.push(t === 0 ? k : t === 1 ? k + 1 : -1);
        rs.push(s);
      }
      if (t1 < 1) flush(road); // leaving the tile
    }
    flush(road);
  }
  let shapeArrays: RoadShapeArrays | undefined;
  if (junctions?.separate) {
    const o: RoadMeshOut = { pos: [], nrm: [], att: [], jn: [], idx: [] };
    junctions.emit(o);
    const n = o.pos.length / 3;
    if (o.idx.length) {
      shapeArrays = { positions: new Float32Array(o.pos), normals: new Float32Array(o.nrm), road: new Float32Array(o.att), join: new Float32Array(o.jn), indices: n > 65535 ? new Uint32Array(o.idx) : new Uint16Array(o.idx) };
    }
  } else junctions?.emit({ pos, nrm, att, jn, idx });
  if (idx.length === 0 && !shapeArrays) return null;
  const vertexCount = pos.length / 3;
  while (mk.length < vertexCount * 4) mk.push(-1, 0, 0, 0); // junction patches: no surveyed markings
  while (mk2.length < vertexCount * 4) mk2.push(0, 0, 0, 0);
  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    road: new Float32Array(att),
    join: new Float32Array(jn),
    mark: new Float32Array(mk),
    mark2: new Float32Array(mk2),
    indices: vertexCount > 65535 ? new Uint32Array(idx) : new Uint16Array(idx),
    shapes: shapeArrays,
  };
}

/** Whether arc length s of a road lies on one of its bridge decks. */
function onDeck(road: RoadLine, s: number): boolean {
  for (const sp of road.spans ?? []) if (s >= sp.s0 - 1e-3 && s <= sp.s1 + 1e-3) return true;
  return false;
}

/** Ribbon half width on a deck: between the kerbs (bridges.ts draws them 0.5 m wide). */
const KERB = 0.5;
/** Where a deck is narrower than the road, the ribbon narrows by this much per metre along it. */
const DECK_TAPER = 0.3;

function deckHalf(sp: RoadSpan): number {
  return Math.max(1, sp.half - KERB);
}

/**
 * How much narrower than its class the driven surface is at arc length s (metres, per side): near
 * an end running straight on into a narrower road it tapers to that road's width (a smoothstep over
 * `taper` metres, at most half the road), unless that end lies in a junction shape.
 */
function taperAt(road: RoadLine, s: number, hw: number, taper: number): number {
  const on = road.onward;
  if (!on) return 0;
  let d = 0;
  const len = Math.min(taper, 0.5 * road.length);
  for (let e = 0; e < 2; e++) {
    const nh = on[e];
    if (!(nh > 0) || nh > hw - 0.25) continue;
    const dist = e === 0 ? s : road.length - s;
    if (dist >= len) continue;
    const c = road.cuts;
    let cut = false;
    for (let k = 0; c && k < c.length && !cut; k += 3) cut = e === 0 ? c[k] < 1 : c[k + 1] > road.length - 1;
    if (cut) continue;
    const t = dist / len;
    d = Math.max(d, (hw - nh) * (1 - t * t * (3 - 2 * t)));
  }
  return Math.min(d, 4);
}

/** Ribbon half width at arc length s: the class's, narrowed onto and near decks. */
function ribbonHalf(road: RoadLine, s: number, W: number): number {
  let w = W;
  for (const sp of road.spans ?? []) {
    const inner = deckHalf(sp);
    if (inner >= W) continue;
    const d = Math.max(sp.s0 - s, s - sp.s1, 0);
    w = Math.min(w, inner + d * DECK_TAPER);
  }
  return w;
}

/** Barycentric (u, v) sample points inside a ribbon triangle (see emitRun): the midpoints of
 *  its long sides (along the road; the diagonal) and its centroid. */
const SAMPLES: [number, number][] = [[0.5, 0], [0.5, 0.5], [1 / 3, 1 / 3]];

function emitRun(
  road: RoadLine,
  xs: number[],
  zs: number[],
  ss: number[],
  vertices: number[],
  h: Float32Array,
  p: RoadMeshParams,
  pos: number[],
  nrm: number[],
  att: number[],
  jn: number[],
  mk: number[],
  mk2: number[],
  idx: number[],
  overlap?: RoadOverlap,
  shapes?: Uint8Array,
): void {
  const jd = [0, 0, 0];
  const md = [0, 0, 0, 0, 0, 0, 0, 0];
  const roadHash = road.age ?? roadAge(road.id);
  const W = p.halfWidths[road.cls];
  const lift = p.lifts[road.cls];
  const inv = 1 / p.cellSize;
  const e = p.cellSize * 0.5;
  const height = (x: number, z: number) => sampleGrid(h, p.tileCells, p.apron, x * inv, z * inv);
  const n = xs.length;
  const base = pos.length / 3;
  for (let i = 0; i < n; i++) {
    // At a source vertex use both unit directions, even when one lies outside
    // this tile. Otherwise unequal sample spacing skews the paint and opens seams.
    const k = vertices[i];
    let tx: number, tz: number;
    let miter = 1;
    if (k > 0 && k + 1 < road.xs.length) {
      const a = road.cum[k] - road.cum[k - 1];
      const b = road.cum[k + 1] - road.cum[k];
      const sx = (road.xs[k + 1] - road.xs[k]) / b;
      const sz = (road.zs[k + 1] - road.zs[k]) / b;
      tx = (road.xs[k] - road.xs[k - 1]) / a + sx;
      tz = (road.zs[k] - road.zs[k - 1]) / a + sz;
      const len = Math.hypot(tx, tz);
      tx = len > 1e-8 ? tx / len : sx;
      tz = len > 1e-8 ? tz / len : sz;
      miter = 1 / Math.max(0.5, tx * sx + tz * sz);
    } else {
      const j = Math.min(i, n - 2);
      const len = ss[j + 1] - ss[j];
      tx = (xs[j + 1] - xs[j]) / len;
      tz = (zs[j + 1] - zs[j]) / len;
    }
    // Left of the direction of travel (x east, z south: facing east, north = -z is left).
    const nx = tz;
    const nz = -tx;
    const through = road.through ?? 0;
    const endDist = Math.min(through & 1 ? 99 : ss[i], through & 2 ? 99 : road.length - ss[i]);
    junctionDistances(road, ss[i], p.halfWidths, jd, shapes);
    const span = spanAt(road, ss[i]);
    // Narrower near an end running on into a narrower road; the shader gets the amount in the
    // class attribute's fraction (metres / 10, under 0.5) and draws the edges and lanes to match.
    const narrow = taperAt(road, ss[i], p.drivenHalf[road.cls] ?? W, p.taper ?? 80);
    const Wi = (road.spans ? ribbonHalf(road, ss[i], W) : W) - narrow;
    if (overlap) {
      // Where this road's edge (or centre) lies on another road's carriageway on the same level (a
      // merge, a ramp splitting off, a dual carriageway, an overlapping copy, roads joining on a
      // bridge deck): open the edge and stop the centre markings there, as in a junction zone.
      const gx = xs[i] + p.offsetX, gz = zs[i] + p.offsetZ;
      const dh = p.drivenHalf[road.cls] ?? Wi;
      const level = span ? spanHeight(span, ss[i]) : NaN;
      jd[0] = Math.min(jd[0], overlap(gx + nx * dh, gz + nz * dh, road, false, level) + OVERLAP_MARGIN);
      jd[1] = Math.min(jd[1], overlap(gx - nx * dh, gz - nz * dh, road, false, level) + OVERLAP_MARGIN);
      jd[2] = Math.min(jd[2], overlap(gx, gz, road, true, level) + OVERLAP_MARGIN);
    }
    marksAt(road, ss[i], md);
    for (let c = 0; c < 3; c++) {
      const a = (c - 1) * Wi;
      let x = xs[i] + nx * a * miter;
      let z = zs[i] + nz * a * miter;
      // On the inside of a bend tighter than the half width (or at a spike in the data) an
      // edge would step backwards and fold the ribbon over: hold it at the previous position.
      if (i > 0) {
        const q = pos.length - 9; // same column, previous cross-section
        if ((x - pos[q]) * tx + (z - pos[q + 2]) * tz < 0) {
          x = pos[q];
          z = pos[q + 2];
        }
      }
      if (span) {
        // On a bridge: the deck's height, level across.
        pos.push(x, spanHeight(span, ss[i]) + lift, z);
        nrm.push(0, 1, 0);
      } else {
        pos.push(x, height(x, z) + lift, z);
        // Terrain normal by central differences, as smooth as the terrain mesh's own normals.
        const gx = (height(x + e, z) - height(x - e, z)) / (2 * e);
        const gz = (height(x, z + e) - height(x, z - e)) / (2 * e);
        const nl = Math.hypot(gx, 1, gz);
        nrm.push(-gx / nl, 1 / nl, -gz / nl);
      }
      att.push(a, ss[i], endDist, road.cls + 0.1 * narrow);
      jn.push(jd[0], jd[1], jd[2], roadHash);
      mk.push(md[0], md[1], md[2], md[3]);
      mk2.push(md[4], md[5], md[6], md[7]);
    }
  }
  // The terrain is piecewise flat on its own (coarser) triangles, so between the ribbon's vertices
  // it can rise above the ribbon where it creases, above all at junctions, where flattened road
  // corridors meet at different grades. Sample each triangle inside and raise its corners, each
  // by its share at the sample (least squares), until the ribbon clears the terrain by half the
  // lift there; at most maxRaise, so the car's tyres do not sink into a floating ribbon.
  const raise = new Float32Array(n * 3);
  const maxRaise = 0.015 * p.cellSize;
  for (let i = 0; i + 1 < n; i++) {
    for (let c = 0; c < 2; c++) {
      const r00 = i * 3 + c;
      // Triangles (00, 10, 01) and (11, 01, 10), as indexed below; corners as row offsets.
      for (let t = 0; t < 2; t++) {
        const ro = t === 0 ? r00 : r00 + 4, ru = t === 0 ? r00 + 3 : r00 + 1, rv = t === 0 ? r00 + 1 : r00 + 3;
        const o = (base + ro) * 3, du = (base + ru) * 3, dv = (base + rv) * 3;
        for (const [u, v] of SAMPLES) {
          const x = pos[o] + u * (pos[du] - pos[o]) + v * (pos[dv] - pos[o]);
          const z = pos[o + 2] + u * (pos[du + 2] - pos[o + 2]) + v * (pos[dv + 2] - pos[o + 2]);
          const y = pos[o + 1] + u * (pos[du + 1] - pos[o + 1]) + v * (pos[dv + 1] - pos[o + 1]);
          const need = height(x, z) + 0.5 * lift - y;
          if (need <= 0) continue;
          const w = 1 - u - v;
          const k = need / (w * w + u * u + v * v);
          raise[ro] = Math.max(raise[ro], k * w);
          raise[ru] = Math.max(raise[ru], k * u);
          raise[rv] = Math.max(raise[rv], k * v);
        }
      }
    }
  }
  for (let r = 0; r < n * 3; r++) pos[(base + r) * 3 + 1] += Math.min(raise[r], maxRaise);
  for (let i = 0; i + 1 < n; i++) {
    for (let c = 0; c < 2; c++) {
      const a = base + i * 3 + c; // (i, c)
      const b = a + 3; // (i+1, c)
      // Counter-clockwise seen from above (front faces up).
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
}
