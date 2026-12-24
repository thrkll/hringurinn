/**
 * Growing vertex and index lists for the procedural meshes built in the tile worker (road
 * furniture, bridges): positions, normals, linear vertex colours (0–255) and a per-vertex glow
 * code (FurnitureMaterial). Pure: no Three.js or DOM.
 */

export const NO_GLOW = [0, 0, 0, 0];

export class Builder {
  pos: number[] = [];
  nrm: number[] = [];
  col: number[] = [];
  glow: number[] = [];
  idx: number[] = [];

  vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, c: readonly number[], g: number): number {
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
  face(q: number[], nx: number, ny: number, nz: number, c: readonly number[], g: readonly number[] = NO_GLOW): void {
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
  box(x: number, z: number, y0: number, y1: number, ax: number, az: number, ha: number, hb: number, c: readonly number[], top: boolean): void {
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

  /**
   * A beam of square section `w` between two points (four sides, open ends), for cables,
   * hangers and braces. Its sides face up/down and left/right of its direction (or the
   * horizontal axes when it is vertical).
   */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, w: number, c: readonly number[]): void {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) return;
    const tx = dx / len, ty = dy / len, tz = dz / len;
    // u: horizontal, across the beam; v = t × u.
    let ux = -tz, uz = tx, uy = 0;
    const ul = Math.hypot(ux, uz);
    if (ul < 1e-3) {
      ux = 1;
      uz = 0;
    } else {
      ux /= ul;
      uz /= ul;
    }
    const vx = ty * uz - tz * uy, vy = tz * ux - tx * uz, vz = tx * uy - ty * ux;
    const h = w / 2;
    const ox = [ux + vx, -ux + vx, -ux - vx, ux - vx], oy = [uy + vy, -uy + vy, -uy - vy, uy - vy], oz = [uz + vz, -uz + vz, -uz - vz, uz - vz];
    const nx = [vx, -ux, -vx, ux], ny = [vy, -uy, -vy, uy], nz = [vz, -uz, -vz, uz];
    for (let s = 0; s < 4; s++) {
      const t = (s + 1) % 4;
      this.face(
        [ax + ox[s] * h, ay + oy[s] * h, az + oz[s] * h, bx + ox[s] * h, by + oy[s] * h, bz + oz[s] * h, bx + ox[t] * h, by + oy[t] * h, bz + oz[t] * h, ax + ox[t] * h, ay + oy[t] * h, az + oz[t] * h],
        nx[s], ny[s], nz[s], c,
      );
    }
  }
}

/** Samples along a line inside a tile (tile-local metres): position, height, arc length, unit direction. */
export interface Samples {
  x: number[];
  z: number[];
  y: number[];
  s: number[];
  tx: number[];
  tz: number[];
}

/**
 * Pieces of a polyline (grid metres) inside the tile square [0, size]² of a tile whose north-west
 * corner is (offsetX, offsetZ), sampled at most `step` metres apart and at every vertex, with
 * heights from `y(k, t)` (vertex k, fraction t towards k + 1).
 */
export function clipLine(
  xs: ArrayLike<number>,
  zs: ArrayLike<number>,
  cum: ArrayLike<number>,
  size: number,
  offsetX: number,
  offsetZ: number,
  step: number,
  y: (x: number, z: number, k: number, t: number) => number,
): Samples[] {
  const pieces: Samples[] = [];
  let cur: Samples | null = null;
  for (let k = 0; k + 1 < xs.length; k++) {
    const ax = xs[k] - offsetX, az = zs[k] - offsetZ;
    const dx = xs[k + 1] - xs[k], dz = zs[k + 1] - zs[k];
    const len = cum[k + 1] - cum[k];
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
    const steps = Math.max(1, Math.ceil(((t1 - t0) * len) / step));
    for (let j = cur.x.length > 0 ? 1 : 0; j <= steps; j++) {
      const t = t0 + ((t1 - t0) * j) / steps;
      const x = ax + dx * t, z = az + dz * t;
      let tx = dx / len, tz = dz / len;
      if (t === 1 && k + 2 < xs.length) {
        // At a vertex: the mean of both directions, so neighbouring tiles agree.
        const l2 = cum[k + 2] - cum[k + 1] || 1;
        tx += (xs[k + 2] - xs[k + 1]) / l2;
        tz += (zs[k + 2] - zs[k + 1]) / l2;
        const l = Math.hypot(tx, tz) || 1;
        tx /= l;
        tz /= l;
      }
      cur.x.push(x);
      cur.z.push(z);
      cur.y.push(y(x, z, k, t));
      cur.s.push(cum[k] + len * t);
      cur.tx.push(tx);
      cur.tz.push(tz);
    }
    if (t1 < 1) cur = null;
  }
  return pieces.filter((q) => q.x.length >= 2);
}
