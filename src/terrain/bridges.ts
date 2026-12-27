/**
 * Bridges: the deck lookup used by gameplay and furniture (BridgeIndex) and the bridge meshes
 * built in the tile worker with the road ribbons (emitBridges). Pure: no Three.js or DOM.
 *
 * The spans come with the road files (pipeline/demtiles/bridges.py, parsed in roads.ts): the
 * pipeline lowered the terrain under each deck, the ribbons follow the deck heights, and this
 * module draws the structure around them: deck slab with kerbs and railings, piers and abutments
 * down to the tile's own surface, and by kind an arch (under a concrete deck, over a steel one),
 * suspension towers with cables and hangers, or side trusses. Coarser tiles leave out the small
 * parts (`detail`).
 */
import { sampleGrid } from './heightGrid.ts';
import { clipLine, type Builder, type Samples } from './meshBuilder.ts';
import { BRIDGE_KINDS, BRIDGE_MATERIALS, edgeOpen, type Bridge, type RoadLine } from './roads.ts';

/** Kerb width and height on each deck edge (the ribbon stops at the kerb, see roads.ts). */
export const KERB_WIDTH = 0.5;
export const KERB_HEIGHT = 0.25;
/** Railing height above the deck (also the parapet colliders' height). */
export const RAILING_HEIGHT = 1.05;

/** Deck lookups by position (grid metres): which deck is here, and how high. */
export class BridgeIndex {
  /** Result of heightAt: the deck found (null if none). */
  bridge: Bridge | null = null;
  private readonly list: Bridge[] = [];
  private readonly keys = new Set<string>();
  private readonly hash = new Map<number, number[]>();
  private readonly cell: number;

  constructor(bridges: Bridge[] = [], cell = 32) {
    this.cell = cell;
    for (const b of bridges) this.add(b);
  }

  get count(): number {
    return this.list.length;
  }

  get bridges(): readonly Bridge[] {
    return this.list;
  }

  /** Adds a bridge (one already present, from another root's file, is skipped). */
  add(b: Bridge): void {
    const key = `${b.road.id}:${Math.round(b.span.s0)}`;
    if (this.keys.has(key)) return;
    this.keys.add(key);
    const i = this.list.length;
    this.list.push(b);
    const c = this.cell, r = b.width / 2 + 2;
    for (let k = 0; k + 1 < b.xs.length; k++) {
      const cx0 = Math.floor((Math.min(b.xs[k], b.xs[k + 1]) - r) / c), cx1 = Math.floor((Math.max(b.xs[k], b.xs[k + 1]) + r) / c);
      const cz0 = Math.floor((Math.min(b.zs[k], b.zs[k + 1]) - r) / c), cz1 = Math.floor((Math.max(b.zs[k], b.zs[k + 1]) + r) / c);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const key2 = (cx + 0x8000) * 0x10000 + (cz + 0x8000);
          let l = this.hash.get(key2);
          if (!l) this.hash.set(key2, (l = []));
          l.push(i, k);
        }
      }
    }
  }

  clear(): void {
    this.list.length = 0;
    this.keys.clear();
    this.hash.clear();
  }

  /**
   * Deck height (top of the deck, without the road's lift) at grid (x, z) if the point lies on a
   * deck: within its half width + `margin` of the centreline and between its ends. Where decks
   * overlap (interchanges), the one nearest `refY` wins (the highest by default). With `roadId`,
   * only that road's decks count. NaN if none.
   */
  heightAt(x: number, z: number, margin = 0, refY = Infinity, roadId = -1): number {
    this.bridge = null;
    const list = this.hash.get((Math.floor(x / this.cell) + 0x8000) * 0x10000 + (Math.floor(z / this.cell) + 0x8000));
    if (!list) return NaN;
    let best = NaN;
    // A cell's entries are grouped by bridge (see add): the nearest segment gives each bridge's
    // height, then the bridges are compared.
    let cur = -1, curD = Infinity, curY = NaN;
    for (let i = 0; i <= list.length; i += 2) {
      if (i === list.length || list[i] !== cur) {
        if (cur >= 0 && curD <= this.list[cur].width / 2 + margin
          && (Number.isNaN(best) || (refY === Infinity ? curY > best : Math.abs(curY - refY) < Math.abs(best - refY)))) {
          best = curY;
          this.bridge = this.list[cur];
        }
        if (i === list.length) break;
        cur = list[i];
        curD = Infinity;
      }
      const b = this.list[cur], k = list[i + 1];
      if (roadId >= 0 && b.road.id !== roadId) continue;
      const ax = b.xs[k], az = b.zs[k], dx = b.xs[k + 1] - ax, dz = b.zs[k + 1] - az;
      const l2 = dx * dx + dz * dz;
      if (l2 < 1e-12) continue;
      let t = ((x - ax) * dx + (z - az) * dz) / l2;
      // Beyond the abutments the road is on the ground.
      if ((k === 0 && t < 0) || (k + 2 === b.xs.length && t > 1)) continue;
      t = Math.min(1, Math.max(0, t));
      const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
      if (d < curD) {
        curD = d;
        curY = b.ys[k] + (b.ys[k + 1] - b.ys[k]) * t;
      }
    }
    return best;
  }
}

export interface BridgeParams {
  tileCells: number;
  apron: number;
  cellSize: number;
  /** The tile's north-west corner relative to the grid origin (metres). */
  offsetX: number;
  offsetZ: number;
  /** Small parts too: railing posts, mid rails, hangers (the base level). */
  detail: boolean;
  /** Linear RGB colours; `deck` the paved top between the kerbs (the road colour). */
  colours: { concrete: number[]; deck: number[]; steel: number[]; railing: number[]; timber: number[]; cable: number[] };
}

/** Where piers may not stand: on another road's carriageway (the roads' index and its query). */
export interface PierCheck {
  /** Whether grid (x, z) lies on a road other than `road`. */
  onRoad(x: number, z: number, road: RoadLine): boolean;
}

const KIND = (b: Bridge) => BRIDGE_KINDS[b.kind] ?? 'girder';
const MATERIAL = (b: Bridge) => BRIDGE_MATERIALS[b.material] ?? 'concrete';

/** Deck depth below the road surface (m). */
function deckDepth(b: Bridge): number {
  switch (KIND(b)) {
    case 'slab':
      return 0.6;
    case 'girder':
      return Math.min(2.4, Math.max(1.0, 0.8 + b.length / 45));
    case 'suspension':
      return 1.1;
    default:
      return 0.8;
  }
}

/** Pier spacing (m); 0: no piers between the ends. */
function pierSpacing(b: Bridge): number {
  if (MATERIAL(b) === 'timber') return 8;
  switch (KIND(b)) {
    case 'slab':
      return 14;
    case 'girder':
      return 32;
    case 'truss':
      return 45;
    default:
      return 0;
  }
}

/**
 * Draws the bridges crossing one tile into `out` (tile-local coordinates). `h` is the tile's
 * height grid (piers and abutments reach down to it).
 */
export function emitBridges(out: Builder, bridges: readonly Bridge[], h: Float32Array, p: BridgeParams, piers: PierCheck | null): void {
  const size = p.tileCells * p.cellSize;
  const inv = 1 / p.cellSize;
  const ground = (x: number, z: number) => sampleGrid(h, p.tileCells, p.apron, x * inv, z * inv);
  for (const b of bridges) {
    const reach = b.width / 2 + 40;
    if (b.maxX < p.offsetX - reach || b.minX > p.offsetX + size + reach || b.maxZ < p.offsetZ - reach || b.minZ > p.offsetZ + size + reach) continue;
    const pieces = clipLine(b.xs, b.zs, b.cum, size, p.offsetX, p.offsetZ, 2, (_x, _z, k, t) => b.ys[k] + (b.ys[k + 1] - b.ys[k]) * t);
    for (const q of pieces) emitDeck(out, b, q, p);
    emitSupports(out, b, size, ground, p, piers);
  }
}

/** Point, height and unit direction of the deck at arc length s (grid metres). */
function deckAt(b: Bridge, s: number): [number, number, number, number, number] {
  s = Math.min(b.length, Math.max(0, s));
  let k = 0;
  while (k + 2 < b.cum.length && b.cum[k + 1] < s) k++;
  const len = b.cum[k + 1] - b.cum[k] || 1;
  const t = Math.min(1, Math.max(0, (s - b.cum[k]) / len));
  return [
    b.xs[k] + (b.xs[k + 1] - b.xs[k]) * t,
    b.ys[k] + (b.ys[k + 1] - b.ys[k]) * t,
    b.zs[k] + (b.zs[k + 1] - b.zs[k]) * t,
    (b.xs[k + 1] - b.xs[k]) / len,
    (b.zs[k + 1] - b.zs[k]) / len,
  ];
}

/**
 * A band along the samples between two lines at lateral offsets o0 and o1 (metres towards the
 * left of the bridge's direction) and heights y0(i), y1(i), facing left·nl + up·nu.
 */
function band(out: Builder, q: Samples, o0: number, y0: (i: number) => number, o1: number, y1: (i: number) => number, nl: number, nu: number, c: readonly number[]): void {
  let pa = -1, pb = -1;
  for (let i = 0; i < q.x.length; i++) {
    const lx = q.tz[i], lz = -q.tx[i];
    const a = out.vertex(q.x[i] + lx * o0, y0(i), q.z[i] + lz * o0, lx * nl, nu, lz * nl, c, 0);
    const bb = out.vertex(q.x[i] + lx * o1, y1(i), q.z[i] + lz * o1, lx * nl, nu, lz * nl, c, 0);
    if (i > 0) out.quad(pa, a, bb, pb);
    pa = a;
    pb = bb;
  }
}

/**
 * The stretches of q along which the deck's edge on side sd is closed (not lying on another deck
 * of the structure, see Bridge.open), with samples added exactly where the open stretches start
 * and end.
 */
function closedRuns(q: Samples, b: Bridge, sd: number): Samples[] {
  const o = b.open;
  const n = q.s.length;
  const cuts: number[] = [];
  for (let i = 0; i < o.length; i += 3) {
    if (o[i] === sd && o[i + 2] > q.s[0] && o[i + 1] < q.s[n - 1]) cuts.push(o[i + 1], o[i + 2]);
  }
  if (!cuts.length) return [q];
  cuts.sort((a, c) => a - c);
  const r: Samples = { x: [], z: [], y: [], s: [], tx: [], tz: [] };
  const add = (i: number, t: number) => {
    const j = Math.min(n - 1, i + 1);
    r.x.push(q.x[i] + (q.x[j] - q.x[i]) * t);
    r.z.push(q.z[i] + (q.z[j] - q.z[i]) * t);
    r.y.push(q.y[i] + (q.y[j] - q.y[i]) * t);
    r.s.push(q.s[i] + (q.s[j] - q.s[i]) * t);
    r.tx.push(q.tx[i]);
    r.tz.push(q.tz[i]);
  };
  for (let i = 0; i < n; i++) {
    add(i, 0);
    if (i + 1 < n) {
      for (const c of cuts) if (c > q.s[i] && c < q.s[i + 1]) add(i, (c - q.s[i]) / (q.s[i + 1] - q.s[i]));
    }
  }
  const runs: Samples[] = [];
  let cur: Samples | null = null;
  const copy = (k: number, into: Samples) => {
    into.x.push(r.x[k]);
    into.z.push(r.z[k]);
    into.y.push(r.y[k]);
    into.s.push(r.s[k]);
    into.tx.push(r.tx[k]);
    into.tz.push(r.tz[k]);
  };
  for (let k = 0; k + 1 < r.s.length; k++) {
    if (edgeOpen(b, sd, (r.s[k] + r.s[k + 1]) / 2)) {
      cur = null;
      continue;
    }
    if (!cur) {
      cur = { x: [], z: [], y: [], s: [], tx: [], tz: [] };
      runs.push(cur);
      copy(k, cur);
    }
    copy(k + 1, cur);
  }
  return runs;
}

function emitDeck(out: Builder, b: Bridge, q: Samples, p: BridgeParams): void {
  const col = p.colours;
  const H = b.width / 2;
  const D = deckDepth(b);
  const mat = MATERIAL(b);
  const deckCol = mat === 'timber' ? col.timber : col.concrete;
  const sideCol = mat === 'steel' ? col.steel : deckCol;
  const railCol = mat === 'timber' ? col.timber : col.railing;
  const y = (dy: number) => (i: number) => q.y[i] + dy;
  // Deck top between the kerbs (just under the road ribbon), paved: where ribbons part on the
  // deck (a ramp leaving at a shallow angle) the gap reads as asphalt, not bare concrete.
  band(out, q, -(H - KERB_WIDTH), y(-0.01), H - KERB_WIDTH, y(-0.01), 0, 1, mat === 'timber' ? col.timber : col.deck);
  // Kerbs, outer faces and railings, except where the edge lies on another deck of the structure
  // (a ramp joining on the bridge): there the decks run into each other.
  for (const sd of [1, -1]) {
    for (const r of closedRuns(q, b, sd)) {
      const yr = (dy: number) => (i: number) => r.y[i] + dy;
      band(out, r, sd * (H - KERB_WIDTH), yr(KERB_HEIGHT), sd * H, yr(KERB_HEIGHT), 0, 1, col.concrete);
      band(out, r, sd * (H - KERB_WIDTH), yr(-0.01), sd * (H - KERB_WIDTH), yr(KERB_HEIGHT), -sd, 0, col.concrete);
      band(out, r, sd * H, yr(-D), sd * H, yr(KERB_HEIGHT), sd, 0, sideCol);
      // Railing: a top rail (and a mid rail on the base level) facing both ways.
      const o = sd * (H - 0.2);
      for (const [lo, hi] of p.detail ? [[RAILING_HEIGHT - 0.07, RAILING_HEIGHT], [0.6, 0.66]] : [[RAILING_HEIGHT - 0.08, RAILING_HEIGHT]]) {
        band(out, r, o, yr(lo), o, yr(hi), 1, 0, railCol);
        band(out, r, o, yr(lo), o, yr(hi), -1, 0, railCol);
      }
      band(out, r, o - 0.04, yr(RAILING_HEIGHT), o + 0.04, yr(RAILING_HEIGHT), 0, 1, railCol);
    }
  }
  band(out, q, -H, y(-D), H, y(-D), 0, -1, sideCol);
  // Railing posts every 2.5 m of the bridge's own length (so tiles agree).
  if (p.detail) {
    for (let i = 0; i + 1 < q.x.length; i++) {
      for (let s = Math.ceil(q.s[i] / 2.5) * 2.5; s < q.s[i + 1]; s += 2.5) {
        const t = (s - q.s[i]) / (q.s[i + 1] - q.s[i]);
        const x = q.x[i] + (q.x[i + 1] - q.x[i]) * t, z = q.z[i] + (q.z[i + 1] - q.z[i]) * t;
        const yy = q.y[i] + (q.y[i + 1] - q.y[i]) * t;
        for (const sd of [1, -1]) {
          if (edgeOpen(b, sd, s)) continue;
          const o = sd * (H - 0.2);
          out.box(x + q.tz[i] * o, z - q.tx[i] * o, yy + KERB_HEIGHT, yy + RAILING_HEIGHT, q.tx[i], q.tz[i], 0.05, 0.05, railCol, false);
        }
      }
    }
  }
  // The kind's own parts along the deck.
  const kind = KIND(b);
  const u = (i: number) => q.s[i] / b.length; // 0..1 along the bridge
  if (kind === 'arch') {
    const steel = mat === 'steel';
    const c = steel ? col.steel : col.concrete;
    if (steel) {
      // A through arch over the deck, on either side, with hangers.
      const rise = Math.min(25, Math.max(4, 0.16 * b.length));
      const top = (i: number) => q.y[i] + rise * 4 * u(i) * (1 - u(i));
      for (const sd of [1, -1]) archRib(out, q, sd * (H + 0.35), top, 0.7, c);
      if (p.detail) hangers(out, b, q, H + 0.35, (s) => rise * 4 * (s / b.length) * (1 - s / b.length), 4, col.cable);
    } else {
      // A deck arch under it, springing from below the ends.
      const rise = Math.min(14, 0.2 * b.length);
      const crown = (i: number) => q.y[i] - D - rise * (1 - 4 * u(i) * (1 - u(i)));
      for (const sd of [1, -1]) archRib(out, q, sd * Math.max(0.8, H - 1.2), crown, 1.0, c);
    }
  } else if (kind === 'suspension') {
    const tower = suspensionTower(b);
    const cable = (s: number) => {
      const t = (s - tower.s0) / (tower.s1 - tower.s0);
      return 1.2 + (tower.top - 1.2) * (2 * t - 1) * (2 * t - 1);
    };
    for (const sd of [1, -1]) {
      const o = sd * (H + 0.6);
      cableAlong(out, q, o, (i) => q.y[i] + cable(q.s[i]), 0.16, col.cable);
    }
    if (p.detail) hangers(out, b, q, H + 0.6, cable, 3, col.cable);
  } else if (kind === 'truss') {
    const c = mat === 'timber' ? col.timber : col.steel;
    for (const sd of [1, -1]) {
      const o = sd * (H + 0.15);
      band(out, q, o, y(3.8), o, y(4.2), 1, 0, c);
      band(out, q, o, y(3.8), o, y(4.2), -1, 0, c);
      band(out, q, o - 0.15, y(4.2), o + 0.15, y(4.2), 0, 1, c);
    }
    // Verticals and diagonals every 5 m.
    for (let i = 0; i + 1 < q.x.length; i++) {
      for (let s = Math.ceil(q.s[i] / 5) * 5; s < q.s[i + 1]; s += 5) {
        const [x0, y0, z0, tx, tz] = deckAt(b, s);
        const [x1, y1, z1] = deckAt(b, Math.min(b.length, s + 5));
        for (const sd of [1, -1]) {
          const o = sd * (H + 0.15);
          const lx = tz * o, lz = -tx * o;
          const ax = x0 + lx - p.offsetX, az = z0 + lz - p.offsetZ;
          out.beam(ax, y0 + KERB_HEIGHT, az, ax, y0 + 3.8, az, 0.18, c);
          if (s + 5 <= b.length) out.beam(ax, y0 + KERB_HEIGHT, az, x1 + lx - p.offsetX, y1 + 3.8, z1 + lz - p.offsetZ, 0.14, c);
        }
      }
    }
  }
}

/** A rib of `width` (lateral) along the samples at offset o with its top at top(i), 0.8 m deep. */
function archRib(out: Builder, q: Samples, o: number, top: (i: number) => number, width: number, c: readonly number[]): void {
  const w = width / 2;
  const bottom = (i: number) => top(i) - 0.8;
  band(out, q, o - w, bottom, o - w, top, -1, 0, c);
  band(out, q, o + w, bottom, o + w, top, 1, 0, c);
  band(out, q, o - w, top, o + w, top, 0, 1, c);
  band(out, q, o - w, bottom, o + w, bottom, 0, -1, c);
}

/** A cable along the samples at lateral offset o and height y(i): consecutive beams. */
function cableAlong(out: Builder, q: Samples, o: number, y: (i: number) => number, w: number, c: readonly number[]): void {
  for (let i = 0; i + 1 < q.x.length; i++) {
    const a = i, bq = i + 1;
    out.beam(q.x[a] + q.tz[a] * o, y(a), q.z[a] - q.tx[a] * o, q.x[bq] + q.tz[bq] * o, y(bq), q.z[bq] - q.tx[bq] * o, w, c);
  }
}

/** Vertical hangers every `spacing` m from the deck to `above(s)` metres over it, both sides. */
function hangers(out: Builder, b: Bridge, q: Samples, o: number, above: (s: number) => number, spacing: number, c: readonly number[]): void {
  for (let i = 0; i + 1 < q.x.length; i++) {
    for (let s = Math.ceil(q.s[i] / spacing) * spacing; s < q.s[i + 1]; s += spacing) {
      if (s < 2 || s > b.length - 2) continue;
      const t = (s - q.s[i]) / (q.s[i + 1] - q.s[i]);
      const x = q.x[i] + (q.x[i + 1] - q.x[i]) * t, z = q.z[i] + (q.z[i + 1] - q.z[i]) * t;
      const y = q.y[i] + (q.y[i + 1] - q.y[i]) * t;
      const a = above(s);
      if (a < 0.5) continue;
      for (const sd of [1, -1]) {
        const lx = q.tz[i] * sd * o, lz = -q.tx[i] * sd * o;
        out.beam(x + lx, y + KERB_HEIGHT, z + lz, x + lx, y + a, z + lz, 0.05, c);
      }
    }
  }
}

/** Suspension towers: arc lengths of the two towers and the cable's height above the deck at them. */
function suspensionTower(b: Bridge): { s0: number; s1: number; top: number } {
  const inset = Math.min(1.5, b.length / 10);
  return { s0: inset, s1: b.length - inset, top: Math.min(28, Math.max(8, 0.1 * b.length + 6)) };
}

/** Piers, abutments and towers: emitted by the tile that holds their foot. */
function emitSupports(out: Builder, b: Bridge, size: number, ground: (x: number, z: number) => number, p: BridgeParams, piers: PierCheck | null): void {
  const col = p.colours;
  const H = b.width / 2;
  const D = deckDepth(b);
  const mat = MATERIAL(b);
  const pierCol = mat === 'timber' ? col.timber : col.concrete;
  const inside = (x: number, z: number) => x >= 0 && x < size && z >= 0 && z < size;
  // Abutments: a wall across each end, under the deck down into the ground (not at an end lying on
  // another deck of the structure).
  for (const [s, f, bit] of [[0, 1, 1], [b.length, -1, 2]]) {
    if (b.inner & bit) continue;
    const [x, y, z, tx, tz] = deckAt(b, s);
    const lx = x - p.offsetX, lz = z - p.offsetZ;
    if (!inside(lx, lz)) continue;
    const ox = tz * H, oz = -tx * H;
    const g = Math.min(ground(lx + ox, lz + oz), ground(lx - ox, lz - oz), ground(lx, lz));
    if (y - D - g < 0.3) continue;
    out.face([lx + ox, g - 1, lz + oz, lx - ox, g - 1, lz - oz, lx - ox, y - D, lz - oz, lx + ox, y - D, lz + oz], tx * f, 0, tz * f, pierCol);
  }
  // Piers between the ends.
  const spacing = pierSpacing(b);
  const n = spacing > 0 ? Math.floor(b.length / spacing) : 0;
  for (let k = 1; k <= n; k++) {
    const s = (b.length * k) / (n + 1);
    const [x, y, z, tx, tz] = deckAt(b, s);
    const lx = x - p.offsetX, lz = z - p.offsetZ;
    if (!inside(lx, lz)) continue;
    const top = y - D;
    const g = ground(lx, lz);
    if (top - g < 1) continue;
    if (piers && piers.onRoad(x, z, b.road)) continue;
    if (H < 3.2 || mat === 'timber') {
      out.box(lx, lz, g - 1, top, tx, tz, mat === 'timber' ? 0.2 : 0.45, Math.max(0.3, H - 0.6), pierCol, false);
    } else {
      for (const sd of [1, -1]) {
        const o = sd * (H - 1.6);
        out.box(lx + tz * o, lz - tx * o, g - 1, top - 0.8, tx, tz, 0.5, 0.5, pierCol, false);
      }
      out.box(lx, lz, top - 0.9, top, tx, tz, 0.6, H - 0.6, pierCol, false);
    }
  }
  if (KIND(b) === 'suspension') {
    const t = suspensionTower(b);
    const towerCol = mat === 'steel' ? col.steel : col.concrete;
    for (const [s, f] of [[t.s0, -1], [t.s1, 1]]) {
      const [x, y, z, tx, tz] = deckAt(b, s);
      const lx = x - p.offsetX, lz = z - p.offsetZ;
      if (!inside(lx, lz)) continue;
      const top = y + t.top + 0.4;
      for (const sd of [1, -1]) {
        const o = sd * (H + 0.6);
        const fx = lx + tz * o, fz = lz - tx * o;
        out.box(fx, fz, Math.min(ground(fx, fz), y - D) - 1, top, tx, tz, 0.45, 0.45, towerCol, true);
        // Backstay: from the tower top down to an anchor on the ground beyond the end.
        const back = Math.max(8, 0.5 * t.top);
        out.beam(fx, top - 0.3, fz, fx + tx * f * back, y - 0.3, fz + tz * f * back, 0.16, col.cable);
      }
      out.box(lx, lz, top - 1.2, top - 0.2, tx, tz, 0.4, H + 1.05, towerCol, true);
      out.box(lx, lz, y - D - 0.8, y - D, tx, tz, 0.5, H + 1.05, towerCol, false);
    }
  }
}
