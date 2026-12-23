/**
 * Town ground (pipeline/build_ground.py → <region>/ground/{x}_{y}.json, one file per root tile):
 * OpenStreetMap areas (lawns, paved car parks and squares, gravel lots) triangulated for the
 * ground map (src/render/GroundMap.ts), and the soft margins around building footprints (gardens,
 * yards and contact shading). Pure module (no Three.js, no DOM): used by a worker and the tests.
 * Coordinates are grid metres (x east, z south of the grid origin).
 */
import earcut from 'earcut';
import type { BuildingSet } from './buildings.ts';

export interface GroundFile {
  version: number;
  classes: string[];
  /** [class, x0, z0, x1, z1, ...] in decimetres. */
  areas: number[][];
}

/** The ground map's classes, in channel order (R, G, B); a halo can also be NONE (contact only). */
export const GROUND_CLASSES = ['lawn', 'paved', 'gravel'] as const;
export const GROUND_NONE = 3;

/**
 * Triangles for the ground map: per vertex (x, z, distance, code), 3 vertices per triangle.
 * code = class × 100 + reach: reach 0 for an area (filled), else a halo that fades out by `reach`
 * metres from the wall (distance = metres from the wall).
 */
export interface GroundMesh {
  vertices: Float32Array;
  count: number;
}

/** Triangulates a ground file's areas (earcut). Classes the game does not know are dropped. */
export function triangulateGround(file: GroundFile): GroundMesh {
  const map = file.classes.map((c) => GROUND_CLASSES.indexOf(c as (typeof GROUND_CLASSES)[number]));
  const out: number[] = [];
  for (const a of file.areas) {
    const cls = map[a[0]] ?? -1;
    if (cls < 0) continue;
    const flat = new Array<number>(a.length - 1);
    for (let k = 1; k < a.length; k++) flat[k - 1] = a[k] / 10;
    const tris = earcut(flat);
    for (const t of tris) out.push(flat[2 * t], flat[2 * t + 1], 0, cls * 100);
  }
  const vertices = new Float32Array(out);
  return { vertices, count: vertices.length / 4 };
}

/** What surrounds a building kind: class (or 'none') and how far it reaches (m). */
export type HaloSpec = Record<string, readonly [string, number]>;

/**
 * Margins around the given buildings: per wall, a band from 0.5 m inside the wall out to
 * max(reach, contact) metres, widened at the ends by the same amount so corners are covered.
 * Positions are relative to (originX, originZ). Same vertex layout as GroundMesh.
 */
export function buildingHalo(set: BuildingSet, ids: readonly number[], halo: HaloSpec, contact: number,
  originX: number, originZ: number): GroundMesh {
  let edges = 0;
  for (const i of ids) edges += set.start[i + 1] - set.start[i];
  const v = new Float32Array(edges * 6 * 4);
  let o = 0;
  const put = (x: number, z: number, d: number, code: number) => {
    v[o++] = x - originX; v[o++] = z - originZ; v[o++] = d; v[o++] = code;
  };
  for (const i of ids) {
    const spec = halo[set.kinds[set.kind[i]]] ?? halo.house;
    const cls = spec[0] === 'none' ? GROUND_NONE : GROUND_CLASSES.indexOf(spec[0] as (typeof GROUND_CLASSES)[number]);
    const reach = Math.min(99, Math.max(spec[1], contact));
    const code = (cls < 0 ? GROUND_NONE : cls) * 100 + (spec[0] === 'none' ? contact : Math.max(spec[1], 0.5));
    const s = set.start[i], e = set.start[i + 1], n = e - s;
    for (let k = 0; k < n; k++) {
      const a = s + k, b = s + ((k + 1) % n);
      const ax = set.xs[a], az = set.zs[a], bx = set.xs[b], bz = set.zs[b];
      const dx = bx - ax, dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 1e-3) continue;
      const tx = dx / len, tz = dz / len;
      const nx = -tz, nz = tx; // outward (the ring is counter-clockwise seen from above)
      // Inner edge 0.5 m under the wall; outer edge `reach` out, `reach` beyond each end.
      const iax = ax - nx * 0.5, iaz = az - nz * 0.5, ibx = bx - nx * 0.5, ibz = bz - nz * 0.5;
      const oax = ax + (nx - tx) * reach, oaz = az + (nz - tz) * reach;
      const obx = bx + (nx + tx) * reach, obz = bz + (nz + tz) * reach;
      put(iax, iaz, 0, code); put(ibx, ibz, 0, code); put(obx, obz, reach, code);
      put(iax, iaz, 0, code); put(obx, obz, reach, code); put(oax, oaz, reach, code);
    }
  }
  return { vertices: v.subarray(0, o), count: o / 4 };
}
