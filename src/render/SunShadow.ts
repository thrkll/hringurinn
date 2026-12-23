/**
 * Terrain sun shadows without shadow maps: mountains shade the valleys behind them when the sun
 * is low. A height grid around the camera (config.sky.shadow: about 20 km across at 40 m) is
 * sampled from the loaded terrain a few rows per frame, then one line sweep away from the sun
 * finds, for every point, the highest shadow line that the terrain towards the sun casts over it
 * (horizon mapping by line sweep; see R. Reusser, "Line-sweep terrain lighting",
 * https://rreusser.github.io/notebooks/line-sweep-terrain-lighting/). The result is one small
 * texture: Atmosphere.patchShader scales the sun's light by it in every hazed material, and the
 * car reads it at its position (shadowAt).
 *
 * Sweep: with the sun towards horizontal direction s, process the grid from the sun's side,
 * column by column (or row by row, whichever axis s is closer to). The shadow height at p is
 * max(h(p), shadowHeight(p + s·step) − step·tan(elevation)), the upstream value interpolated
 * between two cells of the previous column. O(cells); a few milliseconds for 512².
 *
 * Fine relief (10 m) is still shaded by the normal lighting; this adds the large shadows.
 */
import * as THREE from 'three';
import { config } from '../config.ts';

export class SunShadow {
  readonly texture: THREE.DataTexture;
  /** For the shaders: x0, z0 of the grid (scene metres), 1 / extent, and 1 when active. */
  readonly rect = new THREE.Vector4(0, 0, 1, 0);
  private readonly n: number;
  private readonly cell: number;
  private readonly heightAt: (x: number, z: number) => number | null;
  /** Active heights (swept), the heights being sampled, and the shadow heights. */
  private heights: Float32Array;
  private sampling: Float32Array;
  private readonly shade: Float32Array;
  private readonly data: Uint8Array;
  // Grid origin (scene coordinates) of the active heights and of the sampling in progress.
  private x0 = 0;
  private z0 = 0;
  private sx0 = 0;
  private sz0 = 0;
  private row = -1; // next row to sample, -1 when not sampling
  private haveHeights = false;
  private age = 0;
  // The sun the shadows were swept for.
  private readonly sun = new THREE.Vector3(0, -1, 0);
  private readonly wanted = new THREE.Vector3(0, 1, 0);
  private dirty = false;

  constructor(heightAt: (x: number, z: number) => number | null) {
    const c = config.sky.shadow;
    this.n = c.size;
    this.cell = c.cell;
    this.heightAt = heightAt;
    this.heights = new Float32Array(this.n * this.n);
    this.sampling = new Float32Array(this.n * this.n);
    this.shade = new Float32Array(this.n * this.n);
    this.data = new Uint8Array(this.n * this.n).fill(255);
    this.texture = new THREE.DataTexture(this.data, this.n, this.n, THREE.RedFormat, THREE.UnsignedByteType);
    this.texture.magFilter = this.texture.minFilter = THREE.LinearFilter;
    this.texture.wrapS = this.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.texture.needsUpdate = true;
    this.rect.z = 1 / (this.n * this.cell);
  }

  /** The direction towards the sun (unit vector, y up); re-swept when it has moved noticeably. */
  setSun(dir: THREE.Vector3): void {
    this.wanted.copy(dir);
    if (this.wanted.dot(this.sun) < Math.cos(config.sky.shadow.resweepDegrees * Math.PI / 180)) this.dirty = true;
  }

  /** Call once per frame: samples heights around the camera (a few rows) and re-sweeps when needed. */
  update(dt: number, camX: number, camZ: number): void {
    const c = config.sky.shadow;
    if (!c.enabled) {
      this.rect.w = 0;
      return;
    }
    this.age += dt;
    const extent = this.n * this.cell;
    if (this.row < 0) {
      const off = Math.hypot(camX - (this.x0 + extent / 2), camZ - (this.z0 + extent / 2));
      // Re-sample when the camera has moved away, and now and then while finer tiles stream in.
      if (!this.haveHeights || off > c.recentre || this.age > c.refreshSeconds) {
        this.sx0 = Math.round(camX / this.cell) * this.cell - extent / 2;
        this.sz0 = Math.round(camZ / this.cell) * this.cell - extent / 2;
        this.row = 0;
        this.age = 0;
      }
    }
    if (this.row >= 0) {
      const n = this.n, cell = this.cell, h = this.sampling;
      const end = Math.min(n, this.row + c.rowsPerFrame);
      for (let j = this.row; j < end; j++) {
        const z = this.sz0 + (j + 0.5) * cell;
        for (let i = 0; i < n; i++) h[j * n + i] = this.heightAt(this.sx0 + (i + 0.5) * cell, z) ?? -1e4;
      }
      this.row = end;
      if (end === n) {
        // Swap in the new heights.
        const t = this.heights;
        this.heights = this.sampling;
        this.sampling = t;
        this.x0 = this.sx0;
        this.z0 = this.sz0;
        this.row = -1;
        this.haveHeights = true;
        this.dirty = true;
      }
    }
    if (this.dirty && this.haveHeights) this.sweep();
  }

  /** Floating origin: the grid is in scene coordinates. */
  shift(dx: number, dz: number): void {
    this.x0 -= dx;
    this.z0 -= dz;
    this.sx0 -= dx;
    this.sz0 -= dz;
    this.rect.x = this.x0;
    this.rect.y = this.z0;
  }

  /** Sunlight at scene (x, z), 0 (shadow) to 1 (lit), as the shaders see it. */
  shadowAt(x: number, z: number): number {
    if (this.rect.w === 0) return 1;
    const n = this.n;
    const fi = (x - this.x0) / this.cell - 0.5, fj = (z - this.z0) / this.cell - 0.5;
    if (fi < 0 || fj < 0 || fi >= n - 1 || fj >= n - 1) return 1;
    const i = Math.floor(fi), j = Math.floor(fj), u = fi - i, v = fj - j, d = this.data, k = j * n + i;
    const a = d[k] + (d[k + 1] - d[k]) * u;
    const b = d[k + n] + (d[k + n + 1] - d[k + n]) * u;
    return (a + (b - a) * v) / 255;
  }

  private sweep(): void {
    this.dirty = false;
    this.sun.copy(this.wanted);
    const c = config.sky.shadow;
    const n = this.n, h = this.heights, s = this.shade, out = this.data;
    const len = Math.hypot(this.sun.x, this.sun.z);
    const tanE = this.sun.y / Math.max(len, 1e-6);
    if (this.sun.y <= 0.005) {
      // The sun at or below the horizon: its light is already gone; no shadows to draw.
      out.fill(255);
    } else {
      const sx = this.sun.x / Math.max(len, 1e-6), sz = this.sun.z / Math.max(len, 1e-6);
      const alongX = Math.abs(sx) >= Math.abs(sz);
      // Major axis: step one cell along it towards the sun; the minor axis moves by `slope` cells.
      const major = alongX ? sx : sz;
      const slope = (alongX ? sz : sx) / Math.abs(major);
      const dir = major > 0 ? 1 : -1;
      const drop = (this.cell / Math.abs(major)) * tanE;
      const first = dir > 0 ? n - 1 : 0;
      for (let a = first; a >= 0 && a < n; a -= dir) {
        const up = a + dir; // the line one step towards the sun
        for (let b = 0; b < n; b++) {
          const k = alongX ? b * n + a : a * n + b;
          let hs = h[k];
          if (up >= 0 && up < n) {
            const fb = b + slope;
            const b0 = Math.floor(fb);
            if (b0 >= 0 && b0 + 1 < n) {
              const t = fb - b0;
              const k0 = alongX ? b0 * n + up : up * n + b0;
              const k1 = alongX ? k0 + n : k0 + 1;
              const prev = s[k0] + (s[k1] - s[k0]) * t - drop;
              if (prev > hs) hs = prev;
            }
          }
          s[k] = hs;
        }
      }
      const soft = c.softness;
      for (let k = 0; k < n * n; k++) {
        const d = s[k] - h[k];
        out[k] = d <= 0 ? 255 : d >= soft ? 0 : Math.round(255 * (1 - d / soft));
      }
    }
    this.texture.needsUpdate = true;
    this.rect.x = this.x0;
    this.rect.y = this.z0;
    this.rect.w = 1;
  }
}
