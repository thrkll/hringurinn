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
}

export interface RoadFile {
  names: string[];
  roads: RoadLine[];
}

interface RawRoadFile {
  names: string[];
  roads: { id: number; c: number; n: number; p: number[] }[];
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
    roads.push({ id: r.id, cls: r.c, name: r.n, xs, zs, cum, length: cum[n - 1], minX, minZ, maxX, maxZ });
  }
  return { names: raw.names, roads };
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
}

export interface RoadMeshArrays {
  positions: Float32Array;
  normals: Float32Array;
  /** Per vertex: across (signed metres from the centreline), along (metres from the line's
   *  start), distance to the nearer line end (metres), class index. */
  road: Float32Array;
  indices: Uint16Array | Uint32Array;
}

/**
 * Builds the ribbons of `roads` lying on one tile, in tile-local coordinates (like the terrain
 * mesh). Minor classes come first so major roads are drawn over them at junctions (the material
 * is blended, so draw order decides). Returns null when no road crosses the tile.
 */
export function buildRoadMesh(roads: RoadLine[], h: Float32Array, p: RoadMeshParams): RoadMeshArrays | null {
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
  const idx: number[] = [];
  // One run = a continuous piece of centreline inside the tile.
  const rx: number[] = [];
  const rz: number[] = [];
  const rs: number[] = [];
  const vertices: number[] = [];

  const flush = (road: RoadLine) => {
    if (rx.length >= 2) emitRun(road, rx, rz, rs, vertices, h, p, pos, nrm, att, idx);
    rx.length = rz.length = rs.length = vertices.length = 0;
  };

  for (const road of order) {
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
      for (let s = rx.length > 0 ? 1 : 0; s <= steps; s++) {
        const t = t0 + ((t1 - t0) * s) / steps;
        rx.push(ax + dx * t);
        rz.push(az + dz * t);
        vertices.push(t === 0 ? k : t === 1 ? k + 1 : -1);
        rs.push(road.cum[k] + segLen * t);
      }
      if (t1 < 1) flush(road); // leaving the tile
    }
    flush(road);
  }
  if (idx.length === 0) return null;
  const vertexCount = pos.length / 3;
  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    road: new Float32Array(att),
    indices: vertexCount > 65535 ? new Uint32Array(idx) : new Uint16Array(idx),
  };
}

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
  idx: number[],
): void {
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
    const endDist = Math.min(ss[i], road.length - ss[i]);
    for (let c = 0; c < 3; c++) {
      const a = (c - 1) * W;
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
      pos.push(x, height(x, z) + lift, z);
      // Terrain normal by central differences, as smooth as the terrain mesh's own normals.
      const gx = (height(x + e, z) - height(x - e, z)) / (2 * e);
      const gz = (height(x, z + e) - height(x, z - e)) / (2 * e);
      const nl = Math.hypot(gx, 1, gz);
      nrm.push(-gx / nl, 1 / nl, -gz / nl);
      att.push(a, ss[i], endDist, road.cls);
    }
  }
  for (let i = 0; i + 1 < n; i++) {
    for (let c = 0; c < 2; c++) {
      const a = base + i * 3 + c; // (i, c)
      const b = a + 3; // (i+1, c)
      // Counter-clockwise seen from above (front faces up).
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
}
