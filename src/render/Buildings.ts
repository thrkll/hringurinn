/**
 * Buildings around the camera, from the region's buildings.json (OpenStreetMap footprints,
 * preprocessed by pipeline/build_buildings.py). Buildings are grouped in square cells; each cell
 * becomes one merged mesh (one draw call) when the ground under it has loaded, and a static
 * triangle-mesh collider from the same triangles when the vehicle is near.
 *
 * Allocation: geometry is built once per cell (not per frame); the per-frame update only moves
 * cell meshes with the floating origin and walks the small cell map every 0.25 s.
 */
import * as THREE from 'three';
import type * as RAPIER from '@dimforge/rapier3d-compat';
import { config } from '../config.ts';
import type { GeoReference } from '../geo/GeoReference.ts';
import type { HeightSampler } from '../terrain/HeightSampler.ts';
import type { TileIndex } from '../terrain/manifest.ts';
import { BuildingSet, buildingGeometry, type BuildingFile } from '../terrain/buildings.ts';
import type { Atmosphere } from './Atmosphere.ts';

interface Cell {
  key: number;
  /** Cell origin in grid metres. */
  x: number;
  z: number;
  ids: number[];
  mesh: THREE.Mesh | null;
  /** Terrain level the ground heights came from (rebuilt with level 0 when near). */
  level: number;
  collider: RAPIER.Collider | null;
}

export class Buildings {
  readonly group = new THREE.Group();
  set: BuildingSet | null = null;
  /** The footprints have loaded (or failed, or the region has none): rocks and trees may be placed. */
  settled = false;
  private readonly index: TileIndex;
  private readonly geo: GeoReference;
  private readonly sampler: HeightSampler;
  private readonly material: THREE.MeshLambertMaterial;
  private readonly cells = new Map<number, Cell>();
  private physics: { R: typeof RAPIER.default; world: RAPIER.World } | null = null;
  private timer = 0;
  private drawnCount = 0;

  constructor(index: TileIndex, geo: GeoReference, sampler: HeightSampler, atmosphere: Atmosphere) {
    this.index = index;
    this.geo = geo;
    this.sampler = sampler;
    this.group.name = 'buildings';
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true });
    this.material.onBeforeCompile = (shader) => atmosphere.patchShader(shader);
    // Floating origin: move the cell meshes (their colliders are moved by PhysicsWorld).
    geo.onShift((dx, dz) => {
      for (const c of this.cells.values()) {
        if (!c.mesh) continue;
        c.mesh.position.x -= dx;
        c.mesh.position.z -= dz;
      }
    });
  }

  /** Loads the footprints (resolves at once if the region has none). */
  async load(baseUrl: string): Promise<void> {
    try {
      await this.loadFile(baseUrl);
    } finally {
      this.settled = true;
    }
  }

  private async loadFile(baseUrl: string): Promise<void> {
    const info = this.index.manifest.buildings;
    if (!info) return;
    const res = await fetch(new URL(info.path, baseUrl));
    if (!res.ok) throw new Error(`buildings: HTTP ${res.status}`);
    const file = (await res.json()) as BuildingFile;
    const set = new BuildingSet(file, config.buildings.cell);
    for (const [key, ids] of set.cells) {
      const cx = Math.floor(set.xs[set.start[ids[0]]] / set.cellSize);
      const cz = Math.floor(set.zs[set.start[ids[0]]] / set.cellSize);
      this.cells.set(key, { key, x: cx * set.cellSize, z: cz * set.cellSize, ids, mesh: null, level: 99, collider: null });
    }
    this.set = set;
  }

  setPhysics(R: typeof RAPIER.default, world: RAPIER.World): void {
    this.physics = { R, world };
  }

  /** Buildings drawn (for the developer overlay and tests). */
  get drawn(): number {
    return this.drawnCount;
  }

  get colliderCount(): number {
    let n = 0;
    for (const c of this.cells.values()) if (c.collider) n++;
    return n;
  }

  /** Rebuilds every cell (quality change). */
  refresh(): void {
    for (const c of this.cells.values()) this.drop(c);
  }

  update(dt: number, camera: THREE.Vector3, vehicle: THREE.Vector3 | null): void {
    const set = this.set;
    if (!set) return;
    const { grid } = this.index.manifest;
    const half = set.cellSize / 2;
    this.timer -= dt;
    if (this.timer > 0) return;
    this.timer = 0.25;
    const cfg = config.buildings;
    const radius = cfg.radius;
    let built = 0;
    let drawn = 0;
    for (const c of this.cells.values()) {
      const cx = this.geo.localX(grid.originX + c.x + half);
      const cz = this.geo.localZ(grid.originY - c.z - half);
      const d = Math.hypot(cx - camera.x, cz - camera.z);
      const dv = vehicle ? Math.hypot(cx - vehicle.x, cz - vehicle.z) : Infinity;
      const wanted = d < radius + half || dv < cfg.collideRadius + half;
      if (!wanted) {
        if (d > radius + half + cfg.cell) this.drop(c);
        continue;
      }
      // Build (or rebuild with the finest ground once near), a few cells per update.
      const near = Math.min(d, dv) < cfg.fineRadius;
      if ((!c.mesh || (near && c.level > 0 && this.finerGround(c))) && built < cfg.buildsPerUpdate) {
        if (this.build(c)) built++;
      }
      if (c.mesh) drawn += c.ids.length;
      // Colliders only from the finest ground, so they match the drawn mesh and the physics surface.
      const collide = dv < cfg.collideRadius + half && c.mesh !== null && c.level === 0;
      if (collide && !c.collider) this.addCollider(c);
      else if (!collide && c.collider) this.removeCollider(c);
    }
    this.drawnCount = drawn;
  }

  /** Whether finer terrain than the cell was built from has loaded (checked at its first corner). */
  private finerGround(c: Cell): boolean {
    const set = this.set!;
    const { grid } = this.index.manifest;
    const k = set.start[c.ids[0]];
    if (this.sampler.heightAt(this.geo.localX(grid.originX + set.xs[k]), this.geo.localZ(grid.originY - set.zs[k])) === null) return false;
    return this.sampler.lastLevel < c.level;
  }

  private build(c: Cell): boolean {
    const set = this.set!;
    const { grid } = this.index.manifest;
    const geo = this.geo;
    const sampler = this.sampler;
    const mesh = buildingGeometry(set, c.ids,
      (gx, gz) => sampler.heightAt(geo.localX(grid.originX + gx), geo.localZ(grid.originY - gz)),
      () => sampler.lastLevel, config.buildings.palette, c.x, c.z);
    if (!mesh || (c.mesh && mesh.level >= c.level)) return false; // not loaded, or no finer than before
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(mesh.positions.slice(), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(mesh.normals.slice(), 3));
    const colours = mesh.colours.slice();
    const tmp = new THREE.Color();
    for (let k = 0; k < colours.length; k += 3) {
      tmp.setRGB(colours[k], colours[k + 1], colours[k + 2], THREE.SRGBColorSpace);
      colours[k] = tmp.r; colours[k + 1] = tmp.g; colours[k + 2] = tmp.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(colours, 3));
    g.computeBoundingSphere();
    this.removeCollider(c);
    if (c.mesh) {
      c.mesh.geometry.dispose();
      c.mesh.geometry = g;
    } else {
      c.mesh = new THREE.Mesh(g, this.material);
      c.mesh.matrixAutoUpdate = true;
      this.group.add(c.mesh);
    }
    c.mesh.position.set(geo.localX(grid.originX + c.x), 0, geo.localZ(grid.originY - c.z));
    c.level = mesh.level;
    return true;
  }

  private drop(c: Cell): void {
    this.removeCollider(c);
    if (!c.mesh) return;
    this.group.remove(c.mesh);
    c.mesh.geometry.dispose();
    c.mesh = null;
    c.level = 99;
  }

  private addCollider(c: Cell): void {
    if (!this.physics || !c.mesh) return;
    const { R, world } = this.physics;
    const pos = c.mesh.geometry.getAttribute('position').array as Float32Array;
    const indices = new Uint32Array(pos.length / 3);
    for (let k = 0; k < indices.length; k++) indices[k] = k;
    const desc = R.ColliderDesc.trimesh(pos, indices);
    if (!desc) return;
    const p = c.mesh.position;
    c.collider = world.createCollider(desc.setTranslation(p.x, p.y, p.z).setFriction(0.6));
  }

  private removeCollider(c: Cell): void {
    if (c.collider && this.physics) this.physics.world.removeCollider(c.collider, false);
    c.collider = null;
  }
}
