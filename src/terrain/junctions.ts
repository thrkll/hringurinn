/**
 * Junction shapes, after osm2streets' intersection polygons (A/B Street, Apache-2.0), on our own
 * road lines and class widths so that they meet the ribbons exactly.
 *
 * Where roads meet (findJunctions' meeting points, clustered), every road leaving the junction is
 * a *leg*. Legs are ordered by angle; between neighbours, the facing driven edges are intersected
 * and each leg is cut back to its furthest hit plus a rounded kerb (a fillet of `cornerRadius`).
 * The junction is then one polygon: the legs' cut ends (mouths) joined by the kerb lines between
 * them. Ribbons stop at the mouths (RoadLine.cuts) and the polygon is drawn as one plain patch of
 * the major road's surface, lying on the tile's own height-grid triangles, with the shoulder or
 * sidewalk of the corner drawn as a strip along each kerb line. So kerbs, sidewalks and markings
 * never cross another road, and overlapping ribbons do not stack up in junctions.
 *
 * Cases: legs closer than `mergeAngle` (a merge, a split) meet at a sharp nose; two carriageways
 * side by side are cut to the same place, with the median's end rounded between them (where one is
 * cut short, at its cut; no kerb if they touch); gaps wider than `openAngle` get no fillet: a
 * through road keeps its own edge on its far side, the outside of a bend is rounded, anything else
 * is a straight line. A leg is cut at most half way to the next junction along its road, so
 * neighbours meet there; junctions whose cuts still overlap are merged into one. A mouth is the
 * ribbon's own cross-section where it is cut (on a road vertex if one is within a few centimetres),
 * so ribbon and patch share their edge. Small loops where a corner folds over (a leg bending into
 * the junction or cut short) are cut off the outline. A cluster with a skipped class (tracks), with
 * fewer than two legs, or that loses a mouth that way is left to the ribbons.
 *
 * Pure (no Three.js or DOM): the tile worker and the Node tests use it. Deterministic for a file.
 */
import earcut from 'earcut';
import { sampleGrid } from './heightGrid.ts';
import { deckLevel, isRing, pointAt, roadAge, type RoadLine, type RoadMeshOut, type RoadMeshParams } from './roads.ts';

export interface JunctionOptions {
  /** Kerb radius of the corners between legs (metres). */
  cornerRadius: number;
  /** A leg is cut back at most this far from where it meets the junction (metres). */
  maxTrim: number;
  /** Neighbouring legs closer than this (degrees) meet at a sharp nose: merges, splits. */
  mergeAngle: number;
  /** Gaps between legs wider than this (degrees) get no rounded corner. */
  openAngle: number;
  /** Per class index: true for classes that never get a junction shape (tracks). */
  skip: boolean[];
}

/** A kerb line along a junction's outline, in the outline's order, and the class it borders. */
export interface Kerb {
  cls: number;
  /** Widest strip (metres): half the median on a median's nose. */
  width?: number;
  xs: number[];
  zs: number[];
}

export interface Junction {
  /** Outline (grid metres), not closed. */
  xs: number[];
  zs: number[];
  /** On a bridge deck (every road in it on one structure): the deck height at each outline point
   *  (metres above sea level); the patch takes its heights from these instead of the terrain. */
  ys?: number[];
  /** 1 when the outline's signed area in (x, z) is positive, else -1. */
  orient: number;
  kerbs: Kerb[];
  /** Every class of road taking part: the shape is drawn only where all of them are. */
  classes: number[];
  /** Surface: the class and wear age of the widest leg. */
  cls: number;
  age: number;
  /** Centre (grid metres): the origin of the patch's surface pattern. */
  cx: number;
  cz: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

interface Leg {
  r: number;
  road: RoadLine;
  /** Where the leg leaves the junction (arc length) and which way (+1 along the road, -1 back). */
  s0: number;
  dir: number;
  /** Road left beyond s0 (metres). */
  avail: number;
  h: number;
  /** Samples from BACK metres behind s0 (extrapolated) outwards: distance t, centre, left and
   *  right driven edges, looking outwards. */
  t: number[];
  cx: number[];
  cz: number[];
  lx: number[];
  lz: number[];
  rx: number[];
  rz: number[];
  angle: number;
  trim: number;
  /** Longest trim: half way to the next junction along the road. */
  cap: number;
}

/** Sample spacing along legs and kerb lines (metres). */
const STEP = 1.5;
/** Legs' edges are extended this far behind where they leave the junction (metres). */
const BACK = 8;
/** A meeting point this close to a road's end is at its end (metres). */
const END = 0.5;
/** Points per rounded corner. */
const ARC = 8;
/** Values per meeting point (findJunctions). */
const M = 7;
/** A median's nose is at most this deep (metres); a median narrower than MEDIAN_MIN gets none (the
 *  carriageways touch), one wider than NOSE_MEDIAN_MAX a straight line. */
const NOSE_DEPTH = 2;
const MEDIAN_MIN = 1;
const NOSE_MEDIAN_MAX = 12;
/** Junctions whose cuts overlap are merged when their centres are this close (metres). */
const MERGE_DISTANCE = 15;
/** On a bridge deck: the corner radius (metres; a wider fillet would reach past the decks' edges)
 *  and the patch's lift above the deck's ribbon level (metres; the patch is planar between its
 *  vertices, the deck may crest). */
const DECK_CORNER = 1;
const DECK_LIFT = 0.04;

/** Arc length on a closed road (roundabout ring) wrapped into [0, length). */
function wrap(road: RoadLine, s: number): number {
  return isRing(road) ? ((s % road.length) + road.length) % road.length : s;
}

/** pointAt, wrapping around closed roads. */
function at(road: RoadLine, s: number): [number, number, number, number] {
  return pointAt(road, wrap(road, s));
}

function makeLeg(road: RoadLine, r: number, s0: number, dir: number, avail: number, h: number, reach: number): Leg {
  const leg: Leg = { r, road, s0, dir, avail, h, t: [], cx: [], cz: [], lx: [], lz: [], rx: [], rz: [], angle: 0, trim: 0, cap: avail };
  const push = (x: number, z: number, dx: number, dz: number, t: number) => {
    // Left of the outward direction: (dz, -dx).
    leg.t.push(t);
    leg.cx.push(x);
    leg.cz.push(z);
    leg.lx.push(x + dz * h);
    leg.lz.push(z - dx * h);
    leg.rx.push(x - dz * h);
    leg.rz.push(z + dx * h);
  };
  const [ox, oz, tx, tz] = at(road, s0);
  push(ox - dir * tx * BACK, oz - dir * tz * BACK, dir * tx, dir * tz, -BACK);
  const end = Math.min(avail, reach);
  for (let t = 0; ; t = Math.min(end, t + STEP)) {
    const [x, z, dx, dz] = at(road, s0 + dir * t);
    push(x, z, dir * dx, dir * dz, t);
    if (t >= end) break;
  }
  return leg;
}

/** Arc length snapped onto a road vertex this close (metres), so that ribbon and shape meet. */
const SNAP = 0.06;

/** The interior vertex of a road at arc length s (within 1e-6 m), or -1. */
function vertexAt(road: RoadLine, s: number): number {
  const c = road.cum;
  let lo = 0, hi = c.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (c[mid] <= s) lo = mid;
    else hi = mid;
  }
  const k = s - c[lo] < c[hi] - s ? lo : hi;
  return k > 0 && k < c.length - 1 && Math.abs(c[k] - s) < SNAP ? k : -1;
}

/**
 * A leg's mouth corner (side 1 left, -1 right, looking outwards) where it is cut: the ribbon's
 * own cross-section there (roads.ts emitRun): the segment's normal, or at a vertex the mitred
 * bisector of both segments.
 */
function mouthPoint(leg: Leg, side: number): [number, number] {
  const road = leg.road;
  const s = wrap(road, leg.s0 + leg.dir * leg.trim);
  let [x, z, tx, tz] = at(road, s);
  let miter = 1;
  const k = vertexAt(road, s);
  if (k > 0) {
    const a = road.cum[k] - road.cum[k - 1], b = road.cum[k + 1] - road.cum[k];
    const sx = (road.xs[k + 1] - road.xs[k]) / b, sz = (road.zs[k + 1] - road.zs[k]) / b;
    tx = (road.xs[k] - road.xs[k - 1]) / a + sx;
    tz = (road.zs[k] - road.zs[k - 1]) / a + sz;
    const len = Math.hypot(tx, tz);
    tx = len > 1e-8 ? tx / len : sx;
    tz = len > 1e-8 ? tz / len : sz;
    miter = 1 / Math.max(0.5, tx * sx + tz * sz);
    x = road.xs[k];
    z = road.zs[k];
  }
  // Left looking outwards is the road's left (tz, -tx) going forwards, its right going back.
  const f = side * leg.dir * leg.h * miter;
  return [x + tz * f, z - tx * f];
}

/** A leg's centre (side 0), left (1) or right (-1) edge point at distance t (clamped). */
function legPoint(leg: Leg, t: number, side: number): [number, number] {
  const ts = leg.t;
  let k = 0;
  while (k + 2 < ts.length && ts[k + 1] < t) k++;
  const u = Math.max(0, Math.min(1, (t - ts[k]) / (ts[k + 1] - ts[k] || 1)));
  const xs = side > 0 ? leg.lx : side < 0 ? leg.rx : leg.cx;
  const zs = side > 0 ? leg.lz : side < 0 ? leg.rz : leg.cz;
  return [xs[k] + (xs[k + 1] - xs[k]) * u, zs[k] + (zs[k + 1] - zs[k]) * u];
}

/** Unit outward direction of a leg's edge at distance t. */
function legDir(leg: Leg, t: number): [number, number] {
  const ts = leg.t;
  let k = 0;
  while (k + 2 < ts.length && ts[k + 1] < t) k++;
  const dx = leg.cx[k + 1] - leg.cx[k], dz = leg.cz[k + 1] - leg.cz[k];
  const l = Math.hypot(dx, dz) || 1;
  return [dx / l, dz / l];
}

/**
 * The gap between leg a's right edge at ta and leg b's left edge at tb, across a: a median's
 * width; negative where they overlap or b is not on a's right at all (carriageways splitting off
 * one road).
 */
function sideGap(a: Leg, ta: number, b: Leg, tb: number): number {
  const [ax, az] = legPoint(a, ta, 0), [bx, bz] = legPoint(b, tb, 0), [dx, dz] = legDir(a, ta);
  return (bx - ax) * -dz + (bz - az) * dx - a.h - b.h;
}

/** First crossing (smallest ta + tb) of leg a's right edge with leg b's left edge: [ta, tb, x, z]. */
function edgeHit(a: Leg, b: Leg): [number, number, number, number] | null {
  let best: [number, number, number, number] | null = null;
  for (let i = 0; i + 1 < a.t.length; i++) {
    const ax = a.rx[i], az = a.rz[i], adx = a.rx[i + 1] - ax, adz = a.rz[i + 1] - az;
    for (let j = 0; j + 1 < b.t.length; j++) {
      const bx = b.lx[j], bz = b.lz[j], bdx = b.lx[j + 1] - bx, bdz = b.lz[j + 1] - bz;
      const den = adx * bdz - adz * bdx;
      if (Math.abs(den) < 1e-9) continue;
      const u = ((bx - ax) * bdz - (bz - az) * bdx) / den;
      const v = ((bx - ax) * adz - (bz - az) * adx) / den;
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      const ta = a.t[i] + (a.t[i + 1] - a.t[i]) * u, tb = b.t[j] + (b.t[j + 1] - b.t[j]) * v;
      if (!best || ta + tb < best[0] + best[1]) best = [ta, tb, ax + adx * u, az + adz * u];
    }
  }
  return best;
}

/** The first crossing of two non-adjacent edges of a closed polygon: edges i < j and the point. */
function crossing(xs: number[], zs: number[]): [number, number, number, number] | null {
  const n = xs.length;
  for (let i = 0; i < n; i++) {
    const i1 = (i + 1) % n;
    for (let j = i + 2; j < n; j++) {
      const j1 = (j + 1) % n;
      if (j1 === i) continue;
      const adx = xs[i1] - xs[i], adz = zs[i1] - zs[i], bdx = xs[j1] - xs[j], bdz = zs[j1] - zs[j];
      const den = adx * bdz - adz * bdx;
      if (Math.abs(den) < 1e-12) continue;
      const u = ((xs[j] - xs[i]) * bdz - (zs[j] - zs[i]) * bdx) / den;
      const v = ((xs[j] - xs[i]) * adz - (zs[j] - zs[i]) * adx) / den;
      if (u > 1e-6 && u < 1 - 1e-6 && v > 1e-6 && v < 1 - 1e-6) return [i, j, xs[i] + adx * u, zs[i] + adz * u];
    }
  }
  return null;
}

/** Twice the signed area of a closed polygon in (x, z). */
function signedArea(xs: number[], zs: number[]): number {
  let area = 0;
  for (let i = 0; i < xs.length; i++) {
    const k = (i + 1) % xs.length;
    area += xs[i] * zs[k] - xs[k] * zs[i];
  }
  return area;
}

interface Built {
  junction: Junction;
  /** Road index, cut start, cut end (may run past either end of a ring). */
  cuts: number[];
}

function buildOne(roads: RoadLine[], meets: number[], ms: number[], drivenHalf: number[], o: JunctionOptions, cap: (r: number, s0: number, dir: number) => number): Built | null {
  const half = (r: number) => drivenHalf[roads[r].cls] ?? 3;
  // Each road's stretch inside the junction.
  const spans = new Map<number, { lo: number; hi: number; ref: number }>();
  let cx = 0, cz = 0;
  for (const m of ms) {
    cx += meets[m * M];
    cz += meets[m * M + 1];
    for (let e = 0; e < 2; e++) {
      const r = meets[m * M + 2 + 2 * e], s = meets[m * M + 3 + 2 * e];
      const road = roads[r];
      let sp = spans.get(r);
      if (!sp) spans.set(r, (sp = { lo: s, hi: s, ref: s }));
      let v = s;
      if (isRing(road)) {
        let d = s - sp.ref;
        d -= Math.round(d / road.length) * road.length;
        v = sp.ref + d;
      }
      sp.lo = Math.min(sp.lo, v);
      sp.hi = Math.max(sp.hi, v);
    }
  }
  cx /= ms.length;
  cz /= ms.length;
  // A junction on a bridge (an interchange whose ramps meet on the deck): every road on a deck
  // through its stretch here.
  let deck = true;
  for (const [r, sp] of spans) {
    const road = roads[r];
    if (!Number.isFinite(deckLevel(road, wrap(road, sp.lo), 0.5)) || !Number.isFinite(deckLevel(road, wrap(road, sp.hi), 0.5))) deck = false;
  }
  const radius = deck ? Math.min(o.cornerRadius, DECK_CORNER) : o.cornerRadius;
  let hMax = 0;
  for (const r of spans.keys()) hMax = Math.max(hMax, half(r));
  const reach = o.maxTrim + 2;
  const legs: Leg[] = [];
  for (const [r, sp] of spans) {
    const road = roads[r], h = half(r);
    if (isRing(road)) {
      const avail = (road.length - (sp.hi - sp.lo)) / 2;
      if (avail < 2) return null;
      legs.push(makeLeg(road, r, sp.lo, -1, avail, h, reach), makeLeg(road, r, sp.hi, 1, avail, h, reach));
    } else {
      if (sp.lo > END) legs.push(makeLeg(road, r, sp.lo, -1, sp.lo, h, reach));
      if (sp.hi < road.length - END) legs.push(makeLeg(road, r, sp.hi, 1, road.length - sp.hi, h, reach));
    }
  }
  if (legs.length < 2 || legs.length > 8) return null;
  if (legs.length === 2 && legs[0].r === legs[1].r) return null;
  for (const leg of legs) leg.cap = Math.min(leg.avail, cap(leg.r, leg.s0, leg.dir));
  for (const leg of legs) {
    const [x, z] = legPoint(leg, Math.min(leg.avail, hMax + 3), 0);
    leg.angle = Math.atan2(z - cz, x - cx);
  }
  const merge = (o.mergeAngle * Math.PI) / 180, open = (o.openAngle * Math.PI) / 180;
  if (isMerge(legs, merge)) return null;
  legs.sort((a, b) => a.angle - b.angle || a.r - b.r || a.dir - b.dir);
  const n = legs.length;
  // Corners between leg i and leg i + 1: kind, distances along both, the hit, the fillet length.
  type Corner = { kind: 'fillet' | 'sharp' | 'road' | 'curve' | 'straight' | 'nose'; ta: number; tb: number; x: number; z: number; T: number };
  const corners: Corner[] = [];
  const need = new Float64Array(n);
  const clear = new Float64Array(n); // where each leg's edges clear its neighbours', fillets left out
  for (let i = 0; i < n; i++) {
    const a = legs[i], b = legs[(i + 1) % n];
    let gap = b.angle - a.angle;
    if (gap <= 1e-9) gap += 2 * Math.PI;
    const c: Corner = { kind: 'straight', ta: 0, tb: 0, x: 0, z: 0, T: 0 };
    corners.push(c);
    if (a.r === b.r && a.dir !== b.dir) {
      c.kind = 'road'; // a through road: its own edge on this side
      continue;
    }
    const hit = edgeHit(a, b);
    if (gap >= open) {
      // Wide: the outside of a bend is rounded (edges meet behind the legs' starts).
      if (hit && hit[0] <= 0.5 && hit[1] <= 0.5) Object.assign(c, { kind: 'curve', x: hit[2], z: hit[3] });
      continue;
    }
    if (!hit) {
      // Side by side (two carriageways of a divided road): the median ends in a rounded nose.
      const [a0x, a0z] = legPoint(a, 0, 0), [a1x, a1z] = legPoint(a, Math.min(a.avail, 10), 0);
      const [b0x, b0z] = legPoint(b, 0, 0), [b1x, b1z] = legPoint(b, Math.min(b.avail, 10), 0);
      const dax = a1x - a0x, daz = a1z - a0z, dbx = b1x - b0x, dbz = b1z - b0z;
      const cos = (dax * dbx + daz * dbz) / (Math.hypot(dax, daz) * Math.hypot(dbx, dbz) || 1);
      if (cos > Math.cos(merge)) c.kind = 'nose';
      continue;
    }
    const [ta, tb, x, z] = hit;
    if (ta > o.maxTrim || tb > o.maxTrim) {
      // A long merge: cut both at the limit; beyond it the ribbons overlap as before.
      need[i] = Math.max(need[i], o.maxTrim);
      need[(i + 1) % n] = Math.max(need[(i + 1) % n], o.maxTrim);
      continue;
    }
    clear[i] = Math.max(clear[i], ta);
    clear[(i + 1) % n] = Math.max(clear[(i + 1) % n], tb);
    let T = 0;
    if (gap >= merge) {
      const [ax, az] = legDir(a, ta), [bx, bz] = legDir(b, tb);
      const theta = Math.acos(Math.max(-1, Math.min(1, ax * bx + az * bz)));
      T = Math.max(0, Math.min(radius / Math.tan(Math.max(0.05, theta) / 2), o.maxTrim - Math.max(ta, tb)));
    }
    Object.assign(c, { kind: T > 0 ? 'fillet' : 'sharp', ta, tb, x, z, T });
    need[i] = Math.max(need[i], ta + T);
    need[(i + 1) % n] = Math.max(need[(i + 1) % n], tb + T);
  }
  // Noses: both carriageways cut to where the further one clears the junction plus the nose's
  // depth (half the median, at most NOSE_DEPTH), so the median's end lies square across them.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < n; i++) {
      if (corners[i].kind !== 'nose') continue;
      const a = legs[i], b = legs[(i + 1) % n], i1 = (i + 1) % n;
      const tip = Math.max(need[i] - corners[i].T, need[i1] - corners[i].T);
      const w = sideGap(a, tip, b, tip);
      if (w > NOSE_MEDIAN_MAX) {
        corners[i].kind = 'straight';
        continue;
      }
      corners[i].T = w >= MEDIAN_MIN ? Math.min(NOSE_DEPTH, w / 2) : 0;
      need[i] = need[i1] = tip + corners[i].T;
    }
  }
  for (let i = 0; i < n; i++) {
    const leg = legs[i];
    leg.trim = Math.max(0, Math.min(need[i], leg.cap));
    if (leg.cap - leg.trim < 0.1) leg.trim = leg.cap; // meet the next junction, no hairline between
    // Cut ends on a road vertex, not a hair beside it (the ribbon would end on the vertex).
    const s = wrap(leg.road, leg.s0 + leg.dir * leg.trim);
    const k = vertexAt(leg.road, s);
    if (k > 0) leg.trim = Math.max(0, leg.trim + leg.dir * (leg.road.cum[k] - s));
  }

  // Outline: each leg's mouth (left corner, right corner), then the corner to the next leg. Per
  // vertex, the kind of the edge leaving it: -1 for a mouth, else the corner (kerb) index.
  let xs: number[] = [], zs: number[] = [], ek: number[] = [];
  const kerbCls: number[] = [];
  const kerbWidth: number[] = [];
  const fixed: boolean[] = []; // mouth corners: kerb points never crowd them
  const add = (p: [number, number], kind: number, corner = false) => {
    const k = xs.length - 1;
    const d = k >= 0 ? Math.hypot(p[0] - xs[k], p[1] - zs[k]) : Infinity;
    if (d < 0.05 || (d < 0.25 && fixed[k] !== corner)) {
      // A kerb point this close to a mouth corner would give its strip a crooked end.
      if (corner) {
        xs[k] = p[0];
        zs[k] = p[1];
        fixed[k] = true;
      }
      if (corner || d < 0.05) ek[k] = kind;
      return;
    }
    xs.push(p[0]);
    zs.push(p[1]);
    ek.push(kind);
    fixed.push(corner);
  };
  // Edge points of leg l from t0 to t1 (exclusive of both ends), on side (1 left, -1 right).
  const along = (l: Leg, t0: number, t1: number, side: number, kind: number) => {
    const steps = Math.floor(Math.abs(t1 - t0) / STEP);
    for (let s = 1; s <= steps; s++) {
      const t = t0 + ((t1 - t0) * s) / (steps + 1);
      add(legPoint(l, t, side), kind);
    }
  };
  for (let i = 0; i < n; i++) {
    const a = legs[i], b = legs[(i + 1) % n], c = corners[i];
    add(mouthPoint(a, 1), -1, true);
    const ra = mouthPoint(a, -1);
    const minor = a.h < b.h || (a.h === b.h && a.road.cls > b.road.cls) ? a.road.cls : b.road.cls;
    kerbCls.push(c.kind === 'road' ? a.road.cls : minor);
    kerbWidth.push(Infinity);
    add(ra, i, true);
    // A leg cut short (the next junction is near) shortens the rounded corner on its side; a
    // corner beyond a mouth becomes a straight line.
    const Ta = Math.min(c.T, a.trim - c.ta), Tb = Math.min(c.T, b.trim - c.tb);
    // (A few centimetres short is the cut snapped onto a road vertex.)
    const filleted = (c.kind === 'fillet' || c.kind === 'sharp') && Ta > -0.1 && Tb > -0.1;
    // A median between legs side by side (a nose, or a corner whose fillet lies beyond a mouth cut
    // short): its end is rounded where the shorter leg is cut (or, if the median opens only beyond
    // that, where it opens), each leg's edge running to it.
    let tm = Math.min(a.trim, b.trim), wm = 0, depth = 0, rounded = false;
    if (!filleted && (c.kind === 'nose' || c.kind === 'fillet' || c.kind === 'sharp')) {
      const hi = Math.max(a.trim, b.trim);
      for (wm = sideGap(a, tm, b, tm); wm < MEDIAN_MIN && tm < hi; ) {
        tm = Math.min(hi, tm + 0.5);
        wm = sideGap(a, tm, b, tm);
      }
      const [ax, az] = legDir(a, tm), [bx, bz] = legDir(b, tm);
      if (ax * bx + az * bz > Math.cos(merge)) {
        rounded = wm >= MEDIAN_MIN && wm <= NOSE_MEDIAN_MAX;
        // In towards the junction, but not into the road crossing it nor where the median closes.
        depth = Math.max(0, Math.min(NOSE_DEPTH, wm / 2, tm - Math.max(clear[i], clear[(i + 1) % n])));
        while (depth > 0.05 && sideGap(a, tm - depth, b, tm - depth) < MEDIAN_MIN / 2) depth -= 0.25;
      }
    }
    let line = false; // the corner is a straight line from mouth to mouth
    if (filleted) {
      along(a, a.trim, c.ta + Ta, -1, i);
      const pa = legPoint(a, c.ta + Ta, -1), pb = legPoint(b, c.tb + Tb, 1);
      add(pa, i);
      if (c.kind === 'fillet') {
        for (let k = 1; k < ARC; k++) {
          const u = k / ARC, w0 = (1 - u) * (1 - u), w1 = 2 * u * (1 - u), w2 = u * u;
          add([w0 * pa[0] + w1 * c.x + w2 * pb[0], w0 * pa[1] + w1 * c.z + w2 * pb[1]], i);
        }
      }
      add(pb, i);
      along(b, c.tb + Tb, b.trim, 1, i);
    } else if (c.kind === 'road') {
      // The road's own edge between the two mouths, on the side facing this gap.
      const road = a.road, sigma = -a.dir;
      const s0 = a.s0 + a.dir * a.trim, s1 = b.s0 + b.dir * b.trim;
      const steps = Math.floor(Math.abs(s1 - s0) / STEP);
      for (let k = 1; k <= steps; k++) {
        const s = s0 + ((s1 - s0) * k) / (steps + 1);
        const [x, z, tx, tz] = at(road, s);
        add([x + sigma * tz * a.h, z - sigma * tx * a.h], i);
      }
    } else if (rounded) {
      // Along one leg's edge to the median's end, round it (in towards the junction by the depth
      // half way across), and along the other leg's edge to its mouth.
      along(a, a.trim, tm, -1, i);
      if (Math.abs(a.trim - tm) > 0.05) add(legPoint(a, tm, -1), i);
      for (let k = 1; k < ARC && depth > 0.05; k++) {
        const u = k / ARC, t = tm - depth * Math.sin(Math.PI * u);
        const pa = legPoint(a, t, -1), pb = legPoint(b, t, 1);
        add([pa[0] + (pb[0] - pa[0]) * u, pa[1] + (pb[1] - pa[1]) * u], i);
      }
      if (Math.abs(b.trim - tm) > 0.05) add(legPoint(b, tm, 1), i);
      along(b, tm, b.trim, 1, i);
    } else if (c.kind === 'curve') {
      const lb = mouthPoint(b, 1);
      for (let k = 1; k < ARC; k++) {
        const u = k / ARC, w0 = (1 - u) * (1 - u), w1 = 2 * u * (1 - u), w2 = u * u;
        add([w0 * ra[0] + w1 * c.x + w2 * lb[0], w0 * ra[1] + w1 * c.z + w2 * lb[1]], i);
      }
    } else {
      line = true;
    }
    // A median's nose gets a kerb no wider than half the median; a straight line between legs
    // side by side (carriageways that touch, overlap or split off one road) none.
    if (rounded) kerbWidth[i] = wm / 2;
    if (line && c.kind !== 'road') {
      const t = Math.max(a.trim, b.trim), [ax, az] = legDir(a, t), [bx, bz] = legDir(b, t);
      if (ax * bx + az * bz > 0 && sideGap(a, t, b, t) < MEDIAN_MIN) kerbCls[i] = -1;
    }
  }
  // The first leg's left corner closes the last corner: drop kerb points crowding it.
  while (xs.length > 1 && !fixed[xs.length - 1] && Math.hypot(xs[0] - xs[xs.length - 1], zs[0] - zs[zs.length - 1]) < 0.25) {
    xs.pop();
    zs.pop();
    ek.pop();
    fixed.pop();
  }
  // Small loops (a corner folded over, where legs are cut short or bend into the junction) are cut
  // off at the crossing; the shape fails if a mouth is lost.
  for (let round = 0; xs.length >= 3; round++) {
    const hit = crossing(xs, zs);
    if (!hit) break;
    if (round === 12) return null;
    const [i, j, px, pz] = hit;
    const ax = [px, ...xs.slice(i + 1, j + 1)], az = [pz, ...zs.slice(i + 1, j + 1)], ak = [ek[i], ...ek.slice(i + 1, j + 1)];
    const bx = [px, ...xs.slice(j + 1), ...xs.slice(0, i + 1)], bz = [pz, ...zs.slice(j + 1), ...zs.slice(0, i + 1)];
    const bk = [ek[j], ...ek.slice(j + 1), ...ek.slice(0, i + 1)];
    if (Math.abs(signedArea(ax, az)) > Math.abs(signedArea(bx, bz))) [xs, zs, ek] = [ax, az, ak];
    else [xs, zs, ek] = [bx, bz, bk];
  }
  if (xs.length < 3 || ek.filter((k) => k < 0).length !== n) return null;
  // Kerb lines: the runs of edges of one corner.
  const kerbs: Kerb[] = [];
  const N = xs.length, first = ek.indexOf(-1);
  for (let q = 1; q <= N; q++) {
    const v = (first + q) % N, id = ek[v];
    if (id < 0 || ek[(v + N - 1) % N] === id || kerbCls[id] < 0) continue;
    const kerb: Kerb = { cls: kerbCls[id], xs: [xs[v]], zs: [zs[v]] };
    if (kerbWidth[id] < Infinity) kerb.width = kerbWidth[id];
    for (let w = v; ek[w] === id; ) {
      w = (w + 1) % N;
      kerb.xs.push(xs[w]);
      kerb.zs.push(zs[w]);
    }
    kerbs.push(kerb);
  }
  const area = signedArea(xs, zs);
  if (Math.abs(area) < 8) return null;

  // Cuts: each road from its backward leg's mouth to its forward leg's mouth.
  const cuts: number[] = [];
  const classes = new Set<number>();
  for (const [r, sp] of spans) {
    const road = roads[r];
    classes.add(road.cls);
    let lo = isRing(road) ? sp.lo : 0, hi = isRing(road) ? sp.hi : road.length;
    for (const l of legs) {
      if (l.r !== r) continue;
      if (l.dir < 0) lo = l.s0 - l.trim;
      else hi = l.s0 + l.trim;
    }
    if (deck) {
      // The whole cut stretch on the deck, or the ribbons are left to it.
      if (!Number.isFinite(deckLevel(road, wrap(road, lo), 0.5)) || !Number.isFinite(deckLevel(road, wrap(road, hi), 0.5))) return null;
    } else {
      // A road on a deck and one on the ground: decks keep their own ribbon.
      for (const sp of road.spans ?? []) if (sp.s0 < hi + 1 && sp.s1 > lo - 1) return null;
    }
    cuts.push(r, lo, hi);
  }
  let ys: number[] | undefined;
  if (deck) {
    // Each outline point takes the deck height of the nearest road (its stretch here, sampled).
    ys = [];
    for (let v = 0; v < xs.length; v++) {
      let best = Infinity, y = NaN;
      for (let c = 0; c < cuts.length; c += 3) {
        const road = roads[cuts[c]];
        for (let s = cuts[c + 1] - 2; s <= cuts[c + 2] + 2; s += 0.5) {
          const q = at(road, s);
          const d = (q[0] - xs[v]) ** 2 + (q[1] - zs[v]) ** 2;
          if (d >= best) continue;
          const yl = deckLevel(road, wrap(road, s), 2);
          if (Number.isFinite(yl)) {
            best = d;
            y = yl;
          }
        }
      }
      if (!Number.isFinite(y)) return null;
      ys.push(y);
    }
    // The decks draw their own kerbs and parapets.
    kerbs.length = 0;
  }
  let major = legs[0];
  for (const l of legs) if (l.h > major.h || (l.h === major.h && l.road.cls < major.road.cls)) major = l;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < xs.length; i++) {
    minX = Math.min(minX, xs[i]);
    maxX = Math.max(maxX, xs[i]);
    minZ = Math.min(minZ, zs[i]);
    maxZ = Math.max(maxZ, zs[i]);
  }
  return {
    junction: { xs, zs, ...(ys ? { ys } : {}), orient: area > 0 ? 1 : -1, kerbs, classes: [...classes], cls: major.road.cls, age: major.road.age ?? roadAge(major.road.id), cx, cz, minX, minZ, maxX, maxZ },
    cuts,
  };
}

/**
 * Junction shapes for a root file's roads (after findJunctions, whose `meets` they cluster); sets
 * each road's `cuts`. Junctions whose cuts overlap along a road are merged and rebuilt.
 */
/** Driven half width of a leg where it meets the junction: a road ending there and tapering
 *  (roads.ts taperAt) has the narrower road's width. */
function legHalf(leg: Leg): number {
  const atEnd = leg.dir > 0 ? leg.s0 < 1 : leg.s0 > leg.road.length - 1;
  const nh = atEnd ? (leg.road.onward?.[leg.dir > 0 ? 0 : 1] ?? 0) : 0;
  return nh > 0 && nh <= leg.h - 0.25 ? nh : leg.h;
}

/**
 * A merge or a split, left to the ribbons (their overlap mask opens the edges between them, and a
 * carriageway gaining or losing a lane tapers): every leg in line (within `merge` of one axis),
 * with the same road running through (two legs on opposite sides with the same name, as wide
 * where they meet) and the others joining or leaving it at a shallow angle (ramps). A wide road
 * splitting into two carriageways keeps its shape.
 */
function isMerge(legs: Leg[], merge: number): boolean {
  const diff = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
  // Each leg's own outward direction over its first 10 m (a ramp leaving a carriageway's edge lies
  // off the junction's centre, so its angle seen from there says little).
  const dir = legs.map((l) => {
    const [x0, z0] = legPoint(l, 0, 0), [x1, z1] = legPoint(l, Math.min(10, l.avail), 0);
    return Math.atan2(z1 - z0, x1 - x0);
  });
  for (let i = 0; i < legs.length; i++) {
    for (let j = i + 1; j < legs.length; j++) {
      const a = legs[i], b = legs[j];
      if (a.road.name < 0 || a.road.name !== b.road.name || diff(dir[i], dir[j] + Math.PI) >= merge) continue;
      if (Math.abs(legHalf(a) - legHalf(b)) >= 0.3) continue;
      if (dir.every((d) => diff(d, dir[i]) < merge || diff(d, dir[j]) < merge)) return true;
    }
  }
  return false;
}

export function buildJunctions(roads: RoadLine[], meets: number[], drivenHalf: number[], o: JunctionOptions): Junction[] {
  for (const road of roads) road.cuts = undefined;
  const count = meets.length / M;
  const parent = new Int32Array(count);
  for (let i = 0; i < count; i++) parent[i] = i;
  const find = (i: number) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a: number, b: number) => {
    a = find(a);
    b = find(b);
    if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
  };
  const half = (r: number) => drivenHalf[roads[r].cls] ?? 3;
  const radius = new Float64Array(count);
  const skipped = new Uint8Array(count);
  const cell = 32;
  const hash = new Map<number, number[]>();
  const key = (cx: number, cz: number) => (cx + 0x8000) * 0x10000 + (cz + 0x8000);
  for (let m = 0; m < count; m++) {
    const ra = meets[m * M + 2], rb = meets[m * M + 4];
    radius[m] = Math.max(half(ra), half(rb));
    if (o.skip[roads[ra].cls] || o.skip[roads[rb].cls]) skipped[m] = 1;
    const k = key(Math.floor(meets[m * M] / cell), Math.floor(meets[m * M + 1] / cell));
    let list = hash.get(k);
    if (!list) hash.set(k, (list = []));
    list.push(m);
  }
  // Meeting points closer than their roads' half widths belong to one junction.
  for (let m = 0; m < count; m++) {
    const x = meets[m * M], z = meets[m * M + 1];
    const gx = Math.floor(x / cell), gz = Math.floor(z / cell);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const q of hash.get(key(gx + dx, gz + dz)) ?? []) {
          if (q <= m) continue;
          if (Math.hypot(meets[q * M] - x, meets[q * M + 1] - z) < radius[m] + radius[q] + 1) union(m, q);
        }
      }
    }
  }
  let built: Built[] = [];
  for (let round = 0; round < 4; round++) {
    const groups = new Map<number, number[]>();
    for (let m = 0; m < count; m++) {
      const g = find(m);
      let list = groups.get(g);
      if (!list) groups.set(g, (list = []));
      list.push(m);
    }
    // Where every road meets others, by group: a leg is cut at most half way to the next group.
    const along = new Map<number, number[]>(); // road → [s, group] pairs, sorted by s
    for (let m = 0; m < count; m++) {
      for (let e = 0; e < 2; e++) {
        const r = meets[m * M + 2 + 2 * e];
        let list = along.get(r);
        if (!list) along.set(r, (list = []));
        list.push(meets[m * M + 3 + 2 * e], find(m));
      }
    }
    for (const [r, list] of along) {
      const order = Array.from({ length: list.length / 2 }, (_, k) => k).sort((a, b) => list[a * 2] - list[b * 2]);
      along.set(r, order.flatMap((k) => [list[k * 2], list[k * 2 + 1]]));
    }
    let group = 0;
    // The nearest meeting point of another group along road r from s0 in direction dir.
    const cap = (r: number, s0: number, dir: number) => {
      const road = roads[r], ring = isRing(road);
      const list = along.get(r) ?? [];
      const n = list.length / 2;
      let lo = 0, hi = n; // first entry with s > s0
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid * 2] <= s0) lo = mid + 1;
        else hi = mid;
      }
      for (let q = 0, k = dir > 0 ? lo : lo - 1; q < n; q++, k += dir) {
        if (!ring && (k < 0 || k >= n)) break;
        const i = ((k % n) + n) % n;
        if (list[i * 2 + 1] === group) continue;
        let d = dir * (list[i * 2] - s0);
        if (ring) d = ((d % road.length) + road.length) % road.length;
        if (d > 0.01) return d / 2;
      }
      return Infinity;
    };
    built = [];
    const owner: number[] = []; // per built junction: a meeting point of its group
    const centre: number[] = [];
    for (const [g, ms] of groups) {
      if (ms.some((m) => skipped[m]) || ms.every((m) => meets[m * M + 6] === 1)) continue; // a skipped class; a split way
      group = g;
      const b = buildOne(roads, meets, ms, drivenHalf, o, cap);
      if (b) {
        built.push(b);
        owner.push(ms[0]);
        centre.push(b.junction.cx, b.junction.cz);
      }
    }
    // Overlapping cuts along a road: junctions close together are merged and built again; of
    // others, the second is left to the ribbons.
    const perRoad = new Map<number, number[]>();
    built.forEach((b, j) => {
      for (let k = 0; k < b.cuts.length; k += 3) {
        let list = perRoad.get(b.cuts[k]);
        if (!list) perRoad.set(b.cuts[k], (list = []));
        list.push(b.cuts[k + 1], b.cuts[k + 2], j);
      }
    });
    let merged = false;
    const drop = new Set<number>();
    for (const list of perRoad.values()) {
      for (let a = 0; a < list.length; a += 3) {
        for (let b = a + 3; b < list.length; b += 3) {
          const ja = list[a + 2], jb = list[b + 2];
          if (ja === jb || !(list[a] < list[b + 1] - 0.01 && list[b] < list[a + 1] - 0.01)) continue; // touching is fine
          if (round < 3 && Math.hypot(centre[ja * 2] - centre[jb * 2], centre[ja * 2 + 1] - centre[jb * 2 + 1]) < MERGE_DISTANCE) {
            if (find(owner[ja]) !== find(owner[jb])) {
              union(owner[ja], owner[jb]);
              merged = true;
            }
          } else {
            drop.add(Math.max(ja, jb));
          }
        }
      }
    }
    if (!merged) {
      built = built.filter((_, j) => !drop.has(j));
      break;
    }
  }
  const out: Junction[] = [];
  for (const b of built) {
    const j = out.length;
    out.push(b.junction);
    for (let k = 0; k < b.cuts.length; k += 3) {
      const road = roads[b.cuts[k]];
      const lo = b.cuts[k + 1], hi = b.cuts[k + 2], L = road.length;
      road.cuts ??= [];
      if (isRing(road) && (lo < 0 || hi > L)) {
        // Across a ring's start: two stretches.
        if (lo < 0) road.cuts.push(0, hi, j, L + lo, L, j);
        else road.cuts.push(lo, L, j, 0, hi - L, j);
      } else {
        road.cuts.push(Math.max(0, lo), Math.min(L, hi), j);
      }
    }
  }
  return out;
}

/** Which junctions a tile draws as shapes: all their classes drawn on it. */
export function junctionsDrawn(junctions: Junction[], halfWidths: number[]): Uint8Array {
  const drawn = new Uint8Array(junctions.length);
  junctions.forEach((j, k) => {
    drawn[k] = j.classes.every((c) => halfWidths[c] > 0) ? 1 : 0;
  });
  return drawn;
}

/** Keeps the points of a polygon (x, z pairs) with a·x + b·z ≤ c (Sutherland–Hodgman). */
export function clip(poly: number[], a: number, b: number, c: number): number[] {
  const out: number[] = [];
  const n = poly.length / 2;
  for (let i = 0; i < n; i++) {
    const x0 = poly[i * 2], z0 = poly[i * 2 + 1];
    const k = (i + 1) % n;
    const x1 = poly[k * 2], z1 = poly[k * 2 + 1];
    const d0 = a * x0 + b * z0 - c, d1 = a * x1 + b * z1 - c;
    if (d0 <= 0) out.push(x0, z0);
    if ((d0 < 0 && d1 > 0) || (d0 > 0 && d1 < 0)) {
      const t = d0 / (d0 - d1);
      out.push(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t);
    }
  }
  return out;
}

/**
 * Appends the drawn junction shapes on one tile (buildRoadMesh's `junctions.emit`): each patch
 * clipped to the tile's height-grid triangles (so it lies exactly on the drawn surface), and the
 * kerb strips owned by this tile (by segment midpoint). Patch vertices carry class + 64 (the road
 * material's patch mode) and plane coordinates from the junction's centre instead of across and
 * along.
 */
export function emitJunctions(junctions: Junction[], drawn: Uint8Array, h: Float32Array, p: RoadMeshParams, out: RoadMeshOut): void {
  const c = p.cellSize, T = p.tileCells, size = T * c;
  const inv = 1 / c;
  const e = c * 0.5;
  const height = (x: number, z: number) => sampleGrid(h, T, p.apron, x * inv, z * inv);
  // On a deck: the outline's heights, inverse-distance weighted (tile-local x, z).
  let deckYs: number[] | undefined, deckXs: number[] = [], deckZs: number[] = [];
  const deckHeight = (x: number, z: number) => {
    let sw = 0, sy = 0;
    for (let i = 0; i < deckXs.length; i++) {
      const d2 = (deckXs[i] - x) ** 2 + (deckZs[i] - z) ** 2;
      if (d2 < 1e-6) return deckYs![i];
      const w = 1 / d2;
      sw += w;
      sy += w * deckYs![i];
    }
    return sy / sw;
  };
  const vertex = (x: number, z: number, lift: number) => {
    if (deckYs) {
      out.pos.push(x, deckHeight(x, z) + lift + DECK_LIFT, z);
      out.nrm.push(0, 1, 0);
      return;
    }
    out.pos.push(x, height(x, z) + lift, z);
    const gx = (height(x + e, z) - height(x - e, z)) / (2 * e);
    const gz = (height(x, z + e) - height(x, z - e)) / (2 * e);
    const nl = Math.hypot(gx, 1, gz);
    out.nrm.push(-gx / nl, 1 / nl, -gz / nl);
  };
  // A triangle, wound counter-clockwise seen from above (front faces up, as the ribbons).
  const tri = (a: number, b: number, c: number) => {
    const P = out.pos;
    const ax = P[a * 3], az = P[a * 3 + 2];
    if ((P[b * 3 + 2] - az) * (P[c * 3] - ax) - (P[b * 3] - ax) * (P[c * 3 + 2] - az) >= 0) out.idx.push(a, b, c);
    else out.idx.push(a, c, b);
  };
  let maxHalf = 0;
  for (const w of p.halfWidths) maxHalf = Math.max(maxHalf, w);
  for (let k = 0; k < junctions.length; k++) {
    if (!drawn[k]) continue;
    const j = junctions[k];
    if (j.maxX < p.offsetX - maxHalf || j.minX > p.offsetX + size + maxHalf || j.maxZ < p.offsetZ - maxHalf || j.minZ > p.offsetZ + size + maxHalf) continue;
    const lift = p.lifts[j.cls] ?? 0.03;
    deckYs = j.ys;
    if (deckYs) {
      deckXs = j.xs.map((x) => x - p.offsetX);
      deckZs = j.zs.map((z) => z - p.offsetZ);
    }
    // The patch, cell by cell and triangle by triangle of the height grid.
    const poly: number[] = [];
    for (let i = 0; i < j.xs.length; i++) poly.push(j.xs[i] - p.offsetX, j.zs[i] - p.offsetZ);
    const i0 = Math.max(0, Math.floor((j.minX - p.offsetX) * inv)), i1 = Math.min(T - 1, Math.floor((j.maxX - p.offsetX) * inv));
    const k0 = Math.max(0, Math.floor((j.minZ - p.offsetZ) * inv)), k1 = Math.min(T - 1, Math.floor((j.maxZ - p.offsetZ) * inv));
    for (let gj = k0; gj <= k1; gj++) {
      for (let gi = i0; gi <= i1; gi++) {
        const X0 = gi * c, Z0 = gj * c;
        let sq = clip(poly, -1, 0, -X0);
        if (sq.length < 6) continue;
        sq = clip(sq, 1, 0, X0 + c);
        if (sq.length < 6) continue;
        sq = clip(sq, 0, -1, -Z0);
        if (sq.length < 6) continue;
        sq = clip(sq, 0, 1, Z0 + c);
        if (sq.length < 6) continue;
        // The cell's two triangles (as heightGrid.ts): x + z below and above the diagonal.
        for (const piece of [clip(sq, 1, 1, X0 + Z0 + c), clip(sq, -1, -1, -(X0 + Z0 + c))]) {
          if (piece.length < 6) continue;
          const tris = earcut(piece);
          if (tris.length === 0) continue;
          const base = out.pos.length / 3;
          for (let v = 0; v < piece.length; v += 2) {
            const x = piece[v], z = piece[v + 1];
            vertex(x, z, lift);
            out.att.push(x + p.offsetX - j.cx, z + p.offsetZ - j.cz, 99, j.cls + 64);
            out.jn.push(99, 99, 99, j.age);
          }
          for (let t = 0; t < tris.length; t += 3) tri(base + tris[t], base + tris[t + 1], base + tris[t + 2]);
        }
      }
    }
    // Kerb strips: the corner's shoulder or sidewalk, outwards from the outline.
    for (const kerb of j.kerbs) {
      const dh = p.drivenHalf[kerb.cls] ?? 3, W = p.halfWidths[kerb.cls] ?? 0;
      const width = Math.min(W - dh, kerb.width ?? Infinity);
      if (width <= 0.05) continue;
      const kl = p.lifts[kerb.cls] ?? lift;
      const n = kerb.xs.length;
      // Outward normals at each point, mitred so the strip keeps its width round the corner.
      const seg = (a: number): [number, number] => {
        const dx = kerb.xs[a + 1] - kerb.xs[a], dz = kerb.zs[a + 1] - kerb.zs[a];
        const l = Math.hypot(dx, dz) || 1;
        return [(j.orient * dz) / l, (-j.orient * dx) / l];
      };
      const nx: number[] = [], nz: number[] = [];
      for (let i = 0; i < n; i++) {
        if (i === 0 || i === n - 1) {
          const [x, z] = seg(i === 0 ? 0 : n - 2);
          nx.push(x);
          nz.push(z);
          continue;
        }
        const [ax, az] = seg(i - 1), [bx, bz] = seg(i);
        const l = Math.hypot(ax + bx, az + bz) || 1;
        const ux = (ax + bx) / l, uz = (az + bz) / l;
        const m = 1 / Math.max(0.5, ux * bx + uz * bz);
        nx.push(ux * m);
        nz.push(uz * m);
      }
      let s = 0;
      let run = -1; // index of the first vertex of the current run's previous point
      for (let i = 0; i + 1 < n; i++) {
        const ax = kerb.xs[i] - p.offsetX, az = kerb.zs[i] - p.offsetZ;
        const bx = kerb.xs[i + 1] - p.offsetX, bz = kerb.zs[i + 1] - p.offsetZ;
        const len = Math.hypot(bx - ax, bz - az);
        const mx = (ax + bx) / 2, mz = (az + bz) / 2;
        if (mx < 0 || mx >= size || mz < 0 || mz >= size) {
          run = -1;
          s += len;
          continue;
        }
        if (run < 0) {
          run = out.pos.length / 3;
          vertex(ax, az, kl);
          vertex(ax + nx[i] * width, az + nz[i] * width, kl);
          out.att.push(dh, s, 99, kerb.cls, W, s, 99, kerb.cls);
          out.jn.push(99, 99, 99, j.age, 99, 99, 99, j.age);
        }
        s += len;
        vertex(bx, bz, kl);
        vertex(bx + nx[i + 1] * width, bz + nz[i + 1] * width, kl);
        out.att.push(dh, s, 99, kerb.cls, W, s, 99, kerb.cls);
        out.jn.push(99, 99, 99, j.age, 99, 99, 99, j.age);
        const v = out.pos.length / 3 - 4;
        tri(v, v + 2, v + 1);
        tri(v + 1, v + 2, v + 3);
      }
    }
  }
}
