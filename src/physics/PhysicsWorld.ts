/**
 * Rapier physics world with streamed terrain colliders.
 *
 * Only base-level tiles near the vehicle get a heightfield collider, built from the same decoded
 * heights as the visible mesh. Colliders are added within `colliderRadius` and removed only
 * beyond `colliderRadius + colliderHysteresis`, so the tile under the vehicle is never removed;
 * the simulation also pauses whenever the ground around the vehicle has no collider yet.
 *
 * Open sea has no tiles: there, a flat box collider per base tile (top at the manifest's fallback
 * elevation, the height the pipeline gives missing data) is the sea floor, so the vehicle cannot
 * fall out of the world; the app resets a vehicle that sinks below sea level.
 *
 * Floating origin: on GeoReference.shiftOrigin every body and fixed collider is moved.
 */
import type * as RAPIER from '@dimforge/rapier3d-compat';
import { config } from '../config.ts';
import type { GeoReference } from '../geo/GeoReference.ts';
import { toRapierHeights } from '../terrain/heightGrid.ts';
import type { TileIndex, TileInfo } from '../terrain/manifest.ts';

/** The Rapier API object (the package's default export). */
export type Rapier = typeof RAPIER.default;

/** Centre and 8 surrounding probe points (unit offsets, x/y pairs) for groundReady(). */
const GROUND_OFFSETS = [0, 0, -1, 0, 1, 0, 0, -1, 0, 1, -1, -1, 1, 1, -1, 1, 1, -1];

/** Loads the Rapier WebAssembly module (kept out of the initial bundle). */
export async function loadRapier(): Promise<Rapier> {
  const R = (await import('@dimforge/rapier3d-compat')).default;
  await R.init();
  return R;
}

export class PhysicsWorld {
  readonly R: Rapier;
  readonly world: RAPIER.World;
  private readonly index: TileIndex;
  private readonly geo: GeoReference;
  private readonly heights: (key: string) => Float32Array | undefined;
  /** Per base tile: its terrain collider and its road surfaces' (null: none; undefined: not yet). */
  private readonly colliders = new Map<string, { collider: RAPIER.Collider; info: TileInfo | null; west: number; north: number; surface?: RAPIER.Collider | null }>();
  /** Drivable road surfaces of a base tile (tile metres), where they have their own heights:
   *  null where it has none, undefined while they are not built yet (TerrainManager.surfaceCollider). */
  surfaces: ((info: TileInfo) => { positions: Float32Array; indices: Uint32Array } | null | undefined) | null = null;
  private readonly nearby = new Set<string>();
  /** Contact-force events of colliders that ask for them (the vehicle chassis: damage). */
  private readonly events: RAPIER.EventQueue;
  /** Called after each step with the summed contact force (N) on each collider handle reported. */
  onContactForce: ((handle1: number, handle2: number, force: number) => void) | null = null;
  private readonly forward = (e: RAPIER.TempContactForceEvent): void => {
    this.onContactForce?.(e.collider1(), e.collider2(), e.totalForceMagnitude());
  };

  constructor(R: Rapier, index: TileIndex, geo: GeoReference, heights: (key: string) => Float32Array | undefined) {
    this.R = R;
    this.index = index;
    this.geo = geo;
    this.heights = heights;
    this.world = new R.World({ x: 0, y: config.physics.gravity, z: 0 });
    this.world.timestep = config.physics.timestep;
    this.events = new R.EventQueue(true);
    this.addBoundaryWalls();
    geo.onShift((dx, dz) => this.shift(dx, dz));
  }

  /** Floating origin: moves every rigid body and every fixed collider by (-dx, -dz). */
  private shift(dx: number, dz: number): void {
    this.world.forEachRigidBody((b) => {
      const t = b.translation();
      b.setTranslation({ x: t.x - dx, y: t.y, z: t.z - dz }, false);
    });
    this.world.forEachCollider((c) => {
      if (c.parent()) return; // attached colliders follow their body
      const t = c.translation();
      c.setTranslation({ x: t.x - dx, y: t.y, z: t.z - dz });
    });
  }

  get colliderCount(): number {
    return this.colliders.size;
  }

  /** Base-level tiles within the collider radius of (x, z): load these first. */
  get requiredTiles(): Iterable<string> {
    return this.nearby;
  }

  /** Adds/removes terrain colliders around scene position (x, z). */
  updateColliders(x: number, z: number): void {
    const { colliderRadius, colliderHysteresis } = config.physics;
    const { grid, tiling } = this.index.manifest;
    const size = grid.resolution * tiling.tileCells;
    const px = this.geo.projectedX(x);
    const py = this.geo.projectedY(z);
    const x0 = Math.floor((px - colliderRadius - grid.originX) / size);
    const x1 = Math.floor((px + colliderRadius - grid.originX) / size);
    const y0 = Math.floor((grid.originY - py - colliderRadius) / size);
    const y1 = Math.floor((grid.originY - py + colliderRadius) / size);

    this.nearby.clear();
    let added = 0;
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const west = grid.originX + tx * size;
        const north = grid.originY - ty * size;
        if (this.distance(west, north, size, px, py) > colliderRadius) continue;
        const info = this.index.get(0, tx, ty);
        if (!info) {
          // Open sea (known to have no tile): a flat sea-floor box.
          const seaKey = `sea/${tx}/${ty}`;
          if (this.colliders.has(seaKey) || this.index.groundAt(west + size / 2, north - size / 2) !== 'sea') continue;
          this.colliders.set(seaKey, { collider: this.createSeaFloor(west, north, size), info: null, west, north });
          continue;
        }
        this.nearby.add(info.key);
        const have = this.colliders.get(info.key);
        if (have && have.surface === undefined && added < 2) {
          // Road surfaces with their own heights lie above the (lowered) terrain: a mesh of them.
          const sf = this.surfaces ? this.surfaces(info) : null;
          if (sf === null || (sf && sf.indices.length === 0)) have.surface = null;
          else if (sf) {
            have.surface = this.createSurfaceCollider(info, sf);
            added++;
          }
        }
        if (have || added >= 2) continue; // spread creation over frames
        const h = this.heights(info.key);
        if (!h) continue;
        this.colliders.set(info.key, { collider: this.createCollider(info, h), info, west, north });
        added++;
      }
    }
    for (const [key, { collider, west, north, surface }] of this.colliders) {
      if (this.distance(west, north, size, px, py) > colliderRadius + colliderHysteresis) {
        this.world.removeCollider(collider, false);
        if (surface) this.world.removeCollider(surface, false);
        this.colliders.delete(key);
      }
    }
  }

  /**
   * True when every base tile within `margin` metres of (x, z) has a collider (terrain or sea
   * floor; and its road surfaces', where they have their own heights) and the point lies inside
   * the world.
   */
  groundReady(x: number, z: number, margin = 60): boolean {
    const px = this.geo.projectedX(x);
    const py = this.geo.projectedY(z);
    for (let k = 0; k < GROUND_OFFSETS.length; k += 2) {
      const qx = px + GROUND_OFFSETS[k] * margin;
      const qy = py + GROUND_OFFSETS[k + 1] * margin;
      const state = this.index.groundAt(qx, qy);
      if (state === 'unknown') return false;
      if (state === 'tile' && this.colliders.get(this.index.baseTileAt(qx, qy)!.key)?.surface === undefined) return false;
      if (state === 'sea' && !this.hasSeaFloor(qx, qy)) return false;
      if (k === 0 && state === 'outside') return false;
    }
    return true;
  }

  private hasSeaFloor(px: number, py: number): boolean {
    const { grid, tiling } = this.index.manifest;
    const size = grid.resolution * tiling.tileCells;
    return this.colliders.has(`sea/${Math.floor((px - grid.originX) / size)}/${Math.floor((grid.originY - py) / size)}`);
  }

  step(): void {
    this.world.step(this.events);
    this.events.drainContactForceEvents(this.forward);
  }

  /** Distance from projected (px, py) to the square tile with the given north-west corner. */
  private distance(west: number, north: number, size: number, px: number, py: number): number {
    const dx = Math.max(west - px, 0, px - (west + size));
    const dy = Math.max(py - north, 0, north - size - py);
    return Math.hypot(dx, dy);
  }

  private createSeaFloor(west: number, north: number, size: number): RAPIER.Collider {
    const top = this.index.manifest.fallbackElevation;
    const desc = this.R.ColliderDesc.cuboid(size / 2, 1, size / 2)
      .setTranslation(this.geo.localX(west) + size / 2, top - 1, this.geo.localZ(north) + size / 2)
      .setFriction(0.9);
    return this.world.createCollider(desc);
  }

  private createCollider(info: TileInfo, h: Float32Array): RAPIER.Collider {
    const { tileCells, apron } = this.index.manifest.tiling;
    const desc = this.R.ColliderDesc.heightfield(tileCells, tileCells, toRapierHeights(h, tileCells, apron), {
      x: info.size,
      y: 1,
      z: info.size,
    })
      .setTranslation(this.geo.localX(info.west) + info.size / 2, 0, this.geo.localZ(info.north) + info.size / 2)
      .setFriction(0.9);
    return this.world.createCollider(desc);
  }

  private createSurfaceCollider(info: TileInfo, sf: { positions: Float32Array; indices: Uint32Array }): RAPIER.Collider {
    const desc = this.R.ColliderDesc.trimesh(sf.positions, sf.indices)
      .setTranslation(this.geo.localX(info.west), 0, this.geo.localZ(info.north))
      .setFriction(0.9);
    return this.world.createCollider(desc);
  }

  /** Invisible walls along the world boundary so the vehicle cannot leave the data. */
  private addBoundaryWalls(): void {
    const [minX, minY, maxX, maxY] = this.index.manifest.grid.bounds;
    const x0 = this.geo.localX(minX);
    const x1 = this.geo.localX(maxX);
    const z0 = this.geo.localZ(maxY);
    const z1 = this.geo.localZ(minY);
    const cy = (this.index.manifest.elevation.min + this.index.manifest.elevation.max) / 2;
    const hy = (this.index.manifest.elevation.max - this.index.manifest.elevation.min) / 2 + 500;
    const t = 5;
    const walls: [number, number, number, number][] = [
      [(x0 + x1) / 2, z0 - t, (x1 - x0) / 2 + t, t],
      [(x0 + x1) / 2, z1 + t, (x1 - x0) / 2 + t, t],
      [x0 - t, (z0 + z1) / 2, t, (z1 - z0) / 2 + t],
      [x1 + t, (z0 + z1) / 2, t, (z1 - z0) / 2 + t],
    ];
    for (const [cx, cz, hx, hz] of walls) {
      this.world.createCollider(this.R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx, cy, cz));
    }
  }
}
