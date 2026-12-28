/**
 * Road surfaces as polygons (pipeline/build_surfaces.py): the union of the region's carriageways
 * at their surveyed widths (Vegagerðin's edge lines, city surface surveys) with round corners
 * where roads meet, per base tile: paved and gravel surfaces, and an outer band where shoulders
 * and sidewalks are drawn. Every ring vertex carries its signed distance to the surface's edge
 * (negative inside), which the road material interpolates to fade and fray the edges.
 *
 * The polygons are triangulated once (earcut) and, per tile and level of detail, clipped to the
 * base tile they belong to and to the tile's height-grid triangles, so they lie exactly on the
 * drawn terrain (like the junction patches and painted shapes). They replace the ribbons of the
 * paved and gravel classes, except on bridge decks.
 * Pure: no Three.js or DOM (the tile worker and the Node tests use it).
 */
import earcut from 'earcut';
import { sampleGrid } from './heightGrid.ts';
import { clip } from './junctions.ts';
import { parseMarkingAreas, type MarkingArea } from './markings.ts';
import type { RoadMeshOut, RoadMeshParams } from './roads.ts';

/** Class attribute of surface vertices: SURFACE_MODE + surface index (+ 0.5 × chip seal). */
export const SURFACE_MODE = 192;
/** Surface indices (the file's `surfaces`). */
export const SURFACE_PAVED = 0, SURFACE_GRAVEL = 1, SURFACE_OUTER = 2;

/** One base tile's file: [rings, polygons, lines]: rings [x0, z0, d0, dx, dz, d, ...] (cm,
 *  delta coded but d), polygons [surface, outline ring, hole rings...], lines (SurfaceLine)
 *  [kind, on, off, width, phase, x0, z0, dx, dz, ...] (cm), painted shapes (markings.ts
 *  parseMarkingAreas; in every base tile they touch). */
export type RawSurfaceTile = [number[][], number[][], number[][]?, number[][]?, RawSurfaceHeights?];

/** [step (cm), nodes per side, base (cm), runs [row, column, count, residuals...], carve
 *  [index step, depth (cm), ...]]: the drawn surfaces' heights on a lattice from the tile's corner
 *  (build_surfaces.py encode_heights), and the terrain samples to lower under them. */
export type RawSurfaceHeights = [number, number, number, number[], number[]] | [];

/** The drawn surfaces' own heights (pipeline/build_surfaces.py): a lattice `step` metres apart
 *  from the base tile's corner (NaN where there is no surface), and terrain samples lowered
 *  under it: the sample's index in a grid with one sample beyond each tile edge, and how far it
 *  is lowered (metres), in pairs. */
export interface SurfaceHeights {
  step: number;
  n: number;
  h: Float32Array;
  carve: Float64Array;
}

/** A painted line or kerb: dashes `on` metres long every on + off (on 0: solid), `phase` metres
 *  into the pattern at its start. */
export interface SurfaceLine {
  kind: number;
  on: number;
  off: number;
  width: number;
  phase: number;
  xz: Float64Array;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

/** Class attribute of line vertices: LINE_MODE + kind (0 paint, 1 kerb). */
export const LINE_MODE = 128;

export interface SurfacePolygon {
  surface: number;
  /** Outline then holes: x, z pairs (grid metres) and distances to the edge (metres). */
  xz: Float64Array;
  d: Float32Array;
  holes: number[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  /** Triangle indices into xz, once triangulated. */
  tris?: number[];
  /** Per vertex: the drawing style of the nearest road (SurfaceStyle), once looked up. */
  style?: Float32Array;
}

export interface SurfaceTile {
  tx: number;
  tz: number;
  polys: SurfacePolygon[];
  lines: SurfaceLine[];
  /** Surveyed painted shapes (city surveys). */
  paint: MarkingArea[];
  /** SurfaceIndex's triangle grid, once built. */
  grid?: TriangleGrid;
  /** The surfaces' own heights, if the file has them. */
  heights?: SurfaceHeights;
}

/** The base tiles at hand, by key (tx * 65536 + tz). */
export interface SurfaceFile {
  tiles: Map<number, SurfaceTile>;
}

export const surfaceKey = (tx: number, tz: number): number => tx * 65536 + tz;

export function parseSurfaceTile(tx: number, tz: number, raw: RawSurfaceTile): SurfaceTile {
  const [rings, polys, rawLines, rawPaint, rawHeights] = raw;
  {
    const decoded = rings.map((r) => {
      const n = r.length / 3;
      const xz = new Float64Array(n * 2);
      const d = new Float32Array(n);
      let x = 0, z = 0;
      for (let i = 0; i < n; i++) {
        x += r[i * 3];
        z += r[i * 3 + 1];
        xz[i * 2] = x / 100;
        xz[i * 2 + 1] = z / 100;
        d[i] = r[i * 3 + 2] / 100;
      }
      return { xz, d };
    });
    const out: SurfacePolygon[] = [];
    for (const p of polys) {
      let n = 0;
      for (let k = 1; k < p.length; k++) n += decoded[p[k]].d.length;
      const xz = new Float64Array(n * 2);
      const d = new Float32Array(n);
      const holes: number[] = [];
      let o = 0;
      for (let k = 1; k < p.length; k++) {
        const r = decoded[p[k]];
        if (k > 1) holes.push(o);
        xz.set(r.xz, o * 2);
        d.set(r.d, o);
        o += r.d.length;
      }
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < xz.length; i += 2) {
        minX = Math.min(minX, xz[i]);
        maxX = Math.max(maxX, xz[i]);
        minZ = Math.min(minZ, xz[i + 1]);
        maxZ = Math.max(maxZ, xz[i + 1]);
      }
      out.push({ surface: p[0], xz, d, holes, minX, minZ, maxX, maxZ });
    }
    const lines: SurfaceLine[] = [];
    for (const l of rawLines ?? []) {
      const n = (l.length - 5) / 2;
      if (n < 2) continue;
      const xz = new Float64Array(n * 2);
      let x = 0, z = 0;
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < n; i++) {
        x += l[5 + i * 2];
        z += l[6 + i * 2];
        xz[i * 2] = x / 100;
        xz[i * 2 + 1] = z / 100;
        minX = Math.min(minX, x / 100);
        maxX = Math.max(maxX, x / 100);
        minZ = Math.min(minZ, z / 100);
        maxZ = Math.max(maxZ, z / 100);
      }
      lines.push({ kind: l[0], on: l[1] / 100, off: l[2] / 100, width: l[3] / 100, phase: l[4] / 100, xz, minX, minZ, maxX, maxZ });
    }
    return { tx, tz, polys: out, lines, paint: parseMarkingAreas(rawPaint ?? []), heights: parseHeights(rawHeights) };
  }
}

function parseHeights(raw: RawSurfaceHeights | undefined): SurfaceHeights | undefined {
  if (!raw || raw.length < 5) return undefined;
  const [stepCm, n, base, runs, carve] = raw as [number, number, number, number[], number[]];
  // Heights (cm above base) predicted from the nodes decoded before (build_surfaces.py encode_heights).
  const v = new Int32Array(n * n);
  const has = new Uint8Array(n * n);
  for (let k = 0; k + 2 < runs.length; ) {
    const row = runs[k], col = runs[k + 1], count = runs[k + 2];
    for (let i = 0; i < count; i++) {
      const at = row * n + col + i;
      const c = col + i;
      const l = c > 0 && has[at - 1], u = row > 0 && has[at - n], ul = c > 0 && row > 0 && has[at - n - 1];
      const pred = l && u && ul ? v[at - 1] + v[at - n] - v[at - n - 1] : l ? v[at - 1] : u ? v[at - n] : 0;
      v[at] = pred + runs[k + 3 + i];
      has[at] = 1;
    }
    k += 3 + count;
  }
  const h = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) h[i] = has[i] ? (base + v[i]) / 100 : NaN;
  const c = new Float64Array(carve.length);
  for (let k = 0, at = 0; k + 1 < carve.length; k += 2) {
    at += carve[k];
    c[k] = at;
    c[k + 1] = carve[k + 1] / 100;
  }
  return { step: stepCm / 100, n, h, carve: c };
}

/**
 * Lowers a base tile's terrain samples, as decoded (heightGrid.ts layout: tileCells + 1 + 2 apron
 * per side), under its drawn surfaces (the file's carve list), so the terrain never shows through
 * them. The mesh, the physics heightfield and the height sampler all take the lowered samples.
 */
export function carveTerrain(h: Float32Array, tileCells: number, apron: number, heights: SurfaceHeights): void {
  const n = tileCells + 1 + 2 * apron;
  const m = tileCells + 3; // the file's sample grid: one sample beyond each edge
  const c = heights.carve;
  for (let k = 0; k + 1 < c.length; k += 2) {
    const i = (c[k] % m) - 1 + apron, j = Math.floor(c[k] / m) - 1 + apron;
    if (i < 0 || j < 0 || i >= n || j >= n) continue;
    h[j * n + i] -= c[k + 1];
  }
}

/** The drawn surface's own height at a point of its base tile (metres from the tile's corner),
 *  bilinear between lattice nodes; NaN where the lattice has no surface. */
export function latticeHeight(heights: SurfaceHeights, x: number, z: number): number {
  const { step, n, h } = heights;
  const u = x / step, v = z / step;
  const i = Math.min(Math.max(Math.floor(u), 0), n - 2), j = Math.min(Math.max(Math.floor(v), 0), n - 2);
  const fx = u - i, fz = v - j;
  if (fx < -1e-6 || fz < -1e-6 || fx > 1 + 1e-6 || fz > 1 + 1e-6) return NaN;
  const a = j * n + i;
  return (h[a] * (1 - fx) + h[a + 1] * fx) * (1 - fz) + (h[a + n] * (1 - fx) + h[a + n + 1] * fx) * fz;
}

/**
 * The ground of a tile (metres from its corner, `ox`, `oz` its offset from the grid origin) with
 * the drawn surfaces' own heights where the base tiles of `file` have them, and `terrain`
 * elsewhere.
 */
export function surfaceGround(file: SurfaceFile, baseSize: number, ox: number, oz: number, terrain: (x: number, z: number) => number): (x: number, z: number) => number {
  return (x, z) => {
    const gx = x + ox, gz = z + oz;
    let tx = Math.floor(gx / baseSize), tz = Math.floor(gz / baseSize);
    let tile = file.tiles.get(tx * 65536 + tz);
    if (!tile) {
      // On the far edge of a base tile the file has (the next one is not loaded): its own edge
      // nodes, which the next tile shares.
      const ex = gx - tx * baseSize < 1e-6 ? tx - 1 : tx, ez = gz - tz * baseSize < 1e-6 ? tz - 1 : tz;
      tile = file.tiles.get(ex * 65536 + ez);
      tx = ex;
      tz = ez;
    }
    if (tile?.heights) {
      const v = latticeHeight(tile.heights, gx - tx * baseSize, gz - tz * baseSize);
      if (v === v) return v;
    }
    return terrain(x, z);
  };
}

/** Size of the cells of surfaceAge's value noise (metres). */
const AGE_CELL = 700;

/** How worn the road surface is at a grid point, 0 (new) to 1 (old): value noise over AGE_CELL
 *  cells, continuous everywhere (no seams at tile or polygon boundaries). */
export function surfaceAge(x: number, z: number): number {
  const u = x / AGE_CELL, v = z / AGE_CELL;
  const i = Math.floor(u), j = Math.floor(v);
  let fu = u - i, fv = v - j;
  fu = fu * fu * (3 - 2 * fu);
  fv = fv * fv * (3 - 2 * fv);
  const r = (a: number, b: number) => ((Math.imul(a, 73856093) ^ Math.imul(b, 19349663)) >>> 0) % 1009 / 1008;
  const a = r(i, j) + (r(i + 1, j) - r(i, j)) * fu;
  const b = r(i, j + 1) + (r(i + 1, j + 1) - r(i, j + 1)) * fu;
  return a + (b - a) * fv;
}

/** Values per vertex of a surface's style: shoulder (or sidewalk) width beyond the edge, sidewalk
 *  (1) or gravel shoulder (0), how far the edges fray, chip seal (1) or asphalt (0). */
export const STYLE_VALUES = 4;
/** The style at a point (grid metres), into out[0..STYLE_VALUES-1]. */
export type SurfaceStyle = (x: number, z: number, out: number[]) => void;

/**
 * Appends the surfaces of the base tiles (`baseSize` metres) under one tile to a road mesh,
 * `lift` metres above their ground (their own heights where the files have them, else the
 * terrain's): the outer band first, then gravel, then paved (the material is blended, so later
 * surfaces are drawn over the bands beneath their edges); then, with `lineLift`, the painted
 * lines and kerbs that high. With own heights, `skirts` receives the slopes down to the terrain
 * (emitSkirts); `polyEnd` receives the index count after the polygons (the drivable part).
 */
/** Skirt triangles (emitSkirts): positions and normals (tile metres), indices. */
export interface SkirtOut {
  pos: number[];
  nrm: number[];
  idx: number[];
}

export function emitSurfaces(file: SurfaceFile, baseSize: number, h: Float32Array, p: RoadMeshParams, out: RoadMeshOut, lift: number, style: SurfaceStyle, lineLift?: number, skirts?: SkirtOut, polyEnd?: number[]): void {
  const c = p.cellSize, T = p.tileCells, size = T * c;
  const inv = 1 / c;
  const terrain = (x: number, z: number) => sampleGrid(h, T, p.apron, x * inv, z * inv);
  // The surfaces' own heights where the files have them (normals from them a metre apart), else
  // the terrain's (normals across half a cell).
  // (p.ground null: the terrain's, as on tiles whose terrain is not lowered under them.)
  const own = p.ground !== null && [...file.tiles.values()].some((t) => t.heights);
  const height = p.ground ?? (own ? surfaceGround(file, baseSize, p.offsetX, p.offsetZ, terrain) : terrain);
  const e = own ? 1.0 : c * 0.5;
  const tx0 = Math.floor(p.offsetX / baseSize), tx1 = Math.floor((p.offsetX + size - 1e-6) / baseSize);
  const tz0 = Math.floor(p.offsetZ / baseSize), tz1 = Math.floor((p.offsetZ + size - 1e-6) / baseSize);
  const tmp: number[] = [];
  const styled = (poly: SurfacePolygon) => {
    if (poly.style) return;
    const n = poly.d.length;
    poly.style = new Float32Array(n * STYLE_VALUES);
    for (let i = 0; i < n; i++) {
      style(poly.xz[i * 2], poly.xz[i * 2 + 1], tmp);
      for (let k = 0; k < STYLE_VALUES; k++) poly.style[i * STYLE_VALUES + k] = tmp[k];
    }
  };
  if (own && skirts) {
    for (let tz = tz0; tz <= tz1; tz++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const tile = file.tiles.get(tx * 65536 + tz);
        if (!tile?.heights) continue;
        const bx0 = Math.max(0, tx * baseSize - p.offsetX), bx1 = Math.min(size, (tx + 1) * baseSize - p.offsetX);
        const bz0 = Math.max(0, tz * baseSize - p.offsetZ), bz1 = Math.min(size, (tz + 1) * baseSize - p.offsetZ);
        for (const poly of tile.polys) {
          if (poly.maxX - p.offsetX < bx0 || poly.minX - p.offsetX > bx1 || poly.maxZ - p.offsetZ < bz0 || poly.minZ - p.offsetZ > bz1) continue;
          styled(poly);
          emitSkirts(poly, p.offsetX, p.offsetZ, bx0, bx1, bz0, bz1, height, terrain, lift, skirts);
        }
      }
    }
  }
  for (const surface of [SURFACE_OUTER, SURFACE_GRAVEL, SURFACE_PAVED]) {
    for (let tz = tz0; tz <= tz1; tz++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const tile = file.tiles.get(tx * 65536 + tz);
        if (!tile) continue;
        // The base tile's square in tile coordinates, within this tile.
        const bx0 = Math.max(0, tx * baseSize - p.offsetX), bx1 = Math.min(size, (tx + 1) * baseSize - p.offsetX);
        const bz0 = Math.max(0, tz * baseSize - p.offsetZ), bz1 = Math.min(size, (tz + 1) * baseSize - p.offsetZ);
        for (const poly of tile.polys) {
          if (poly.surface !== surface) continue;
          if (poly.maxX - p.offsetX < bx0 || poly.minX - p.offsetX > bx1 || poly.maxZ - p.offsetZ < bz0 || poly.minZ - p.offsetZ > bz1) continue;
          poly.tris ??= triangulate(poly);
          styled(poly);
          emitPolygon(poly, surface, style, p.offsetX, p.offsetZ, bx0, bx1, bz0, bz1, c, T, height, e, lift, out);
        }
      }
    }
  }
  polyEnd?.push(out.idx.length);
  if (lineLift === undefined) return;
  for (let tz = tz0; tz <= tz1; tz++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      const tile = file.tiles.get(tx * 65536 + tz);
      if (!tile) continue;
      const bx0 = Math.max(0, tx * baseSize - p.offsetX), bx1 = Math.min(size, (tx + 1) * baseSize - p.offsetX);
      const bz0 = Math.max(0, tz * baseSize - p.offsetZ), bz1 = Math.min(size, (tz + 1) * baseSize - p.offsetZ);
      for (let n = 0; n < tile.lines.length; n++) {
        const line = tile.lines[n];
        if (line.maxX - p.offsetX < bx0 - 1 || line.minX - p.offsetX > bx1 + 1 || line.maxZ - p.offsetZ < bz0 - 1 || line.minZ - p.offsetZ > bz1 + 1) continue;
        emitLine(line, p.offsetX, p.offsetZ, bx0, bx1, bz0, bz1, c, T, height, e, lineLift, out);
      }
    }
  }
}

/** Skirts (emitSkirts): where a surface's edge lies more than SKIRT_MIN above the terrain, a
 *  slope SKIRT_RUN out per metre down (at most SKIRT_MAX out) to SKIRT_SINK under the terrain,
 *  in pieces at most SKIRT_PIECE long. */
const SKIRT_MIN = 0.15, SKIRT_RUN = 1.5, SKIRT_MAX = 6, SKIRT_SINK = 0.08, SKIRT_PIECE = 4;

/** Which side of a polygon's rings (+1: (dz, -dx) of each segment) lies outside it. */
function outwardSide(poly: SurfacePolygon): number {
  const xz = poly.xz;
  const end = poly.holes.length ? poly.holes[0] : poly.d.length;
  for (let i = 0; i + 1 < end; i++) {
    const dx = xz[i * 2 + 2] - xz[i * 2], dz = xz[i * 2 + 3] - xz[i * 2 + 1];
    const l = Math.hypot(dx, dz);
    if (l < 0.05) continue;
    const px = (xz[i * 2] + xz[i * 2 + 2]) / 2 + (dz / l) * 0.02, pz = (xz[i * 2 + 1] + xz[i * 2 + 3]) / 2 - (dx / l) * 0.02;
    let inside = false;
    for (let a = 0, b = end - 1; a < end; b = a++) {
      const ax = xz[a * 2], az = xz[a * 2 + 1], bx = xz[b * 2], bz = xz[b * 2 + 1];
      if (az > pz !== bz > pz && px < ((bx - ax) * (pz - az)) / (bz - az) + ax) inside = !inside;
    }
    return inside ? -1 : 1;
  }
  return 1;
}

/**
 * The slopes from a polygon's exposed edges (the edges of paved and gravel surfaces, the outer
 * edge of a drawn shoulder or sidewalk) down to the terrain, where the surface lies above it: the
 * terrain grid is lowered under the surfaces (carveTerrain), and between two carriageways at
 * different heights a few metres apart it lies at the lower one's level. Drawn with the terrain
 * (the worker gives them its colours).
 */
function emitSkirts(
  poly: SurfacePolygon, ox: number, oz: number, bx0: number, bx1: number, bz0: number, bz1: number,
  height: (x: number, z: number) => number, terrain: (x: number, z: number) => number, lift: number, out: SkirtOut,
): void {
  const xz = poly.xz, d = poly.d, st = poly.style!, S = STYLE_VALUES;
  const n = d.length;
  const outer = poly.surface === SURFACE_OUTER;
  const side = outwardSide(poly);
  const starts = [0, ...poly.holes, n];
  for (let r = 0; r + 1 < starts.length; r++) {
    const a0 = starts[r], a1 = starts[r + 1];
    if (a1 - a0 < 3) continue;
    let dm = 0;
    for (let i = a0; i < a1; i++) dm += d[i];
    if (dm / (a1 - a0) < -0.05) continue; // a band's inner ring: under the surface
    for (let i = a0; i < a1; i++) {
      const j = i + 1 < a1 ? i + 1 : a0;
      if (outer && (st[i * S] <= 0 || st[j * S] <= 0)) continue; // no shoulder drawn here
      let ax = xz[i * 2] - ox, az = xz[i * 2 + 1] - oz;
      let bx = xz[j * 2] - ox, bz = xz[j * 2 + 1] - oz;
      // Clipped to the base tile's square (Liang-Barsky).
      const dx = bx - ax, dz = bz - az;
      let t0 = 0, t1 = 1;
      let keep = true;
      for (const [pp, q] of [[-dx, ax - bx0], [dx, bx1 - ax], [-dz, az - bz0], [dz, bz1 - az]]) {
        if (Math.abs(pp) < 1e-12) {
          if (q < 0) keep = false;
        } else {
          const t = q / pp;
          if (pp < 0) t0 = Math.max(t0, t);
          else t1 = Math.min(t1, t);
        }
      }
      if (!keep || t1 - t0 <= 1e-9) continue;
      const len = Math.hypot(dx, dz) * (t1 - t0);
      if (len < 1e-3) continue;
      const l = Math.hypot(dx, dz);
      const nx = (side * dz) / l, nz = (-side * dx) / l;
      [ax, az, bx, bz] = [ax + dx * t0, az + dz * t0, ax + dx * t1, az + dz * t1];
      const pieces = Math.max(1, Math.ceil(len / SKIRT_PIECE));
      const tops: number[] = [], drops: number[] = [];
      let any = false;
      for (let k = 0; k <= pieces; k++) {
        const x = ax + ((bx - ax) * k) / pieces, z = az + ((bz - az) * k) / pieces;
        const top = height(x, z) + lift;
        tops.push(top);
        drops.push(top - terrain(x, z));
        if (drops[k] >= SKIRT_MIN) any = true;
      }
      if (!any) continue;
      let prev = -1;
      for (let k = 0; k <= pieces; k++) {
        // A piece is drawn where either end needs it.
        const need = drops[k] >= SKIRT_MIN || (k > 0 && drops[k - 1] >= SKIRT_MIN) || (k < pieces && drops[k + 1] >= SKIRT_MIN);
        if (!need) {
          prev = -1;
          continue;
        }
        const x = ax + ((bx - ax) * k) / pieces, z = az + ((bz - az) * k) / pieces;
        const top = tops[k];
        const run = Math.min(SKIRT_RUN * Math.max(drops[k], 0), SKIRT_MAX);
        const qx = x + nx * run, qz = z + nz * run;
        const bot = Math.min(terrain(qx, qz), top) - SKIRT_SINK;
        const dv = top - bot;
        const nl = Math.hypot(nx * dv, run, nz * dv) || 1;
        // The slope's normal at the top; the terrain's at the foot, so the shading runs on into
        // the ground (where the foot meets the terrain's 10 m facets).
        const gx = (terrain(qx + 5, qz) - terrain(qx - 5, qz)) / 10, gz = (terrain(qx, qz + 5) - terrain(qx, qz - 5)) / 10;
        const gl = Math.hypot(gx, 1, gz);
        const base = out.pos.length / 3;
        out.pos.push(x, top, z, qx, bot, qz);
        out.nrm.push((nx * dv) / nl, run / nl, (nz * dv) / nl, -gx / gl, 1 / gl, -gz / gl);
        if (prev >= 0) {
          // Wound to face outward: the normal of (prev top, prev bottom, this top) is v x u.
          const P = out.pos;
          const ux = P[base * 3] - P[prev * 3], uy = P[base * 3 + 1] - P[prev * 3 + 1], uz = P[base * 3 + 2] - P[prev * 3 + 2];
          const vx = P[prev * 3 + 3] - P[prev * 3], vy = P[prev * 3 + 4] - P[prev * 3 + 1], vz = P[prev * 3 + 5] - P[prev * 3 + 2];
          const fx = vy * uz - vz * uy, fy = vz * ux - vx * uz, fz = vx * uy - vy * ux;
          if (fx * nx + fz * nz + fy * 0.01 >= 0) out.idx.push(prev, prev + 1, base, base, prev + 1, base + 1);
          else out.idx.push(prev, base, prev + 1, base, base + 1, prev + 1);
        }
        prev = base;
      }
    }
  }
}

/** The dashes of a line as strips of quads (mitred at its vertices), each clipped like a polygon. */
function emitLine(
  line: SurfaceLine, ox: number, oz: number, bx0: number, bx1: number, bz0: number, bz1: number,
  c: number, T: number, height: (x: number, z: number) => number, e: number, lift: number, out: RoadMeshOut,
): void {
  const xz = line.xz, n = xz.length / 2;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(xz[i * 2] - xz[i * 2 - 2], xz[i * 2 + 1] - xz[i * 2 - 1]);
  const L = cum[n - 1];
  const hw = line.width / 2;
  const mode = LINE_MODE + line.kind;
  const at = (s: number, o: number[]) => {
    let k = 0;
    while (k < n - 2 && cum[k + 1] < s) k++;
    const l = cum[k + 1] - cum[k];
    const t = l > 0 ? (s - cum[k]) / l : 0;
    o.push(xz[k * 2] + (xz[k * 2 + 2] - xz[k * 2]) * t - ox, xz[k * 2 + 1] + (xz[k * 2 + 3] - xz[k * 2 + 1]) * t - oz);
  };
  const dashes: number[] = [];
  if (line.on <= 0) dashes.push(0, L);
  else {
    const P = line.on + line.off;
    for (let k = Math.floor(line.phase / P); k * P - line.phase < L; k++) {
      const a = Math.max(0, k * P - line.phase), b = Math.min(L, k * P + line.on - line.phase);
      if (b - a > 0.05) dashes.push(a, b);
    }
  }
  const pts: number[] = [];
  for (let d = 0; d < dashes.length; d += 2) {
    const a = dashes[d], b = dashes[d + 1];
    pts.length = 0;
    at(a, pts);
    for (let i = 0; i < n; i++) if (cum[i] > a + 1e-6 && cum[i] < b - 1e-6) pts.push(xz[i * 2] - ox, xz[i * 2 + 1] - oz);
    at(b, pts);
    const m = pts.length / 2;
    if (m < 2) continue;
    // Left and right offsets, mitred.
    const left: number[] = [], right: number[] = [], nx: number[] = [], nz: number[] = [];
    for (let i = 0; i < m; i++) {
      const i0 = Math.max(0, i - 1), i1 = Math.min(m - 1, i + 1);
      let tx = 0, tz = 0;
      for (const [u, v] of [[i0, i], [i, i1]]) {
        if (u === v) continue;
        const dx = pts[v * 2] - pts[u * 2], dz = pts[v * 2 + 1] - pts[u * 2 + 1];
        const l = Math.hypot(dx, dz) || 1;
        tx += dx / l;
        tz += dz / l;
      }
      const tl = Math.hypot(tx, tz) || 1;
      let ux = tz / tl, uz = -tx / tl; // left normal
      if (i > 0 && i < m - 1) {
        const dx = pts[i * 2] - pts[i * 2 - 2], dz = pts[i * 2 + 1] - pts[i * 2 - 1];
        const l = Math.hypot(dx, dz) || 1;
        const cos = Math.max(0.5, (dx * tx + dz * tz) / (l * tl));
        ux /= cos;
        uz /= cos;
      }
      nx.push(ux);
      nz.push(uz);
      left.push(pts[i * 2] + ux * hw, pts[i * 2 + 1] + uz * hw);
      right.push(pts[i * 2] - ux * hw, pts[i * 2 + 1] - uz * hw);
    }
    for (let i = 0; i + 1 < m; i++) {
      const quad = [left[i * 2], left[i * 2 + 1], left[i * 2 + 2], left[i * 2 + 3], right[i * 2 + 2], right[i * 2 + 3], right[i * 2], right[i * 2 + 1]];
      const sx = (nx[i] + nx[i + 1]) * 0.5, sz = (nz[i] + nz[i + 1]) * 0.5;
      const cx = (pts[i * 2] + pts[i * 2 + 2]) * 0.5, cz = (pts[i * 2 + 1] + pts[i * 2 + 3]) * 0.5;
      const age = surfaceAge(cx + ox, cz + oz);
      emitConvex(quad, bx0, bx1, bz0, bz1, c, T, height, e, lift, out, (x, z) => {
        // Across the strip, -1 (right) to 1 (left), for the shader's widening at a distance.
        const side = ((x - cx) * sx + (z - cz) * sz) / (hw * (sx * sx + sz * sz) || 1);
        out.att.push(x, z, Math.max(-1, Math.min(1, side)), mode);
        out.jn.push(sx, sz, hw, age);
      });
    }
  }
}

/** Clips a convex polygon (tile coordinates) to a square and the height grid's triangles and
 *  appends the pieces, `vertex` pushing each vertex's att and jn values. */
function emitConvex(
  poly: number[], bx0: number, bx1: number, bz0: number, bz1: number, c: number, T: number,
  height: (x: number, z: number) => number, e: number, lift: number, out: RoadMeshOut, vertex: (x: number, z: number) => void,
): void {
  const inv = 1 / c;
  let tri = clip(poly, -1, 0, -bx0);
  if (tri.length >= 6) tri = clip(tri, 1, 0, bx1);
  if (tri.length >= 6) tri = clip(tri, 0, -1, -bz0);
  if (tri.length >= 6) tri = clip(tri, 0, 1, bz1);
  if (tri.length < 6) return;
  let mnx = Infinity, mxx = -Infinity, mnz = Infinity, mxz = -Infinity;
  for (let v = 0; v < tri.length; v += 2) {
    mnx = Math.min(mnx, tri[v]);
    mxx = Math.max(mxx, tri[v]);
    mnz = Math.min(mnz, tri[v + 1]);
    mxz = Math.max(mxz, tri[v + 1]);
  }
  const i0 = Math.max(0, Math.floor(mnx * inv)), i1 = Math.min(T - 1, Math.floor(mxx * inv));
  const k0 = Math.max(0, Math.floor(mnz * inv)), k1 = Math.min(T - 1, Math.floor(mxz * inv));
  for (let gj = k0; gj <= k1; gj++) {
    for (let gi = i0; gi <= i1; gi++) {
      const X0 = gi * c, Z0 = gj * c;
      let sq = clip(tri, -1, 0, -X0);
      if (sq.length >= 6) sq = clip(sq, 1, 0, X0 + c);
      if (sq.length >= 6) sq = clip(sq, 0, -1, -Z0);
      if (sq.length >= 6) sq = clip(sq, 0, 1, Z0 + c);
      if (sq.length < 6) continue;
      for (const piece of [clip(sq, 1, 1, X0 + Z0 + c), clip(sq, -1, -1, -(X0 + Z0 + c))]) {
        if (piece.length < 6) continue;
        const base = out.pos.length / 3;
        for (let v = 0; v < piece.length; v += 2) {
          const x = piece[v], z = piece[v + 1];
          out.pos.push(x, height(x, z) + lift, z);
          const gx = (height(x + e, z) - height(x - e, z)) / (2 * e);
          const gz = (height(x, z + e) - height(x, z - e)) / (2 * e);
          const nl = Math.hypot(gx, 1, gz);
          out.nrm.push(-gx / nl, 1 / nl, -gz / nl);
          vertex(x, z);
        }
        const P = out.pos;
        for (let v = 1; v + 1 < piece.length / 2; v++) {
          const ja = base, jb = base + v, jc = base + v + 1;
          const qx = P[ja * 3], qz = P[ja * 3 + 2];
          if ((P[jb * 3 + 2] - qz) * (P[jc * 3] - qx) - (P[jb * 3] - qx) * (P[jc * 3 + 2] - qz) >= 0) out.idx.push(ja, jb, jc);
          else out.idx.push(ja, jc, jb);
        }
      }
    }
  }
}

/**
 * Triangles of a polygon (indices into xz): earcut, then Lawson edge flips to the constrained
 * Delaunay triangulation (ring edges kept). Earcut leaves long slivers across big polygons,
 * which clipping to the height grid would cut into many pieces.
 */
export function triangulate(poly: { xz: Float64Array; d: Float32Array; holes: number[] }): number[] {
  const xz = poly.xz, n = poly.d.length;
  const t = earcut(xz as unknown as number[], poly.holes.length ? poly.holes : undefined);
  const nt = t.length / 3;
  if (nt < 2) return t;
  // Ring successor of each vertex: ring edges are constraints.
  const next = new Int32Array(n);
  const starts = [0, ...poly.holes, n];
  for (let r = 0; r + 1 < starts.length; r++) {
    for (let i = starts[r]; i < starts[r + 1]; i++) next[i] = i + 1 < starts[r + 1] ? i + 1 : starts[r];
  }
  const X = (i: number) => xz[i * 2], Z = (i: number) => xz[i * 2 + 1];
  const orient = (a: number, b: number, c: number) => (X(b) - X(a)) * (Z(c) - Z(a)) - (Z(b) - Z(a)) * (X(c) - X(a));
  // Counter-clockwise (in x, z) triangles and their half-edges a→b → triangle.
  const edge = new Map<number, number>();
  for (let k = 0; k < nt; k++) {
    if (orient(t[k * 3], t[k * 3 + 1], t[k * 3 + 2]) < 0) {
      const s = t[k * 3 + 1];
      t[k * 3 + 1] = t[k * 3 + 2];
      t[k * 3 + 2] = s;
    }
    for (let e = 0; e < 3; e++) edge.set(t[k * 3 + e] * n + t[k * 3 + ((e + 1) % 3)], k);
  }
  // Whether d lies inside the circumcircle of the counter-clockwise triangle (a, b, c).
  const inCircle = (a: number, b: number, c: number, d: number) => {
    const ax = X(a) - X(d), az = Z(a) - Z(d), bx = X(b) - X(d), bz = Z(b) - Z(d), cx = X(c) - X(d), cz = Z(c) - Z(d);
    const det = (ax * ax + az * az) * (bx * cz - cx * bz) - (bx * bx + bz * bz) * (ax * cz - cx * az) + (cx * cx + cz * cz) * (ax * bz - bx * az);
    return det > 1e-9;
  };
  const third = (k: number, a: number, b: number) => {
    for (let e = 0; e < 3; e++) {
      const v = t[k * 3 + e];
      if (v !== a && v !== b) return v;
    }
    return -1;
  };
  const stack: number[] = [];
  for (const key of edge.keys()) stack.push(key);
  let budget = 30 * nt;
  while (stack.length && budget-- > 0) {
    const key = stack.pop()!;
    const a = Math.floor(key / n), b = key - a * n;
    if (next[a] === b || next[b] === a) continue;
    const k1 = edge.get(a * n + b), k2 = edge.get(b * n + a);
    if (k1 === undefined || k2 === undefined) continue;
    const c = third(k1, a, b), d = third(k2, a, b);
    if (c < 0 || d < 0 || !inCircle(a, b, c, d)) continue;
    if (orient(a, d, c) <= 1e-12 || orient(d, b, c) <= 1e-12) continue;
    // (a, b, c) and (b, a, d) become (a, d, c) and (d, b, c).
    t[k1 * 3] = a; t[k1 * 3 + 1] = d; t[k1 * 3 + 2] = c;
    t[k2 * 3] = d; t[k2 * 3 + 1] = b; t[k2 * 3 + 2] = c;
    edge.delete(a * n + b);
    edge.delete(b * n + a);
    edge.set(a * n + d, k1); edge.set(d * n + c, k1); edge.set(c * n + a, k1);
    edge.set(d * n + b, k2); edge.set(b * n + c, k2); edge.set(c * n + d, k2);
    stack.push(a * n + d, d * n + b, b * n + c, c * n + a);
  }
  return t;
}

function emitPolygon(
  poly: SurfacePolygon, surface: number, style: SurfaceStyle, ox: number, oz: number, bx0: number, bx1: number, bz0: number, bz1: number,
  c: number, T: number, height: (x: number, z: number) => number, e: number, lift: number, out: RoadMeshOut,
): void {
  const inv = 1 / c;
  const sv: number[] = [];
  const xz = poly.xz, d = poly.d, st = poly.style!, tris = poly.tris!;
  const S = STYLE_VALUES;
  const shared = new Map<number, number>();
  const ids: number[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    const ia = tris[t], ib = tris[t + 1], ic = tris[t + 2];
    const ax = xz[ia * 2] - ox, az = xz[ia * 2 + 1] - oz;
    const bx = xz[ib * 2] - ox, bz = xz[ib * 2 + 1] - oz;
    const cx = xz[ic * 2] - ox, cz = xz[ic * 2 + 1] - oz;
    // An outer-band triangle with no shoulder at any corner draws nothing.
    if (surface === SURFACE_OUTER && st[ia * S] <= 0 && st[ib * S] <= 0 && st[ic * S] <= 0) continue;
    if (Math.max(ax, bx, cx) < bx0 || Math.min(ax, bx, cx) > bx1 || Math.max(az, bz, cz) < bz0 || Math.min(az, bz, cz) > bz1) continue;
    const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(det) < 1e-12) continue;
    let tri = [ax, az, bx, bz, cx, cz];
    tri = clip(tri, -1, 0, -bx0);
    if (tri.length >= 6) tri = clip(tri, 1, 0, bx1);
    if (tri.length >= 6) tri = clip(tri, 0, -1, -bz0);
    if (tri.length >= 6) tri = clip(tri, 0, 1, bz1);
    if (tri.length < 6) continue;
    let mnx = Infinity, mxx = -Infinity, mnz = Infinity, mxz = -Infinity;
    for (let v = 0; v < tri.length; v += 2) {
      mnx = Math.min(mnx, tri[v]);
      mxx = Math.max(mxx, tri[v]);
      mnz = Math.min(mnz, tri[v + 1]);
      mxz = Math.max(mxz, tri[v + 1]);
    }
    const i0 = Math.max(0, Math.floor(mnx * inv)), i1 = Math.min(T - 1, Math.floor(mxx * inv));
    const k0 = Math.max(0, Math.floor(mnz * inv)), k1 = Math.min(T - 1, Math.floor(mxz * inv));
    for (let gj = k0; gj <= k1; gj++) {
      for (let gi = i0; gi <= i1; gi++) {
        const X0 = gi * c, Z0 = gj * c;
        let sq = clip(tri, -1, 0, -X0);
        if (sq.length >= 6) sq = clip(sq, 1, 0, X0 + c);
        if (sq.length >= 6) sq = clip(sq, 0, -1, -Z0);
        if (sq.length >= 6) sq = clip(sq, 0, 1, Z0 + c);
        if (sq.length < 6) continue;
        // The cell's two triangles (heightGrid.ts): below and above the diagonal.
        for (const piece of [clip(sq, 1, 1, X0 + Z0 + c), clip(sq, -1, -1, -(X0 + Z0 + c))]) {
          if (piece.length < 6) continue;
          ids.length = 0;
          for (let v = 0; v < piece.length; v += 2) {
            const x = piece[v], z = piece[v + 1];
            // Pieces share vertices (to the millimetre): the attributes are continuous.
            const key = Math.round(x * 1000) * 4194304 + Math.round(z * 1000);
            const known = shared.get(key);
            if (known !== undefined) {
              ids.push(known);
              continue;
            }
            shared.set(key, out.pos.length / 3);
            ids.push(out.pos.length / 3);
            // Barycentric weights in the source triangle.
            const wa = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det;
            const wb = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
            const wc = 1 - wa - wb;
            const dist = wa * d[ia] + wb * d[ib] + wc * d[ic];
            // The style where the vertex lies (pieces are at most a cell across), not interpolated
            // over the polygon's triangles, which can span a junction.
            style(x + ox, z + oz, sv);
            out.pos.push(x, height(x, z) + lift, z);
            const gx = (height(x + e, z) - height(x - e, z)) / (2 * e);
            const gz = (height(x, z + e) - height(x, z - e)) / (2 * e);
            const nl = Math.hypot(gx, 1, gz);
            out.nrm.push(-gx / nl, 1 / nl, -gz / nl);
            out.att.push(x, z, dist, SURFACE_MODE + surface + 0.5 * Math.min(1, Math.max(0, sv[3])));
            out.jn.push(sv[0], sv[1], sv[2], surfaceAge(x + ox, z + oz));
          }
          // A convex piece: a fan, wound counter-clockwise seen from above (front faces up).
          const P = out.pos;
          for (let v = 1; v + 1 < ids.length; v++) {
            const ja = ids[0], jb = ids[v], jc = ids[v + 1];
            if (ja === jb || jb === jc || ja === jc) continue;
            const qx = P[ja * 3], qz = P[ja * 3 + 2];
            if ((P[jb * 3 + 2] - qz) * (P[jc * 3] - qx) - (P[jb * 3] - qx) * (P[jc * 3 + 2] - qz) >= 0) out.idx.push(ja, jb, jc);
            else out.idx.push(ja, jc, jb);
          }
        }
      }
    }
  }
}

/** Cell size of SurfaceIndex's triangle grid (metres). */
const INDEX_CELL = 8;

/**
 * Point queries on the drawn surfaces (the driving surface's "on the road" test): which surface
 * a point lies on and its distance to the edge there, from the same triangles the tiles draw.
 * A base tile's triangle grid is built on its first query.
 */
export class SurfaceIndex {
  /** Result of at(): the surface index (-1 none) and the interpolated distance to its edge (m). */
  surface = -1;
  d = Infinity;
  private readonly file: SurfaceFile;
  private readonly baseSize: number;

  constructor(file: SurfaceFile, baseSize: number) {
    this.file = file;
    this.baseSize = baseSize;
  }

  /** Whether this file has a base tile at grid point (x, z). */
  covers(x: number, z: number): boolean {
    return this.file.tiles.has(Math.floor(x / this.baseSize) * 65536 + Math.floor(z / this.baseSize));
  }

  /** The surface at grid point (x, z): paved and gravel before the outer band. */
  at(x: number, z: number): boolean {
    this.surface = -1;
    this.d = Infinity;
    const tx = Math.floor(x / this.baseSize), tz = Math.floor(z / this.baseSize);
    const key = tx * 65536 + tz;
    const tile = this.file.tiles.get(key);
    if (!tile) return false;
    const grid = (tile.grid ??= buildGrid(tile));
    const list = grid.cells.get(Math.floor(x / INDEX_CELL) * 65536 + Math.floor(z / INDEX_CELL));
    if (!list) return false;
    const T = grid.tris, M = grid.meta;
    for (const t of list) {
      const o = t * 6;
      const ax = T[o], az = T[o + 1], bx = T[o + 2], bz = T[o + 3], cx = T[o + 4], cz = T[o + 5];
      const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (det === 0) continue;
      const wa = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det;
      const wb = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
      const wc = 1 - wa - wb;
      if (wa < -1e-9 || wb < -1e-9 || wc < -1e-9) continue;
      const s = M[t * 4];
      if (this.surface >= 0 && (s === SURFACE_OUTER || this.surface !== SURFACE_OUTER)) continue;
      this.surface = s;
      this.d = wa * M[t * 4 + 1] + wb * M[t * 4 + 2] + wc * M[t * 4 + 3];
    }
    return this.surface >= 0;
  }
}

interface TriangleGrid {
  tris: Float64Array;
  meta: Float32Array;
  cells: Map<number, number[]>;
}

function buildGrid(tile: SurfaceTile): TriangleGrid {
  const tris: number[] = [];
  const meta: number[] = [];
  const cells = new Map<number, number[]>();
  for (const poly of tile.polys) {
    poly.tris ??= triangulate(poly);
    const xz = poly.xz, t3 = poly.tris;
    for (let t = 0; t < t3.length; t += 3) {
      const i = t3[t], j = t3[t + 1], k = t3[t + 2];
      const n = tris.length / 6;
      tris.push(xz[i * 2], xz[i * 2 + 1], xz[j * 2], xz[j * 2 + 1], xz[k * 2], xz[k * 2 + 1]);
      meta.push(poly.surface, poly.d[i], poly.d[j], poly.d[k]);
      const x0 = Math.floor(Math.min(xz[i * 2], xz[j * 2], xz[k * 2]) / INDEX_CELL), x1 = Math.floor(Math.max(xz[i * 2], xz[j * 2], xz[k * 2]) / INDEX_CELL);
      const z0 = Math.floor(Math.min(xz[i * 2 + 1], xz[j * 2 + 1], xz[k * 2 + 1]) / INDEX_CELL), z1 = Math.floor(Math.max(xz[i * 2 + 1], xz[j * 2 + 1], xz[k * 2 + 1]) / INDEX_CELL);
      for (let cz = z0; cz <= z1; cz++) {
        for (let cx = x0; cx <= x1; cx++) {
          const key = cx * 65536 + cz;
          let list = cells.get(key);
          if (!list) cells.set(key, (list = []));
          list.push(n);
        }
      }
    }
  }
  return { tris: new Float64Array(tris), meta: new Float32Array(meta), cells };
}
