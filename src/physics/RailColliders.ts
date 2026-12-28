/**
 * Solid guard rails near the car: thin fixed boxes along the rails (pipeline/build_rails.py),
 * placed beside the roads by the same rule as the drawn rails (furniture.ts placeRails, here with
 * the main thread's RoadNetwork). The rail files of the root tiles near the car are fetched once
 * (they are small); boxes are kept within config.furniture.rails.collideRadius of the car and
 * rebuilt after it moves rebuildDistance metres. Heights come from the finest loaded terrain,
 * the same surface as the physics heightfield.
 */
import type * as RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { config } from '../config.ts';
import type { GeoReference } from '../geo/GeoReference.ts';
import { parseRailFile, placeRails, RAIL_DECK_MARGIN, type PlaceRailOptions, type RailLine } from '../terrain/furniture.ts';
import type { HeightSampler } from '../terrain/HeightSampler.ts';
import { rootDistance, type TerrainManifest, type TileIndex } from '../terrain/manifest.ts';
import type { RoadNetwork } from '../terrain/RoadNetwork.ts';

/** Rail placement for a region, the same for the drawn rails (tileWorker) and their colliders. */
export function railOptions(manifest: TerrainManifest): Omit<PlaceRailOptions, 'skip' | 'onOther'> {
  const r = config.furniture.rails;
  return {
    clearance: r.clearance,
    step: r.step,
    maxPush: r.maxPush,
    minPiece: r.minPiece,
    medianHalf: r.medianHalf,
    oneWay: (manifest.roads?.classes ?? []).map((c) => r.oneWay.includes(c.name)),
    keepMedians: !!manifest.surfaces && config.roads.surfaces,
  };
}

/** Box length along a rail (metres). */
const PIECE = 4;

export class RailColliders {
  private readonly index: TileIndex;
  private readonly geo: GeoReference;
  private readonly sampler: HeightSampler;
  private readonly roads: RoadNetwork;
  private physics: { R: typeof RAPIER.default; world: RAPIER.World } | null = null;
  /** Rail files by root key: null while loading or waiting for that root's roads. */
  private readonly files = new Map<number, RailLine[] | null>();
  private readonly pending = new Map<number, RailLine[]>();
  /** Placed rails by id (a rail crossing roots is in several files). */
  private readonly rails = new Map<number, RailLine>();
  private readonly colliders = new Map<string, RAPIER.Collider>();
  private lastX = Infinity;
  private lastZ = Infinity;
  private dirty = false;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly ax = new THREE.Vector3();
  private readonly ay = new THREE.Vector3();
  private readonly az = new THREE.Vector3();

  constructor(index: TileIndex, geo: GeoReference, sampler: HeightSampler, roads: RoadNetwork) {
    this.index = index;
    this.geo = geo;
    this.sampler = sampler;
    this.roads = roads;
  }

  setPhysics(R: typeof RAPIER.default, world: RAPIER.World): void {
    this.physics = { R, world };
  }

  get colliderCount(): number {
    return this.colliders.size;
  }

  /** Call every frame with the car's scene position. */
  update(x: number, z: number): void {
    const { grid, tiling } = this.index.manifest;
    if (!this.physics || !this.index.manifest.rails) return;
    const gx = this.geo.projectedX(x) - grid.originX;
    const gz = grid.originY - this.geo.projectedY(z);
    const radius = config.furniture.rails.collideRadius;
    const size = grid.resolution * tiling.tileCells * 2 ** this.index.rootLevel;
    // Files of the roots within reach.
    for (let ry = Math.floor((gz - radius) / size); ry <= Math.floor((gz + radius) / size); ry++) {
      for (let rx = Math.floor((gx - radius) / size); rx <= Math.floor((gx + radius) / size); rx++) {
        const key = rx * 65536 + ry;
        if (this.files.has(key)) continue;
        const url = this.index.railFileUrl(rx, ry);
        this.files.set(key, url ? null : []);
        if (url) {
          fetch(url)
            .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
            .then((raw) => this.pending.set(key, parseRailFile(raw).rails))
            .catch((err) => {
              console.warn(`Guard rails ${url} failed: ${err instanceof Error ? err.message : err}`);
              this.files.delete(key); // retried later
            });
        }
      }
    }
    // Place loaded files once their roads are in (rails keep clear of the drawn roads; App loads
    // the roads around the car, farther than the rails are wanted).
    for (const [key, rails] of this.pending) {
      const rx = Math.floor(key / 65536), ry = key % 65536;
      const cx = this.geo.localX(grid.originX + (rx + 0.5) * size), cz = this.geo.localZ(grid.originY - (ry + 0.5) * size);
      if (!this.roads.loadedAt(cx, cz)) continue;
      const roads = this.roads;
      const placed = placeRails(rails, (px, pz, out) => {
        if (!roads.query(px - roads.offsetX, pz - roads.offsetZ, 20)) return false;
        out[0] = roads.nearX + roads.offsetX;
        out[1] = roads.nearZ + roads.offsetZ;
        out[2] = roads.halfWidths[roads.roadClass] ?? 3;
        out[3] = roads.roadClass;
        return true;
      }, {
        ...railOptions(this.index.manifest),
        skip: (px, pz) => Number.isFinite(roads.deckAt(px - roads.offsetX, pz - roads.offsetZ, RAIL_DECK_MARGIN)),
        onOther: (px, pz) => {
          const sx = px - roads.offsetX, sz = pz - roads.offsetZ;
          if (!roads.query(sx, sz, 20)) return false;
          return roads.query(sx, sz, 20, NaN, roads.roadId) && roads.distance < (roads.halfWidths[roads.roadClass] ?? 3) - 0.3;
        },
      });
      for (const r of placed) if (!this.rails.has(r.id)) this.rails.set(r.id, r);
      this.files.set(key, placed);
      this.pending.delete(key);
      this.dirty = true;
    }
    if (!this.dirty && Math.hypot(gx - this.lastX, gz - this.lastZ) < config.furniture.rails.rebuildDistance) return;
    this.rebuild(gx, gz, radius);
    // Keep the rails of roots near the car only (overlay data is dropped far away elsewhere too).
    for (const [key, rails] of this.files) {
      if (!rails || rootDistance(gx, gz, Math.floor(key / 65536), key % 65536, size) < radius + config.overlays.keep) continue;
      for (const r of rails) this.rails.delete(r.id);
      this.files.delete(key);
    }
  }

  private rebuild(gx: number, gz: number, radius: number): void {
    const { R, world } = this.physics!;
    const { grid } = this.index.manifest;
    const wanted = new Set<string>();
    let missing = false;
    for (const r of this.rails.values()) {
      if (r.maxX < gx - radius || r.minX > gx + radius || r.maxZ < gz - radius || r.minZ > gz + radius) continue;
      for (let k = 0; k + 1 < r.xs.length; k++) {
        const len = r.cum[k + 1] - r.cum[k];
        const n = Math.max(1, Math.ceil(len / PIECE));
        for (let j = 0; j < n; j++) {
          const t0 = j / n, t1 = (j + 1) / n;
          const x0 = r.xs[k] + (r.xs[k + 1] - r.xs[k]) * t0, z0 = r.zs[k] + (r.zs[k + 1] - r.zs[k]) * t0;
          const x1 = r.xs[k] + (r.xs[k + 1] - r.xs[k]) * t1, z1 = r.zs[k] + (r.zs[k + 1] - r.zs[k]) * t1;
          if (Math.hypot((x0 + x1) / 2 - gx, (z0 + z1) / 2 - gz) > radius) continue;
          const key = `${r.id}:${k}:${j}`;
          wanted.add(key);
          if (this.colliders.has(key)) continue;
          const sx0 = this.geo.localX(grid.originX + x0), sz0 = this.geo.localZ(grid.originY - z0);
          const sx1 = this.geo.localX(grid.originX + x1), sz1 = this.geo.localZ(grid.originY - z1);
          // On a bridge the parapet is the rail (BridgeColliders), as in the drawn furniture.
          if (Number.isFinite(this.roads.deckAt((sx0 + sx1) / 2, (sz0 + sz1) / 2, RAIL_DECK_MARGIN))) continue;
          const y0 = this.sampler.heightAt(sx0, sz0), y1 = this.sampler.heightAt(sx1, sz1);
          if (y0 === null || y1 === null || this.sampler.lastLevel > 0) {
            missing = true; // the fine ground is not loaded yet: next time
            continue;
          }
          const c = this.box(R, r, sx0, y0, sz0, sx1, y1, sz1);
          if (c) this.colliders.set(key, world.createCollider(c));
        }
      }
    }
    for (const [key, c] of this.colliders) {
      if (wanted.has(key)) continue;
      world.removeCollider(c, false);
      this.colliders.delete(key);
    }
    this.lastX = gx;
    this.lastZ = gz;
    this.dirty = missing;
  }

  /**
   * A box from ground − 0.2 m to + 0.8 m along one piece: its face on the rail line towards the
   * road and 0.4 m deep behind it (so a fast car does not pass through), or centred on a median.
   */
  private box(R: typeof RAPIER.default, r: RailLine, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): RAPIER.ColliderDesc | null {
    const len = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    if (len < 0.05) return null;
    const ax = this.ax.set(x1 - x0, y1 - y0, z1 - z0).divideScalar(len);
    const ay = this.ay.set(0, 1, 0).addScaledVector(ax, -ax.y).normalize();
    const az = this.az.crossVectors(ax, ay);
    this.q.setFromRotationMatrix(this.m.makeBasis(ax, ay, az));
    // Scene z is south while grid z is south too, so the rail's left normal (tz, −tx) in grid
    // terms is −az here; the road is on the left for face = 1.
    const depth = r.face === 0 ? 0.15 : 0.2;
    const back = r.face === 0 ? 0 : r.face * depth; // towards +az = away from the road on the left
    const cx = (x0 + x1) / 2 + az.x * back, cz = (z0 + z1) / 2 + az.z * back;
    const cy = (y0 + y1) / 2 + 0.3;
    return R.ColliderDesc.cuboid(len / 2 + 0.05, 0.5, depth)
      .setTranslation(cx, cy, cz)
      .setRotation({ x: this.q.x, y: this.q.y, z: this.q.z, w: this.q.w })
      .setFriction(0.3);
  }
}
