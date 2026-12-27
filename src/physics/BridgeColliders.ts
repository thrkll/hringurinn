/**
 * Solid bridge decks near the car: for every loaded bridge (RoadNetwork.bridges) within
 * config.bridges.collideRadius, a triangle-mesh strip across the deck at its heights (the deck
 * stands above the carved ground, so the terrain heightfield alone would drop the car into the
 * river) and thin boxes along both parapets (not where a parapet lies on another deck of the same
 * structure). Rebuilt after the car moves rebuildDistance metres or
 * when bridges load.
 */
import type * as RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { config } from '../config.ts';
import { KERB_WIDTH, RAILING_HEIGHT } from '../terrain/bridges.ts';
import type { RoadNetwork } from '../terrain/RoadNetwork.ts';
import { edgeOpen, type Bridge } from '../terrain/roads.ts';

/** Parapet box length (metres). */
const PIECE = 4;
/** Approach slab beyond each abutment: length and how far it sinks (m). */
const SLAB_LENGTH = 3;
const SLAB_DROP = 0.3;

export class BridgeColliders {
  private readonly roads: RoadNetwork;
  private physics: { R: typeof RAPIER.default; world: RAPIER.World } | null = null;
  private readonly colliders = new Map<Bridge, RAPIER.Collider[]>();
  private lastX = Infinity;
  private lastZ = Infinity;
  private lastCount = -1;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly ax = new THREE.Vector3();
  private readonly ay = new THREE.Vector3();
  private readonly az = new THREE.Vector3();

  constructor(roads: RoadNetwork) {
    this.roads = roads;
  }

  setPhysics(R: typeof RAPIER.default, world: RAPIER.World): void {
    this.physics = { R, world };
  }

  get colliderCount(): number {
    let n = 0;
    for (const list of this.colliders.values()) n += list.length;
    return n;
  }

  /** Call every frame with the car's scene position; `force` rebuilds now (after a teleport). */
  update(x: number, z: number, force = false): void {
    if (!this.physics) return;
    const index = this.roads.bridges;
    const gx = x + this.roads.offsetX, gz = z + this.roads.offsetZ;
    if (!force && index.count === this.lastCount && Math.hypot(gx - this.lastX, gz - this.lastZ) < config.bridges.rebuildDistance) return;
    this.lastX = gx;
    this.lastZ = gz;
    this.lastCount = index.count;
    const { world } = this.physics;
    const r = config.bridges.collideRadius;
    const wanted = new Set<Bridge>();
    for (const b of index.bridges) {
      if (b.maxX < gx - r || b.minX > gx + r || b.maxZ < gz - r || b.minZ > gz + r) continue;
      wanted.add(b);
      if (!this.colliders.has(b)) this.colliders.set(b, this.build(b));
    }
    for (const [b, list] of this.colliders) {
      if (wanted.has(b)) continue;
      for (const c of list) world.removeCollider(c, false);
      this.colliders.delete(b);
    }
  }

  private build(b: Bridge): RAPIER.Collider[] {
    const { R, world } = this.physics!;
    const ox = this.roads.offsetX, oz = this.roads.offsetZ;
    const n = b.xs.length;
    if (n < 2) return [];
    const half = b.width / 2;
    const verts = new Float32Array(n * 6);
    const idx = new Uint32Array((n - 1) * 6);
    const lx = new Float64Array(n), lz = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const a = Math.max(0, k - 1), c = Math.min(n - 1, k + 1);
      let tx = b.xs[c] - b.xs[a], tz = b.zs[c] - b.zs[a];
      const l = Math.hypot(tx, tz) || 1;
      tx /= l;
      tz /= l;
      lx[k] = tz; // the left normal (side 1 below)
      lz[k] = -tx;
      const x = b.xs[k] - ox, z = b.zs[k] - oz, y = b.ys[k];
      verts.set([x + lx[k] * half, y, z + lz[k] * half, x - lx[k] * half, y, z - lz[k] * half], k * 6);
      if (k + 1 < n) {
        const v = k * 2; // counter-clockwise seen from above

        idx.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], k * 6);
      }
    }
    const out: RAPIER.Collider[] = [];
    const deck = R.ColliderDesc.trimesh(verts, idx, R.TriMeshFlags.FIX_INTERNAL_EDGES).setFriction(0.9);
    out.push(world.createCollider(deck));
    // Approach slabs: at each abutment the deck runs on SLAB_LENGTH, sinking SLAB_DROP, under the
    // ground (which the pipeline seats at the deck's height there), so a wheel arriving a little
    // low on the coarse terrain grid rides up onto the deck instead of slipping under its edge.
    for (const [k, k1, bit] of [[0, 1, 1], [n - 1, n - 2, 2]]) {
      if (b.inner & bit) continue;
      let tx = b.xs[k] - b.xs[k1], tz = b.zs[k] - b.zs[k1];
      const l = Math.hypot(tx, tz) || 1;
      tx /= l;
      tz /= l;
      const x = b.xs[k] - ox, z = b.zs[k] - oz, y = b.ys[k];
      const fx = x + tx * SLAB_LENGTH, fz = z + tz * SLAB_LENGTH, fy = y - SLAB_DROP;
      const sv = new Float32Array([
        x + lx[k] * half, y, z + lz[k] * half, x - lx[k] * half, y, z - lz[k] * half,
        fx + lx[k] * half, fy, fz + lz[k] * half, fx - lx[k] * half, fy, fz - lz[k] * half,
      ]);
      // Counter-clockwise seen from above: the slab's outward direction flips the winding.
      const si = bit === 2 ? new Uint32Array([0, 1, 2, 1, 3, 2]) : new Uint32Array([0, 2, 1, 1, 2, 3]);
      out.push(world.createCollider(R.ColliderDesc.trimesh(sv, si).setFriction(0.9)));
    }
    // Parapets: boxes over the kerb, from the deck to the railing's top, except where the edge lies
    // on another deck of the structure (a ramp joining on the bridge).
    const lateral = half - KERB_WIDTH / 2;
    for (const side of [1, -1]) {
      for (let k = 0; k + 1 < n; k++) {
        const len = b.cum[k + 1] - b.cum[k];
        const pieces = Math.max(1, Math.ceil(len / PIECE));
        for (let j = 0; j < pieces; j++) {
          const t0 = j / pieces, t1 = (j + 1) / pieces;
          if (edgeOpen(b, side, b.cum[k] + len * (t0 + t1) / 2)) continue;
          const nx0 = lx[k] + (lx[k + 1] - lx[k]) * t0, nz0 = lz[k] + (lz[k + 1] - lz[k]) * t0;
          const nx1 = lx[k] + (lx[k + 1] - lx[k]) * t1, nz1 = lz[k] + (lz[k + 1] - lz[k]) * t1;
          const x0 = b.xs[k] + (b.xs[k + 1] - b.xs[k]) * t0 - ox + side * lateral * nx0;
          const z0 = b.zs[k] + (b.zs[k + 1] - b.zs[k]) * t0 - oz + side * lateral * nz0;
          const x1 = b.xs[k] + (b.xs[k + 1] - b.xs[k]) * t1 - ox + side * lateral * nx1;
          const z1 = b.zs[k] + (b.zs[k + 1] - b.zs[k]) * t1 - oz + side * lateral * nz1;
          const y0 = b.ys[k] + (b.ys[k + 1] - b.ys[k]) * t0, y1 = b.ys[k] + (b.ys[k + 1] - b.ys[k]) * t1;
          const c = this.box(R, x0, y0, z0, x1, y1, z1);
          if (c) out.push(world.createCollider(c));
        }
      }
    }
    return out;
  }

  private box(R: typeof RAPIER.default, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): RAPIER.ColliderDesc | null {
    const len = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    if (len < 0.05) return null;
    const ax = this.ax.set(x1 - x0, y1 - y0, z1 - z0).divideScalar(len);
    const ay = this.ay.set(0, 1, 0).addScaledVector(ax, -ax.y).normalize();
    const az = this.az.crossVectors(ax, ay);
    this.q.setFromRotationMatrix(this.m.makeBasis(ax, ay, az));
    return R.ColliderDesc.cuboid(len / 2 + 0.05, RAILING_HEIGHT / 2, KERB_WIDTH / 2)
      .setTranslation((x0 + x1) / 2, (y0 + y1) / 2 + RAILING_HEIGHT / 2, (z0 + z1) / 2)
      .setRotation({ x: this.q.x, y: this.q.y, z: this.q.z, w: this.q.w })
      .setFriction(0.3);
  }
}
