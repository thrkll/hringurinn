/**
 * Road furniture on a terrain tile: edge posts (vegstikur) along rural roads and guard rails
 * (Vegagerðin's register, pipeline/build_rails.py). Built in the tile worker together with the
 * road ribbons, from the tile's own height grid, so it stands on the drawn surface. Pure: no
 * Three.js or DOM (the worker, the Node tests and RailColliders use it).
 *
 * Edge posts stand every `postSpacing` metres along a road (counted from its start, so tiles
 * agree), on both sides beyond the shoulder, and not inside junction zones, near line ends, in
 * towns (man-made land cover well away on both sides), on water, on another road, or where a
 * guard rail runs. Their reflectors
 * (the `glow` attribute) shine back at the headlights (FurnitureMaterial).
 *
 * Guard rails are the surveyed lines, densified and pushed out to the road's driven edge plus a
 * clearance where they would stand on the carriageway (placeRails); the side facing the road
 * gets the rail face, the other the posts.
 */
import { sampleGrid } from './heightGrid.ts';
import type { RoadLine } from './roads.ts';

/** Rail kinds (pipeline/rails/vegagerdin.json `kinds`). */
export const RAIL_KINDS = ['beam', 'wire', 'pipe', 'concrete'];

export interface RailLine {
  id: number;
  /** Index into RAIL_KINDS (-1: unknown, drawn as a beam). */
  kind: number;
  /** Between carriageways: both sides face a road. */
  median: boolean;
  xs: number[];
  zs: number[];
  cum: number[];
  length: number;
  /** Side the road is on: 1 left of the rail's direction, -1 right, 0 both (median). */
  face: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

export interface RailFile {
  rails: RailLine[];
}

/** Parses a rail file (decimetres from the grid origin) into metres. */
export function parseRailFile(raw: { kinds: string[]; rails: number[][] }): RailFile {
  const rails: RailLine[] = [];
  for (const r of raw.rails) {
    const xs: number[] = [];
    const zs: number[] = [];
    for (let k = 3; k + 1 < r.length; k += 2) {
      xs.push(r[k] / 10);
      zs.push(r[k + 1] / 10);
    }
    if (xs.length < 2) continue;
    const line: RailLine = { id: r[0], kind: RAIL_KINDS.indexOf(raw.kinds[r[1]]), median: r[2] === 1, xs, zs, cum: [], length: 0, face: r[2] === 1 ? 0 : 1, minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
    measure(line);
    rails.push(line);
  }
  return { rails };
}

function measure(r: RailLine): void {
  r.cum = [0];
  r.minX = r.maxX = r.xs[0];
  r.minZ = r.maxZ = r.zs[0];
  for (let k = 1; k < r.xs.length; k++) {
    r.cum.push(r.cum[k - 1] + Math.hypot(r.xs[k] - r.xs[k - 1], r.zs[k] - r.zs[k - 1]));
    r.minX = Math.min(r.minX, r.xs[k]);
    r.maxX = Math.max(r.maxX, r.xs[k]);
    r.minZ = Math.min(r.minZ, r.zs[k]);
    r.maxZ = Math.max(r.maxZ, r.zs[k]);
  }
  r.length = r.cum[r.cum.length - 1];
}

/**
 * The road a point belongs to: fills out = [x, z, driven half width] of the closest centreline
 * point of the road whose driven edge is nearest. Returns false when there is none near.
 */
export type ClosestRoad = (x: number, z: number, out: number[]) => boolean;

/**
 * Densifies rails to `step` metres, pushes points that lie closer to a road's centreline than its
 * driven half width + `clearance` out to that distance (median rails stay put), and sets each
 * rail's face from the side most of its points see the road on. Coordinates as the roads'.
 */
export function placeRails(rails: RailLine[], closest: ClosestRoad, clearance: number, step = 3): void {
  const out = [0, 0, 0];
  for (const r of rails) {
    const xs: number[] = [];
    const zs: number[] = [];
    for (let k = 0; k + 1 < r.xs.length; k++) {
      const n = Math.max(1, Math.ceil((r.cum[k + 1] - r.cum[k]) / step));
      for (let j = 0; j < n; j++) {
        xs.push(r.xs[k] + ((r.xs[k + 1] - r.xs[k]) * j) / n);
        zs.push(r.zs[k] + ((r.zs[k + 1] - r.zs[k]) * j) / n);
      }
    }
    xs.push(r.xs[r.xs.length - 1]);
    zs.push(r.zs[r.zs.length - 1]);
    let votes = 0;
    for (let i = 0; i < xs.length; i++) {
      if (!closest(xs[i], zs[i], out)) continue;
      const a = Math.max(0, i - 1), b = Math.min(xs.length - 1, i + 1);
      const tx = xs[b] - xs[a], tz = zs[b] - zs[a];
      const dx = xs[i] - out[0], dz = zs[i] - out[1];
      // Left normal of the rail = (tz, -tx); the road lies at -d from the point.
      votes += -dx * tz + dz * tx > 0 ? 1 : -1;
      const d = Math.hypot(dx, dz);
      const need = out[2] + clearance;
      if (!r.median && d > 0.05 && d < need) {
        xs[i] = out[0] + (dx * need) / d;
        zs[i] = out[1] + (dz * need) / d;
      }
    }
    r.xs = xs;
    r.zs = zs;
    r.face = r.median ? 0 : votes >= 0 ? 1 : -1;
    measure(r);
  }
}

/** Spatial index of road centreline segments, for the furniture's "which road is here" questions. */
export class RoadIndex {
  /** Result of closest(): the point on the road and how far beyond its driven edge (x, z) is. */
  px = 0;
  pz = 0;
  clear = Infinity;
  road = -1;
  private readonly hash = new Map<number, number[]>();
  private readonly roads: RoadLine[];
  private readonly half: number[];
  private readonly cell: number;

  constructor(roads: RoadLine[], drivenHalf: number[], cell = 32) {
    this.roads = roads;
    this.half = drivenHalf;
    this.cell = cell;
    for (let r = 0; r < roads.length; r++) {
      const road = roads[r];
      for (let k = 0; k + 1 < road.xs.length; k++) {
        const cx0 = Math.floor(Math.min(road.xs[k], road.xs[k + 1]) / cell), cx1 = Math.floor(Math.max(road.xs[k], road.xs[k + 1]) / cell);
        const cz0 = Math.floor(Math.min(road.zs[k], road.zs[k + 1]) / cell), cz1 = Math.floor(Math.max(road.zs[k], road.zs[k + 1]) / cell);
        for (let cz = cz0; cz <= cz1; cz++) {
          for (let cx = cx0; cx <= cx1; cx++) {
            const key = (cx + 0x8000) * 0x10000 + (cz + 0x8000);
            let list = this.hash.get(key);
            if (!list) this.hash.set(key, (list = []));
            list.push(r, k);
          }
        }
      }
    }
  }

  /** The road whose driven edge is nearest (x, z), within `radius` of its centreline, other
   *  than road `exclude`. Fills px, pz, clear and road. */
  closest(x: number, z: number, radius: number, exclude = -1): boolean {
    const c = this.cell;
    this.clear = Infinity;
    this.road = -1;
    for (let cz = Math.floor((z - radius) / c); cz <= Math.floor((z + radius) / c); cz++) {
      for (let cx = Math.floor((x - radius) / c); cx <= Math.floor((x + radius) / c); cx++) {
        const list = this.hash.get((cx + 0x8000) * 0x10000 + (cz + 0x8000));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          const r = list[i];
          if (r === exclude) continue;
          const road = this.roads[r], k = list[i + 1];
          const ax = road.xs[k], az = road.zs[k], dx = road.xs[k + 1] - ax, dz = road.zs[k + 1] - az;
          const l2 = dx * dx + dz * dz;
          const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
          const qx = ax + dx * t, qz = az + dz * t;
          const d = Math.hypot(x - qx, z - qz);
          if (d > radius) continue;
          const clear = d - (this.half[road.cls] ?? 3);
          if (clear < this.clear) {
            this.clear = clear;
            this.px = qx;
            this.pz = qz;
            this.road = r;
          }
        }
      }
    }
    return this.road >= 0;
  }

  /** As a ClosestRoad for placeRails. */
  closestRoad(radius = 20): ClosestRoad {
    return (x, z, out) => {
      if (!this.closest(x, z, radius)) return false;
      out[0] = this.px;
      out[1] = this.pz;
      out[2] = this.half[this.roads[this.road].cls] ?? 3;
      return true;
    };
  }
}

export interface FurnitureParams {
  tileCells: number;
  apron: number;
  cellSize: number;
  /** The tile's north-west corner relative to the grid origin (metres, x east, z south). */
  offsetX: number;
  offsetZ: number;
  /** Driven half width per road class (metres). */
  drivenHalf: number[];
  /** Edge-post distance from the centreline per road class (metres); 0: no posts. */
  postOffsets: number[];
  postSpacing: number;
  /** Post height above the ground, width across the road, depth along it, black band at the top. */
  postSize: [height: number, width: number, depth: number, band: number];
  /** Metres free of posts beyond a junction zone and at a line end. */
  postGap: number;
  /** Land-cover ids where no post stands (water, no data). */
  postSkip: number[];
  /** Land-cover ids of towns, and how far out on both sides (m) they mean a road is in town:
   *  the land cover marks road corridors themselves as man-made land, so the verge says little. */
  townMaterials: number[];
  townDistance: number;
  /** Rail sample spacing (metres). */
  railStep: number;
  /** Linear RGB colours. */
  colours: { post: number[]; band: number[]; reflector: number[]; steel: number[]; cable: number[]; concrete: number[]; railPost: number[] };
}

export interface FurnitureArrays {
  positions: Float32Array;
  normals: Float32Array;
  /** Linear RGB, 0–255. */
  colours: Uint8Array;
  /** Reflector corners: 1–4 for (−, −), (+, −), (+, +), (−, +) across × up, across being
   *  up × normal; 0 elsewhere. The shader grows reflectors to a minimum size on screen. */
  glow: Uint8Array;
  indices: Uint16Array | Uint32Array;
}

const NO_GLOW = [0, 0, 0, 0];
/** Reflector corner codes (see FurnitureArrays.glow) for corners at −, +, +, − along the road's
 *  left normal and −, −, +, + up, on a face whose normal points along the road (f = 1) or back. */
const REFLECTOR_CORNERS = [
  [1, 2, 3, 4],
  [2, 1, 4, 3],
];

/** Growing vertex and index lists. */
class Builder {
  pos: number[] = [];
  nrm: number[] = [];
  col: number[] = [];
  glow: number[] = [];
  idx: number[] = [];

  vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, c: number[], g: number): number {
    this.pos.push(x, y, z);
    this.nrm.push(nx, ny, nz);
    this.col.push(Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255));
    this.glow.push(g);
    return this.pos.length / 3 - 1;
  }

  /** Two triangles over vertices a, b, c, d (a ring), wound to face the normal of vertex a. */
  quad(a: number, b: number, c: number, d: number): void {
    const P = this.pos, N = this.nrm;
    const ux = P[3 * b] - P[3 * a], uy = P[3 * b + 1] - P[3 * a + 1], uz = P[3 * b + 2] - P[3 * a + 2];
    const vx = P[3 * d] - P[3 * a], vy = P[3 * d + 1] - P[3 * a + 1], vz = P[3 * d + 2] - P[3 * a + 2];
    const front = (uy * vz - uz * vy) * N[3 * a] + (uz * vx - ux * vz) * N[3 * a + 1] + (ux * vy - uy * vx) * N[3 * a + 2] >= 0;
    if (front) this.idx.push(a, b, c, a, c, d);
    else this.idx.push(a, c, b, a, d, c);
  }

  /** A face with corners (x, y, z) × 4 in ring order and one normal. */
  face(q: number[], nx: number, ny: number, nz: number, c: number[], g: readonly number[] = NO_GLOW): void {
    const a = this.vertex(q[0], q[1], q[2], nx, ny, nz, c, g[0]);
    const b = this.vertex(q[3], q[4], q[5], nx, ny, nz, c, g[1]);
    const d = this.vertex(q[6], q[7], q[8], nx, ny, nz, c, g[2]);
    const e = this.vertex(q[9], q[10], q[11], nx, ny, nz, c, g[3]);
    this.quad(a, b, d, e);
  }

  /**
   * An upright box at (x, y0..y1, z): half sizes ha along unit (ax, az) and hb across it, sides
   * and (if `top`) the top face.
   */
  box(x: number, z: number, y0: number, y1: number, ax: number, az: number, ha: number, hb: number, c: number[], top: boolean): void {
    const bx = -az, bz = ax;
    const cx = [ha * ax + hb * bx, -ha * ax + hb * bx, -ha * ax - hb * bx, ha * ax - hb * bx];
    const cz = [ha * az + hb * bz, -ha * az + hb * bz, -ha * az - hb * bz, ha * az - hb * bz];
    const normals = [bx, bz, -ax, -az, -bx, -bz, ax, az];
    for (let s = 0; s < 4; s++) {
      const t = (s + 1) % 4;
      this.face([x + cx[s], y0, z + cz[s], x + cx[t], y0, z + cz[t], x + cx[t], y1, z + cz[t], x + cx[s], y1, z + cz[s]], normals[2 * s], 0, normals[2 * s + 1], c);
    }
    if (top) this.face([x + cx[0], y1, z + cz[0], x + cx[1], y1, z + cz[1], x + cx[2], y1, z + cz[2], x + cx[3], y1, z + cz[3]], 0, 1, 0, c);
  }
}

/** Samples of a rail piece inside the tile (tile-local metres). */
interface Samples {
  x: number[];
  z: number[];
  y: number[];
  s: number[];
  /** Unit direction. */
  tx: number[];
  tz: number[];
}

/**
 * Builds the furniture of one tile. `roads` are the root's road lines (with junctions from
 * findJunctions), `index` their RoadIndex, `rails` the root's placed rails (or null).
 */
export function buildFurniture(
  roads: RoadLine[],
  index: RoadIndex,
  rails: RailLine[] | null,
  h: Float32Array,
  materials: Uint8Array | null,
  p: FurnitureParams,
): FurnitureArrays | null {
  const size = p.tileCells * p.cellSize;
  const inv = 1 / p.cellSize;
  const height = (x: number, z: number) => sampleGrid(h, p.tileCells, p.apron, x * inv, z * inv);
  const out = new Builder();

  // Rails first: posts keep clear of them.
  const railPts: number[] = []; // tile-local x, z of rail samples
  for (const r of rails ?? []) {
    if (r.maxX < p.offsetX - 5 || r.minX > p.offsetX + size + 5 || r.maxZ < p.offsetZ - 5 || r.minZ > p.offsetZ + size + 5) continue;
    for (const piece of clipRail(r, p, height)) {
      for (let i = 0; i < piece.x.length; i++) railPts.push(piece.x[i], piece.z[i]);
      emitRail(out, r, piece, p);
    }
  }
  emitPosts(out, roads, index, railPts, materials, height, p);

  if (out.idx.length === 0) return null;
  const n = out.pos.length / 3;
  return {
    positions: new Float32Array(out.pos),
    normals: new Float32Array(out.nrm),
    colours: new Uint8Array(out.col),
    glow: new Uint8Array(out.glow),
    indices: n > 65535 ? new Uint32Array(out.idx) : new Uint16Array(out.idx),
  };
}

/** The rail's pieces inside the tile, sampled every railStep metres (and at its vertices). */
function clipRail(r: RailLine, p: FurnitureParams, height: (x: number, z: number) => number): Samples[] {
  const size = p.tileCells * p.cellSize;
  const pieces: Samples[] = [];
  let cur: Samples | null = null;
  for (let k = 0; k + 1 < r.xs.length; k++) {
    const ax = r.xs[k] - p.offsetX, az = r.zs[k] - p.offsetZ;
    const dx = r.xs[k + 1] - r.xs[k], dz = r.zs[k + 1] - r.zs[k];
    const len = r.cum[k + 1] - r.cum[k];
    if (len < 1e-6) continue;
    let t0 = 0, t1 = 1;
    const edges = [-dx, ax, dx, size - ax, -dz, az, dz, size - az];
    for (let e = 0; e < 8 && t0 <= t1; e += 2) {
      const q = edges[e], v = edges[e + 1];
      if (q === 0) {
        if (v < 0) t1 = -1;
      } else if (q < 0) t0 = Math.max(t0, v / q);
      else t1 = Math.min(t1, v / q);
    }
    if (t0 > t1 || t1 - t0 < 1e-9) {
      cur = null;
      continue;
    }
    if (t0 > 0) cur = null;
    if (!cur) {
      cur = { x: [], z: [], y: [], s: [], tx: [], tz: [] };
      pieces.push(cur);
    }
    const steps = Math.max(1, Math.ceil(((t1 - t0) * len) / p.railStep));
    for (let j = cur.x.length > 0 ? 1 : 0; j <= steps; j++) {
      const t = t0 + ((t1 - t0) * j) / steps;
      const x = ax + dx * t, z = az + dz * t;
      let tx = dx / len, tz = dz / len;
      if (t === 1 && k + 2 < r.xs.length) {
        // At a vertex: the mean of both directions, so neighbouring tiles agree.
        const l2 = r.cum[k + 2] - r.cum[k + 1] || 1;
        tx += (r.xs[k + 2] - r.xs[k + 1]) / l2;
        tz += (r.zs[k + 2] - r.zs[k + 1]) / l2;
        const l = Math.hypot(tx, tz) || 1;
        tx /= l;
        tz /= l;
      }
      cur.x.push(x);
      cur.z.push(z);
      cur.y.push(height(x, z));
      cur.s.push(r.cum[k] + len * t);
      cur.tx.push(tx);
      cur.tz.push(tz);
    }
    if (t1 < 1) cur = null;
  }
  return pieces.filter((q) => q.x.length >= 2);
}

/**
 * A strip along the samples at `offset` metres towards side (sx = ±1 × left normal), from y0 to
 * y1 above the ground, facing that side tilted up by `tilt` (−1..1).
 */
function strip(out: Builder, q: Samples, side: number, offset: number, y0: number, y1: number, tilt: number, c: number[]): void {
  const nr = Math.sqrt(1 - tilt * tilt);
  let prevA = -1, prevB = -1;
  for (let i = 0; i < q.x.length; i++) {
    const lx = q.tz[i] * side, lz = -q.tx[i] * side; // towards the side
    const x = q.x[i] + lx * offset, z = q.z[i] + lz * offset;
    const a = out.vertex(x, q.y[i] + y0, z, lx * nr, tilt, lz * nr, c, 0);
    const b = out.vertex(x, q.y[i] + y1, z, lx * nr, tilt, lz * nr, c, 0);
    if (i > 0) out.quad(prevA, a, b, prevB);
    prevA = a;
    prevB = b;
  }
}

/** Posts every `spacing` metres along the rail (by its own arc length, so tiles agree). */
function railPosts(out: Builder, q: Samples, side: number, offset: number, spacing: number, half: number, top: number, c: number[]): void {
  for (let i = 0; i + 1 < q.x.length; i++) {
    const s0 = q.s[i], s1 = q.s[i + 1];
    for (let s = Math.ceil(s0 / spacing) * spacing; s < s1; s += spacing) {
      const t = (s - s0) / (s1 - s0);
      const lx = q.tz[i] * side, lz = -q.tx[i] * side;
      const x = q.x[i] + (q.x[i + 1] - q.x[i]) * t + lx * offset;
      const z = q.z[i] + (q.z[i + 1] - q.z[i]) * t + lz * offset;
      const y = q.y[i] + (q.y[i + 1] - q.y[i]) * t;
      out.box(x, z, y - 0.2, y + top, q.tx[i], q.tz[i], half, half, c, true);
    }
  }
}

/** W-beam rows from the top down: [top, bottom, tilt] (two bulges, each lit from above and below). */
const BEAM_ROWS = [
  [0.75, 0.675, 0.5],
  [0.675, 0.6, -0.5],
  [0.6, 0.525, 0.5],
  [0.525, 0.45, -0.5],
];
/** New Jersey concrete barrier profile: (across, height) from one foot to the other. */
const BARRIER = [-0.3, -0.1, -0.3, 0.08, -0.12, 0.3, -0.08, 0.82, 0.08, 0.82, 0.12, 0.3, 0.3, 0.08, 0.3, -0.1];

function emitRail(out: Builder, r: RailLine, q: Samples, p: FurnitureParams): void {
  const col = p.colours;
  // Sides that face a road: the road side (face = 1: left), or both on a median.
  const sides = r.face === 0 ? [1, -1] : [r.face];
  const back = r.face === 0 ? 0 : -r.face; // where the posts go
  switch (RAIL_KINDS[r.kind] ?? 'beam') {
    case 'wire':
      for (const y of [0.5, 0.6, 0.7, 0.8]) {
        strip(out, q, 1, 0, y - 0.012, y + 0.012, 0, col.cable);
        strip(out, q, -1, 0, y - 0.012, y + 0.012, 0, col.cable);
      }
      railPosts(out, q, 1, 0, 3, 0.03, 0.85, col.railPost);
      break;
    case 'pipe':
      for (const y of [0.5, 0.8]) {
        for (const side of [1, -1]) {
          strip(out, q, side, 0, y, y + 0.045, 0.6, col.steel);
          strip(out, q, side, 0, y - 0.045, y, -0.6, col.steel);
        }
      }
      railPosts(out, q, back || 1, back ? 0.08 : 0, 2, 0.04, 0.82, col.railPost);
      break;
    case 'concrete':
      for (let k = 0; k + 3 < BARRIER.length; k += 2) {
        const a0 = BARRIER[k], y0 = BARRIER[k + 1], a1 = BARRIER[k + 2], y1 = BARRIER[k + 3];
        // Outward normal of the profile edge (across, up).
        const ea = a1 - a0, ey = y1 - y0, el = Math.hypot(ea, ey);
        const na = ey / el, ny = -ea / el;
        concreteFace(out, q, a0, y0, a1, y1, na, ny, col.concrete);
      }
      break;
    default:
      for (const side of sides) {
        const off = r.face === 0 ? 0.1 : 0;
        for (const [top, bottom, tilt] of BEAM_ROWS) strip(out, q, side, off, bottom, top, tilt, col.steel);
        if (r.face !== 0) strip(out, q, -side, 0.03, 0.45, 0.75, 0, col.steel);
      }
      railPosts(out, q, back || 1, back ? 0.12 : 0, 2, 0.05, 0.72, col.railPost);
  }
}

function concreteFace(out: Builder, q: Samples, a0: number, y0: number, a1: number, y1: number, na: number, ny: number, c: number[]): void {
  let prevA = -1, prevB = -1;
  for (let i = 0; i < q.x.length; i++) {
    const lx = q.tz[i], lz = -q.tx[i];
    const a = out.vertex(q.x[i] + lx * a0, q.y[i] + y0, q.z[i] + lz * a0, lx * na, ny, lz * na, c, 0);
    const b = out.vertex(q.x[i] + lx * a1, q.y[i] + y1, q.z[i] + lz * a1, lx * na, ny, lz * na, c, 0);
    if (i > 0) out.quad(prevA, a, b, prevB);
    prevA = a;
    prevB = b;
  }
}

const LEFT = -1, RIGHT = 1, BOTH = 0;

function emitPosts(
  out: Builder,
  roads: RoadLine[],
  index: RoadIndex,
  railPts: number[],
  materials: Uint8Array | null,
  height: (x: number, z: number) => number,
  p: FurnitureParams,
): void {
  const size = p.tileCells * p.cellSize;
  const n = p.tileCells + 1 + 2 * p.apron;
  const [ph, pw, pd, band] = p.postSize;
  const col = p.colours;
  const skip = new Set(p.postSkip);
  const town = new Set(p.townMaterials);
  // Land cover at tile-local (x, z), the nearest sample (clamped to the tile and its apron).
  const material = (x: number, z: number) => {
    if (!materials) return -1;
    const i = Math.min(n - 1, Math.max(0, Math.round(x / p.cellSize) + p.apron));
    const j = Math.min(n - 1, Math.max(0, Math.round(z / p.cellSize) + p.apron));
    return materials[j * n + i];
  };
  const margin = Math.max(...p.postOffsets) + 1;
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    const o = p.postOffsets[road.cls] ?? 0;
    if (!(o > 0)) continue;
    if (road.maxX < p.offsetX - margin || road.minX > p.offsetX + size + margin || road.maxZ < p.offsetZ - margin || road.minZ > p.offsetZ + size + margin) continue;
    const through = road.through ?? 0;
    for (let k = 0; k + 1 < road.xs.length; k++) {
      const s0 = road.cum[k], s1 = road.cum[k + 1];
      if (s1 - s0 < 1e-6) continue;
      const ax = road.xs[k] - p.offsetX, az = road.zs[k] - p.offsetZ;
      if (Math.max(ax, road.xs[k + 1] - p.offsetX) < -margin || Math.min(ax, road.xs[k + 1] - p.offsetX) > size + margin) continue;
      if (Math.max(az, road.zs[k + 1] - p.offsetZ) < -margin || Math.min(az, road.zs[k + 1] - p.offsetZ) > size + margin) continue;
      const tx = (road.xs[k + 1] - road.xs[k]) / (s1 - s0), tz = (road.zs[k + 1] - road.zs[k]) / (s1 - s0);
      for (let s = Math.ceil(s0 / p.postSpacing) * p.postSpacing; s < s1; s += p.postSpacing) {
        if ((!(through & 1) && s < p.postGap) || (!(through & 2) && s > road.length - p.postGap)) continue;
        const cx = ax + tx * (s - s0), cz = az + tz * (s - s0);
        const td = p.townDistance;
        if (town.has(material(cx + tz * td, cz - tx * td)) && town.has(material(cx - tz * td, cz + tx * td))) continue;
        for (const side of [1, -1]) {
          // side 1: left of the direction of travel, normal (tz, -tx).
          const x = cx + tz * o * side, z = cz - tx * o * side;
          if (x < 0 || x >= size || z < 0 || z >= size) continue;
          if (inJunction(road, s, side > 0 ? LEFT : RIGHT, p.postGap)) continue;
          if (skip.has(material(x, z))) continue;
          if (index.closest(x + p.offsetX, z + p.offsetZ, 30, r) && index.clear < 1) continue; // on another road
          let nearRail = false;
          for (let i = 0; i < railPts.length && !nearRail; i += 2) nearRail = Math.abs(railPts[i] - x) < 4 && Math.abs(railPts[i + 1] - z) < 4;
          if (nearRail) continue;
          const y = height(x, z);
          // Broad side across the road, facing the traffic; reflectors on both faces of the band.
          out.box(x, z, y - 0.15, y + ph - band, tz, -tx, pw / 2, pd / 2, col.post, false);
          out.box(x, z, y + ph - band, y + ph, tz, -tx, pw / 2, pd / 2, col.band, true);
          for (const f of [1, -1]) {
            const fx = tx * f, fz = tz * f; // reflector normal along the road
            const cx2 = x + fx * (pd / 2 + 0.003), cz2 = z + fz * (pd / 2 + 0.003);
            const ex = tz * 0.025, ez = -tx * 0.025; // half width across the road
            const yc = y + ph - band / 2;
            out.face([cx2 - ex, yc - 0.06, cz2 - ez, cx2 + ex, yc - 0.06, cz2 + ez, cx2 + ex, yc + 0.06, cz2 + ez, cx2 - ex, yc + 0.06, cz2 - ez], fx, 0, fz, col.reflector, REFLECTOR_CORNERS[f > 0 ? 0 : 1]);
          }
        }
      }
    }
  }
}

/** Whether arc length s on the road's side (LEFT or RIGHT) lies within `gap` of a junction zone. */
function inJunction(road: RoadLine, s: number, side: number, gap: number): boolean {
  const j = road.joins;
  if (!j) return false;
  for (let k = 0; k < j.length; k += 4) {
    if ((j[k + 2] === side || j[k + 2] === BOTH) && Math.abs(s - j[k]) < j[k + 1] + gap) return true;
  }
  return false;
}
