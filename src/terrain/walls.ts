/**
 * Retaining walls beside roads (pipeline: demtiles/roads.py wall_lines). Where the ground beside a
 * road's corridor lies well above it (a cutting) or below it (an embankment), the pipeline ends the
 * corridor in a one-cell step on that side and writes a wall: a face line with its top height, and
 * the far edge of a level cap over the step at that height. Here each wall becomes a vertical
 * concrete face from its top down into the tile's ground (so it meets the ground at every level of
 * detail), the cap, and end faces, built in the tile worker into the furniture mesh with the bridges.
 * Visual only: the car drives on the heightfield's step. Pure: no Three.js or DOM.
 */
import { sampleGrid } from './heightGrid.ts';
import type { Builder } from './meshBuilder.ts';

export interface Wall {
  /** Road id (the road file's), and +1 a cut (ground above the road), -1 a fill (road above). */
  road: number;
  kind: number;
  /** Face line (grid metres, x east, z south), top height, and the cap's far edge, per vertex. */
  xs: Float64Array;
  zs: Float64Array;
  tops: Float64Array;
  bxs: Float64Array;
  bzs: Float64Array;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

/** A wall in a road file: road id, kind, and per vertex face x, z (dm), top (cm), cap edge x, z (dm), delta coded. */
export interface RawWall {
  r: number;
  k: number;
  p: number[];
}

export function parseWalls(raw: readonly RawWall[]): Wall[] {
  const walls: Wall[] = [];
  for (const w of raw) {
    const n = Math.floor(w.p.length / 5);
    if (n < 2) continue;
    const xs = new Float64Array(n), zs = new Float64Array(n), tops = new Float64Array(n), bxs = new Float64Array(n), bzs = new Float64Array(n);
    let x = 0, z = 0, t = 0, bx = 0, bz = 0;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      x += w.p[5 * i];
      z += w.p[5 * i + 1];
      t += w.p[5 * i + 2];
      bx += w.p[5 * i + 3];
      bz += w.p[5 * i + 4];
      xs[i] = x / 10;
      zs[i] = z / 10;
      tops[i] = t / 100;
      bxs[i] = bx / 10;
      bzs[i] = bz / 10;
      minX = Math.min(minX, xs[i], bxs[i]);
      maxX = Math.max(maxX, xs[i], bxs[i]);
      minZ = Math.min(minZ, zs[i], bzs[i]);
      maxZ = Math.max(maxZ, zs[i], bzs[i]);
    }
    walls.push({ road: w.r, kind: w.k, xs, zs, tops, bxs, bzs, minX, minZ, maxX, maxZ });
  }
  return walls;
}

export interface WallParams {
  tileCells: number;
  apron: number;
  cellSize: number;
  /** The tile's north-west corner relative to the grid origin (metres). */
  offsetX: number;
  offsetZ: number;
  /** Linear RGB of the face; the cap is drawn a little darker. */
  colour: readonly number[];
  /** How far the face reaches below the ground (metres). */
  sink: number;
}

const CAP_SHADE = 0.85;

/**
 * Emits the walls' segments whose midpoint lies on this tile (so each is drawn once per level),
 * in tile-local metres like the bridges.
 */
export function emitWalls(out: Builder, walls: readonly Wall[], h: Float32Array, p: WallParams): void {
  const size = p.tileCells * p.cellSize;
  const inv = 1 / p.cellSize;
  const ground = (x: number, z: number) => sampleGrid(h, p.tileCells, p.apron, x * inv, z * inv);
  const c = p.colour;
  const cap = [c[0] * CAP_SHADE, c[1] * CAP_SHADE, c[2] * CAP_SHADE];
  const ox = p.offsetX, oz = p.offsetZ;
  for (const w of walls) {
    if (w.maxX < ox - 1 || w.minX > ox + size + 1 || w.maxZ < oz - 1 || w.minZ > oz + size + 1) continue;
    const n = w.xs.length;
    for (let k = 0; k + 1 < n; k++) {
      const mx = (w.xs[k] + w.xs[k + 1]) / 2 - ox, mz = (w.zs[k] + w.zs[k + 1]) / 2 - oz;
      if (mx < 0 || mx >= size || mz < 0 || mz >= size) continue;
      const ax = w.xs[k] - ox, az = w.zs[k] - oz, bx = w.xs[k + 1] - ox, bz = w.zs[k + 1] - oz;
      const ta = w.tops[k], tb = w.tops[k + 1];
      const cax = w.bxs[k] - ox, caz = w.bzs[k] - oz, cbx = w.bxs[k + 1] - ox, cbz = w.bzs[k + 1] - oz;
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 1e-3) continue;
      const tx = (bx - ax) / len, tz = (bz - az) / len;
      // The face looks away from the cap (out over a fill's drop, into a cutting from its far side).
      let nx = tz, nz = -tx;
      if (nx * (ax - cax) + nz * (az - caz) < 0) {
        nx = -nx;
        nz = -nz;
      }
      const ga = Math.min(ground(ax, az), ta) - p.sink, gb = Math.min(ground(bx, bz), tb) - p.sink;
      out.face([ax, ta, az, bx, tb, bz, bx, gb, bz, ax, ga, az], nx, 0, nz, c);
      out.face([ax, ta, az, bx, tb, bz, cbx, tb, cbz, cax, ta, caz], 0, 1, 0, cap);
      if (k === 0) endFace(out, ax, az, cax, caz, ta, ga, ground(cax, caz) - p.sink, -tx, -tz, c);
      if (k + 2 === n) endFace(out, bx, bz, cbx, cbz, tb, gb, ground(cbx, cbz) - p.sink, tx, tz, c);
    }
  }
}

/** The end of a wall: face top and bottom to the cap's far edge, down to the ground. */
function endFace(out: Builder, fx: number, fz: number, cx: number, cz: number, top: number, fb: number, cb: number, nx: number, nz: number, c: readonly number[]): void {
  out.face([fx, top, fz, cx, top, cz, cx, Math.min(cb, top), cz, fx, fb, fz], nx, 0, nz, c);
}
