/**
 * Building footprints (pipeline/build_buildings.py → <region>/buildings/{x}_{y}.json, one file per
 * root tile): parsing, a cell
 * index, point-in-footprint queries (rocks and trees keep out of buildings) and the geometry of
 * a set of buildings: extruded walls with flat or gable roofs, standing on the ground. The same
 * triangles are drawn and used as the collider, so collision matches what is seen.
 * Pure module (no Three.js, no DOM): used by the renderer and the Node tests.
 * Coordinates are grid metres (x east, z south of the grid origin).
 */

export interface BuildingFile {
  version: number;
  kinds: string[];
  /** Wall claddings tagged in OSM (version 3; flags bits 2–4 index them from 1). */
  claddings?: string[];
  /**
   * Version 3: [kind, height_dm, roof_dm, flags, wall, roof, x0, z0, x1, z1, ...] in decimetres;
   * flags bit 0: a shop front on the first wall, bit 1: on every wall, bits 2–4: cladding;
   * wall and roof: tagged colours 0xRRGGBB or -1. Version 2: [kind, height_dm, roof_dm, x0, z0, ...].
   */
  buildings: number[][];
}

/** Wall claddings the building shader draws (the `skin` attribute's x on walls). */
export const CLADDINGS = ['metal', 'plaster', 'concrete', 'wood', 'brick', 'glass'] as const;
/** Roof skins (the `skin` attribute's x on roofs): pitched corrugated iron, flat. */
export const ROOF_PITCHED = 10;
export const ROOF_FLAT = 11;
/** Glass roofs (greenhouses: buildings clad in glass). */
export const ROOF_GLASS = 12;

/** The footprints of a file as typed arrays (transferable from a worker; see parseBuildings). */
export interface BuildingData {
  count: number;
  kinds: string[];
  kind: Uint8Array;
  height: Float32Array;
  roof: Float32Array;
  /** Flags (see BuildingFile), with bits 2–4 mapped onto CLADDINGS (1-based, 0 = untagged). */
  flags: Uint8Array;
  /** Tagged wall and roof colours (0xRRGGBB), or -1. */
  wallColour: Int32Array;
  roofColour: Int32Array;
  /** Ring of building i: points start[i] .. start[i + 1] - 1 in xs/zs. */
  start: Int32Array;
  xs: Float32Array;
  zs: Float32Array;
  /** Bounding boxes (minX, minZ, maxX, maxZ) per building. */
  box: Float32Array;
}

/** Decodes a building file (decimetres) into typed arrays (metres). */
export function parseBuildings(file: BuildingFile): BuildingData {
  const list = file.buildings;
  const count = list.length;
  const head = file.version >= 3 ? 6 : 3;
  // The file's cladding names onto ours (a newer pipeline may know more: those count as untagged).
  const clad = (file.claddings ?? []).map((c) => CLADDINGS.indexOf(c as (typeof CLADDINGS)[number]) + 1);
  let points = 0;
  for (const b of list) points += (b.length - head) >> 1;
  const d: BuildingData = {
    count, kinds: file.kinds, kind: new Uint8Array(count), height: new Float32Array(count), roof: new Float32Array(count),
    flags: new Uint8Array(count), wallColour: new Int32Array(count).fill(-1), roofColour: new Int32Array(count).fill(-1),
    start: new Int32Array(count + 1), xs: new Float32Array(points), zs: new Float32Array(points), box: new Float32Array(count * 4),
  };
  let p = 0;
  for (let i = 0; i < count; i++) {
    const b = list[i];
    d.kind[i] = b[0];
    d.height[i] = b[1] / 10;
    d.roof[i] = b[2] / 10;
    if (head === 6) {
      const c = (b[3] >> 2) & 7;
      d.flags[i] = (b[3] & 3) | ((c > 0 ? (clad[c - 1] ?? 0) : 0) << 2);
      d.wallColour[i] = b[4];
      d.roofColour[i] = b[5];
    }
    d.start[i] = p;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let k = head; k + 1 < b.length; k += 2, p++) {
      const x = b[k] / 10, z = b[k + 1] / 10;
      d.xs[p] = x;
      d.zs[p] = z;
      x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z);
    }
    d.box[i * 4] = x0; d.box[i * 4 + 1] = z0; d.box[i * 4 + 2] = x1; d.box[i * 4 + 3] = z1;
  }
  d.start[count] = p;
  return d;
}

export class BuildingSet implements BuildingData {
  readonly count: number;
  readonly kinds: string[];
  readonly kind: Uint8Array;
  readonly height: Float32Array;
  readonly roof: Float32Array;
  readonly flags: Uint8Array;
  readonly wallColour: Int32Array;
  readonly roofColour: Int32Array;
  readonly start: Int32Array;
  readonly xs: Float32Array;
  readonly zs: Float32Array;
  readonly box: Float32Array;
  readonly cellSize: number;
  /** Building ids by cell key (see cellKey). */
  readonly cells = new Map<number, number[]>();

  /** From a building file, or from its decoded arrays (parseBuildings, e.g. in a worker). */
  constructor(file: BuildingFile | BuildingData, cellSize: number) {
    const d = 'buildings' in file ? parseBuildings(file) : file;
    this.count = d.count;
    this.kinds = d.kinds;
    this.kind = d.kind;
    this.height = d.height;
    this.roof = d.roof;
    this.flags = d.flags;
    this.wallColour = d.wallColour;
    this.roofColour = d.roofColour;
    this.start = d.start;
    this.xs = d.xs;
    this.zs = d.zs;
    this.box = d.box;
    this.cellSize = cellSize;
    for (let i = 0; i < this.count; i++) {
      // A building belongs to the cell of its first point (cells are drawn and collided as units).
      const key = cellKey(Math.floor(this.xs[this.start[i]] / cellSize), Math.floor(this.zs[this.start[i]] / cellSize));
      let cell = this.cells.get(key);
      if (!cell) this.cells.set(key, (cell = []));
      cell.push(i);
    }
  }

  /** Whether (gx, gz) lies inside a footprint or within `margin` metres of one. */
  contains(gx: number, gz: number, margin: number): boolean {
    const c = this.cellSize;
    // Footprints are much smaller than a cell, but one can reach into the next cell.
    const cx = Math.floor(gx / c), cz = Math.floor(gz / c);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cell = this.cells.get(cellKey(cx + dx, cz + dz));
        if (!cell) continue;
        for (let k = 0; k < cell.length; k++) if (this.inside(cell[k], gx, gz, margin)) return true;
      }
    }
    return false;
  }

  /** Whether a building's bounding box is within `radius` metres of (gx, gz) (radius ≤ cellSize). */
  near(gx: number, gz: number, radius: number): boolean {
    const c = this.cellSize;
    const cx = Math.floor(gx / c), cz = Math.floor(gz / c);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cell = this.cells.get(cellKey(cx + dx, cz + dz));
        if (cell && this.nearAny(cell, gx, gz, radius)) return true;
      }
    }
    return false;
  }

  /** Whether one of the buildings `ids` has its bounding box within `radius` of (gx, gz). */
  nearAny(ids: readonly number[], gx: number, gz: number, radius: number): boolean {
    for (let k = 0; k < ids.length; k++) {
      const b = ids[k] * 4;
      const ex = Math.max(this.box[b] - gx, 0, gx - this.box[b + 2]);
      const ez = Math.max(this.box[b + 1] - gz, 0, gz - this.box[b + 3]);
      if (ex * ex + ez * ez <= radius * radius) return true;
    }
    return false;
  }

  /** Whether (x, z) lies inside building i or within `margin` metres of it. */
  inside(i: number, x: number, z: number, margin: number): boolean {
    const b = i * 4;
    if (x < this.box[b] - margin || x > this.box[b + 2] + margin || z < this.box[b + 1] - margin || z > this.box[b + 3] + margin) return false;
    const s = this.start[i], e = this.start[i + 1];
    let inside = false;
    let near = false;
    for (let k = s, j = e - 1; k < e; j = k++) {
      const xk = this.xs[k], zk = this.zs[k], xj = this.xs[j], zj = this.zs[j];
      if ((zk > z) !== (zj > z) && x < ((xj - xk) * (z - zk)) / (zj - zk) + xk) inside = !inside;
      if (margin > 0 && !near) {
        const dx = xj - xk, dz = zj - zk;
        const len2 = dx * dx + dz * dz;
        const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - xk) * dx + (z - zk) * dz) / len2)) : 0;
        const ex = x - (xk + dx * t), ez = z - (zk + dz * t);
        near = ex * ex + ez * ez <= margin * margin;
      }
    }
    return inside || near;
  }
}

export function cellKey(cx: number, cz: number): number {
  return (cx + 32768) * 65536 + (cz + 32768);
}

/** Wall and roof colours (sRGB 0–1) per kind; one is picked per building from a hash of its id. */
export interface BuildingPalette {
  walls: Record<string, number[][]>;
  roofs: Record<string, number[][]>;
  /** Window style per kind (1-based index into the renderer's styles; 0 or missing: none). */
  windows: Record<string, number>;
  /** Wall colours of houses clad in corrugated metal (painted). */
  metalHouse: number[][];
  /** Untagged buildings' cladding per kind: [CLADDINGS index + 1, weight] pairs, one picked by hash. */
  cladding: Record<string, number[][]>;
}

export interface BuildingMesh {
  /** Triangle vertices (x, y, z) relative to (originX, 0, originZ), 3 per triangle. */
  positions: Float32Array;
  normals: Float32Array;
  /** Linear-ish colours as given by the palette (sRGB values; the renderer converts). */
  colours: Float32Array;
  /**
   * Per vertex, for the window pattern: (u, v, half, w). u is metres along the wall from its middle,
   * v metres above the floor, half = the wall's half length + 1000 × the building's seed (0–31,
   * which windows are lit at night), and w = style * 1000 + wall height, plus 500 on the wall
   * with the door (the longest), plus 250 on a wall with a shop front. w is 0 on roofs and gable
   * triangles. On pitched roofs u runs along the eaves (for the corrugation).
   */
  facade: Float32Array;
  /**
   * Per vertex: (skin, height above the ground). skin: the wall's cladding (CLADDINGS index + 1)
   * or ROOF_PITCHED / ROOF_FLAT. The height is measured from the ground under the wall, linear
   * between its corners (contact shading and the plinth); 100 on roofs.
   */
  skin: Float32Array;
  count: number;
  /** Coarsest terrain level used for the ground heights (0 = finest). */
  level: number;
}

const SINK = 0.3; // walls reach this far below the lowest ground point

/**
 * Geometry of the given buildings. `ground(gx, gz)` returns the terrain height at a grid point and
 * sets `groundLevel` (or returns null if not loaded: then the result is null). Positions are
 * relative to (originX, originZ) in grid metres. Grows the scratch arrays as needed.
 */
export function buildingGeometry(
  set: BuildingSet, ids: readonly number[], ground: (gx: number, gz: number) => number | null, groundLevel: () => number,
  palette: BuildingPalette, originX: number, originZ: number,
): BuildingMesh | null {
  // Upper bound of triangles: walls 2 per edge, flat roof (n - 2), gable 4 + 2.
  let tris = 0;
  for (const i of ids) {
    const n = set.start[i + 1] - set.start[i];
    tris += 2 * n + Math.max(n - 2, 6) + 2;
  }
  const pos = new Float32Array(tris * 9);
  const nor = new Float32Array(tris * 9);
  const col = new Float32Array(tris * 9);
  const fac = new Float32Array(tris * 12);
  const skn = new Float32Array(tris * 6);
  let t = 0;
  // The wall being emitted (the window pattern); style 0 = none. Skin and the ground at its ends.
  let fAx = 0, fAz = 0, fDx = 1, fDz = 0, fHalf = 0, fFloor = 0, fW = 0, fSeed = 0;
  let sKind = 0, sGa = 0, sGb = 0;
  let level = 0;
  const ys: number[] = [];
  let wall: number[] = [0, 0, 0];
  let roofColour: number[] = [0, 0, 0];

  const vertex = (o: number, x: number, y: number, z: number, nx: number, ny: number, nz: number, c: number[]) => {
    pos[o] = x - originX; pos[o + 1] = y; pos[o + 2] = z - originZ;
    nor[o] = nx; nor[o + 1] = ny; nor[o + 2] = nz;
    col[o] = c[0]; col[o + 1] = c[1]; col[o + 2] = c[2];
    const f = (o / 3) * 4;
    const along = (x - fAx) * fDx + (z - fAz) * fDz;
    fac[f] = along - fHalf;
    fac[f + 1] = y - fFloor;
    fac[f + 2] = fHalf + 1000 * fSeed;
    fac[f + 3] = fW;
    const sk = (o / 3) * 2;
    skn[sk] = sKind;
    skn[sk + 1] = sKind >= ROOF_PITCHED ? 100 : y - (sGa + (sGb - sGa) * Math.min(1, Math.max(0, along / Math.max(2 * fHalf, 1e-3))));
  };
  /** Triangle (a, b, c) facing along n (the winding is flipped if needed: front faces outward). */
  const tri = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number,
    nx: number, ny: number, nz: number, c: number[]) => {
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
    const o = t * 9;
    vertex(o, ax, ay, az, nx, ny, nz, c);
    if (fx * nx + fy * ny + fz * nz >= 0) {
      vertex(o + 3, bx, by, bz, nx, ny, nz, c);
      vertex(o + 6, cx, cy, cz, nx, ny, nz, c);
    } else {
      vertex(o + 3, cx, cy, cz, nx, ny, nz, c);
      vertex(o + 6, bx, by, bz, nx, ny, nz, c);
    }
    t++;
  };

  for (const i of ids) {
    const s = set.start[i], e = set.start[i + 1], n = e - s;
    ys.length = 0;
    let lo = Infinity, hi = -Infinity;
    for (let k = s; k < e; k++) {
      const h = ground(set.xs[k], set.zs[k]);
      if (h === null) return null;
      level = Math.max(level, groundLevel());
      ys.push(h);
      lo = Math.min(lo, h);
      hi = Math.max(hi, h);
    }
    const kindName = set.kinds[set.kind[i]];
    const clad = set.flags[i] >> 2;
    const cladding = clad > 0 ? clad : pickWeighted(palette.cladding[kindName] ?? palette.cladding.house, i, 3);
    const walls = kindName === 'house' && cladding === 1 ? palette.metalHouse : palette.walls[kindName] ?? palette.walls.house;
    wall = set.wallColour[i] >= 0 ? hexColour(set.wallColour[i], tagWall) : pick(walls, i, 1);
    roofColour = set.roofColour[i] >= 0 ? hexColour(set.roofColour[i], tagRoof) : pick(palette.roofs[kindName] ?? palette.roofs.house, i, 2);
    const shop = set.flags[i] & 3;
    const roof = n === 4 ? set.roof[i] : 0;
    const base = lo - SINK;
    // Floor halfway between the low and high corners: on a slope the uphill side is partly buried.
    const eave = (lo + hi) / 2 + set.height[i] - roof;
    const style = palette.windows[kindName] ?? 0;
    fFloor = (lo + hi) / 2;
    // A seed from the footprint's first corner (stable across files and load order).
    fSeed = (Math.imul(Math.round(set.xs[s] * 10) | 0, 0x27d4eb2d) ^ Math.imul(Math.round(set.zs[s] * 10) | 0, 0x165667b1)) >>> 27;

    // Walls: one quad per edge, normal outward (the ring is counter-clockwise seen from above).
    let doorWall = 0, longest = 0;
    for (let k = 0; k < n; k++) {
      const a = s + k, b = s + ((k + 1) % n);
      const l = Math.hypot(set.xs[b] - set.xs[a], set.zs[b] - set.zs[a]);
      if (l > longest) { longest = l; doorWall = k; }
    }
    for (let k = 0; k < n; k++) {
      const a = s + k, b = s + ((k + 1) % n);
      const ax = set.xs[a], az = set.zs[a], bx = set.xs[b], bz = set.zs[b];
      const dx = bx - ax, dz = bz - az;
      const len = Math.hypot(dx, dz) || 1;
      const nx = -dz / len, nz = dx / len;
      fAx = ax; fAz = az; fDx = dx / len; fDz = dz / len; fHalf = len / 2;
      const shopFront = (shop & 2) !== 0 || ((shop & 1) !== 0 && k === 0);
      fW = style > 0 ? style * 1000 + (eave - fFloor) + (k === doorWall ? 500 : 0) + (shopFront && len >= 4 ? 250 : 0) : 0;
      sKind = cladding;
      sGa = ys[k];
      sGb = ys[(k + 1) % n];
      tri(ax, base, az, bx, base, bz, bx, eave, bz, nx, 0, nz, wall);
      tri(ax, base, az, bx, eave, bz, ax, eave, az, nx, 0, nz, wall);
    }

    fW = 0; // roofs and gable triangles: no windows
    const glass = cladding === CLADDINGS.indexOf('glass') + 1;
    if (roof > 0) {
      // Gable: the ridge joins the middles of the two short sides.
      const p = (k: number) => s + (k % 4);
      const l01 = Math.hypot(set.xs[p(1)] - set.xs[p(0)], set.zs[p(1)] - set.zs[p(0)]) + Math.hypot(set.xs[p(3)] - set.xs[p(2)], set.zs[p(3)] - set.zs[p(2)]);
      const l12 = Math.hypot(set.xs[p(2)] - set.xs[p(1)], set.zs[p(2)] - set.zs[p(1)]) + Math.hypot(set.xs[p(0)] - set.xs[p(3)], set.zs[p(0)] - set.zs[p(3)]);
      const r = l01 >= l12 ? 0 : 1; // long sides r→r+1 and r+2→r+3
      const A = p(r), B = p(r + 1), C = p(r + 2), D = p(r + 3);
      const top = eave + roof;
      const m1x = (set.xs[B] + set.xs[C]) / 2, m1z = (set.zs[B] + set.zs[C]) / 2;
      const m2x = (set.xs[D] + set.xs[A]) / 2, m2z = (set.zs[D] + set.zs[A]) / 2;
      // Two roof planes: eave A→B rising to the ridge m1–m2, and eave C→D rising to m2–m1.
      const plane = (P: number, Q: number, mx: number, mz: number, nx2: number, nz2: number) => {
        const px = set.xs[P], pz = set.zs[P], qx = set.xs[Q], qz = set.zs[Q];
        const ex = qx - px, ez = qz - pz;
        const elen = Math.hypot(ex, ez) || 1;
        const ox = -ez / elen, oz = ex / elen; // outward, horizontal
        // Facade u along the eave (the corrugation runs down the slope).
        fAx = px; fAz = pz; fDx = ex / elen; fDz = ez / elen; fHalf = 0;
        sKind = glass ? ROOF_GLASS : ROOF_PITCHED;
        const run = Math.abs((px - (mx + nx2) / 2) * ox + (pz - (mz + nz2) / 2) * oz) || 1;
        const nl = Math.hypot(roof / run, 1);
        const nx = (ox * roof) / run / nl, ny = 1 / nl, nz = (oz * roof) / run / nl;
        tri(px, eave, pz, qx, eave, qz, mx, top, mz, nx, ny, nz, roofColour);
        tri(px, eave, pz, mx, top, mz, nx2, top, nz2, nx, ny, nz, roofColour);
      };
      plane(A, B, m1x, m1z, m2x, m2z);
      plane(C, D, m2x, m2z, m1x, m1z);
      // Gable ends (walls up to the ridge, in the wall's cladding).
      sKind = cladding;
      for (const [P, Q, M, Mz] of [[B, C, m1x, m1z], [D, A, m2x, m2z]] as const) {
        const px = set.xs[P], pz = set.zs[P], qx = set.xs[Q], qz = set.zs[Q];
        const ex = qx - px, ez = qz - pz;
        const elen = Math.hypot(ex, ez) || 1;
        fAx = px; fAz = pz; fDx = ex / elen; fDz = ez / elen; fHalf = elen / 2; sGa = sGb = fFloor;
        tri(px, eave, pz, qx, eave, qz, M, top, Mz, -ez / elen, 0, ex / elen, wall);
      }
    } else {
      // Flat roof: a fan from the first point works for convex rings; concave rings use ear clipping.
      sKind = glass ? ROOF_GLASS : ROOF_FLAT;
      const ring: number[] = [];
      for (let k = s; k < e; k++) ring.push(k);
      for (const [a, b, c] of earClip(set, ring)) {
        tri(set.xs[a], eave, set.zs[a], set.xs[b], eave, set.zs[b], set.xs[c], eave, set.zs[c], 0, 1, 0, roofColour);
      }
    }
  }
  return {
    positions: pos.subarray(0, t * 9), normals: nor.subarray(0, t * 9), colours: col.subarray(0, t * 9),
    facade: fac.subarray(0, t * 12), skin: skn.subarray(0, t * 6), count: t * 3, level,
  };
}

function hash(i: number, salt: number): number {
  let h = Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(salt, 0x85ebca6b);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 13;
  return h >>> 0;
}

function pick(list: number[][], i: number, salt: number): number[] {
  return list[hash(i, salt) % list.length];
}

/** One of [value, weight] pairs, by hash. */
function pickWeighted(list: number[][], i: number, salt: number): number {
  let total = 0;
  for (const [, w] of list) total += w;
  let r = (hash(i, salt) / 4294967296) * total;
  for (const [v, w] of list) {
    if ((r -= w) < 0) return v;
  }
  return list[list.length - 1][0];
}

const tagWall = [0, 0, 0];
const tagRoof = [0, 0, 0];
/** A tagged colour (0xRRGGBB) as sRGB 0–1, into `out`, toned down a little (tags name pure colours). */
function hexColour(c: number, out: number[]): number[] {
  for (let k = 0; k < 3; k++) {
    const v = ((c >> (16 - 8 * k)) & 255) / 255;
    out[k] = 0.12 + 0.8 * v;
  }
  return out;
}

/** Ear clipping of a simple polygon (indices into set.xs/zs); returns triangles. */
function earClip(set: BuildingSet, ring: number[]): [number, number, number][] {
  const out: [number, number, number][] = [];
  const idx = ring.slice();
  // Orientation of the ring (its sign decides which corners are convex).
  let area = 0;
  for (let k = 0, j = idx.length - 1; k < idx.length; j = k++) area += set.xs[idx[j]] * set.zs[idx[k]] - set.xs[idx[k]] * set.zs[idx[j]];
  const sign = Math.sign(area) || 1;
  let guard = idx.length * idx.length;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let k = 0; k < idx.length; k++) {
      const a = idx[(k + idx.length - 1) % idx.length], b = idx[k], c = idx[(k + 1) % idx.length];
      const cross = (set.xs[b] - set.xs[a]) * (set.zs[c] - set.zs[a]) - (set.zs[b] - set.zs[a]) * (set.xs[c] - set.xs[a]);
      if (cross * sign <= 0) continue; // reflex corner
      let ear = true;
      for (const p of idx) {
        if (p === a || p === b || p === c) continue;
        if (inTriangle(set.xs[p], set.zs[p], set.xs[a], set.zs[a], set.xs[b], set.zs[b], set.xs[c], set.zs[c])) {
          ear = false;
          break;
        }
      }
      if (!ear) continue;
      out.push([a, b, c]);
      idx.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // degenerate ring: fan the rest
  }
  for (let k = 1; k + 1 < idx.length; k++) out.push([idx[0], idx[k], idx[k + 1]]);
  return out;
}

function inTriangle(px: number, pz: number, ax: number, az: number, bx: number, bz: number, cx: number, cz: number): boolean {
  const d1 = (px - bx) * (az - bz) - (ax - bx) * (pz - bz);
  const d2 = (px - cx) * (bz - cz) - (bx - cx) * (pz - cz);
  const d3 = (px - ax) * (cz - az) - (cx - ax) * (pz - az);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}
