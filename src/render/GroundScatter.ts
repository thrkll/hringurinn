/**
 * Rocks, lava blocks and trees near the camera (docs/GRAPHICS_PLAN.md, steps 5b and 5c).
 *
 * Placement comes from src/terrain/scatter.ts (deterministic per place). This module generates
 * the shapes in code (no download; trees in treeShapes.ts), keeps the scattered chunks around the
 * camera, writes them into instanced meshes (three rock shapes and two trees × near/far detail)
 * and gives the rocks that stand proud of the ground near the vehicle convex colliders built from
 * the drawn shape (tree trunks get cylinders), so solid-looking things are solid. Collision does
 * not depend on the quality setting.
 *
 * Allocation: chunk arrays are allocated once per generated chunk (not per frame) and recycled;
 * the instance buffers and scratch objects are allocated once.
 */
import * as THREE from 'three';
import { ConvexGeometry } from 'three/addons/geometries/ConvexGeometry.js';
import type * as RAPIER from '@dimforge/rapier3d-compat';
import { config } from '../config.ts';
import type { GeoReference } from '../geo/GeoReference.ts';
import type { HeightSampler } from '../terrain/HeightSampler.ts';
import type { TileIndex } from '../terrain/manifest.ts';
import type { RoadNetwork } from '../terrain/RoadNetwork.ts';
import {
  chunkCapacity, rand, scatterChunk, ROCK_STRIDE, R_GX, R_GZ, R_KIND, R_MOSS, R_NX, R_NZ, R_SX, R_SY, R_SZ, R_Y, R_YAW, TREE_KIND,
  type ScatterConfig, type ScatterGround,
} from '../terrain/scatter.ts';
import { treeGeometry, TRUNK_RADIUS } from './treeShapes.ts';
import type { SurfaceModel } from '../vehicle/Surfaces.ts';
import type { TreeSurvey } from './TreeSurvey.ts';

/** What the scatter asks of the buildings (src/render/Buildings.ts), in grid metres. */
export interface BuildingQueries {
  readyAt(gx: number, gz: number): boolean;
  contains(gx: number, gz: number, margin: number): boolean;
  near(gx: number, gz: number, radius: number): boolean;
}
import { patchChunks, patchSnow, type Atmosphere } from './Atmosphere.ts';

/** Height (m) above the ground plane at which a rock collider's buried part is cut off. */
const GROUND_CLEARANCE = 0.08;
/** Rock shapes 0–2, then trees (birch, spruce). */
const KINDS = 5;

interface Chunk {
  key: number;
  data: Float32Array;
  count: number;
  /** Rock colour per instance (linear RGB, 3 floats each). */
  colours: Float32Array;
}

/** Unit rock shapes: noise-deformed icosahedra, flat shaded. detail 0 = 20 faces, 1 = 80. */
function rockGeometry(kind: number, detail: number): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(1, detail); // non-indexed
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  const amp = kind === 2 ? 0.32 : kind === 1 ? 0.18 : 0.14;
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    // Deform by a hash of the (rounded) direction, so shared corners stay shared and the 12 corners
    // of detail 0 (drawn far away) sit exactly where they are in detail 1 (near; the colliders).
    const qx = Math.round(v.x * 1000), qy = Math.round(v.y * 1000), qz = Math.round(v.z * 1000);
    const n = rand(qx * 7 + qz, qy * 13 - qz, 77 + kind);
    let r = 1 + (n - 0.5) * 2 * amp;
    if (kind === 2 && v.y > 0.3) r *= 1 + 0.25 * rand(qx, qy + qz, 99); // jagged crowns
    v.multiplyScalar(r);
    if (v.y < -0.35) v.y = -0.35 - (v.y + 0.35) * 0.3; // flattish base (buried anyway)
    pos.setXYZ(i, v.x, v.y, v.z);
  }
  // Draw the convex hull of the deformed corners: the collider is the hull of the same points,
  // so the drawn rock and the solid rock are exactly the same shape.
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i < pos.count; i++) pts.push(new THREE.Vector3().fromBufferAttribute(pos, i));
  g.dispose();
  const hull = new ConvexGeometry(pts); // non-indexed, face normals: a faceted look
  return hull;
}

/** The distinct corner points of a shape (collider hulls). */
function hullPoints(geometry: THREE.BufferGeometry): Float32Array {
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
  const seen = new Map<string, number[]>();
  for (let i = 0; i < pos.count; i++) {
    const k = `${pos.getX(i).toFixed(4)},${pos.getY(i).toFixed(4)},${pos.getZ(i).toFixed(4)}`;
    if (!seen.has(k)) seen.set(k, [pos.getX(i), pos.getY(i), pos.getZ(i)]);
  }
  return Float32Array.from([...seen.values()].flat());
}

export class GroundScatter {
  readonly group = new THREE.Group();
  /** Rocks drawn in the last rebuild, and colliders in the world (developer overlay, tests). */
  drawn = 0;
  get colliderCount(): number {
    return this.colliders.size;
  }

  private readonly geo: GeoReference;
  private readonly index: TileIndex;
  private readonly sampler: HeightSampler;
  private readonly surfaces: SurfaceModel;
  private readonly roads: RoadNetwork | null;
  private readonly cfg: ScatterConfig;
  private readonly ground: ScatterGround;
  private readonly materialNames: string[];
  private readonly chunks = new Map<number, Chunk | null>(); // null = waiting for data
  private readonly spare: Chunk[] = [];
  private readonly scratch: Float32Array;
  private readonly near: THREE.InstancedMesh[] = [];
  private readonly far: THREE.InstancedMesh[] = [];
  private readonly mossNear: (THREE.InstancedBufferAttribute | null)[] = [];
  private readonly mossFar: (THREE.InstancedBufferAttribute | null)[] = [];
  private readonly hulls: Float32Array[] = [];
  private hullScratch: Float32Array;
  private readonly colliders = new Map<number, RAPIER.Collider>();
  private readonly keep = new Set<number>();
  /** Trees the car knocked down (key → time it fell, direction in grid x/z), kept for the session:
   *  chunks are regenerated identically, so a felled tree stays down when the car comes back. */
  private readonly felled = new Map<number, { t: number; dur: number; dx: number; dz: number }>();
  private time = 0;
  /** Breakable trunks with a collider (grid x, z, base y, height, radius, key; key -1 = gone). */
  private readonly snap = { n: 0, gx: [] as number[], gz: [] as number[], y: [] as number[], h: [] as number[], r: [] as number[], key: [] as number[] };
  /** Felled trees still falling in the instance buffers: mesh, instance, chunk data and offset, scale. */
  private readonly falling = { n: 0, mesh: [] as THREE.InstancedMesh[], i: [] as number[], d: [] as Float32Array[], o: [] as number[], s: [] as number[], key: [] as number[] };
  private readonly qFall = new THREE.Quaternion();
  private readonly fallAxis = new THREE.Vector3();
  private physics: { R: typeof RAPIER.default; world: RAPIER.World } | null = null;
  private readonly last = new THREE.Vector3(Infinity, 0, Infinity);
  private dirty = true;
  private timer = 0;
  // Scratch for matrices.
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly qTilt = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly n = new THREE.Vector3();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);
  private readonly colour = new THREE.Color();
  private readonly counts = new Array<number>(2 * KINDS).fill(0);

  /** Buildings: rocks and trees keep out of their footprints. */
  private readonly buildings: BuildingQueries | null;
  /** Surveyed trees (photos, OSM), if the region has them. */
  private readonly survey: TreeSurvey | null;

  constructor(index: TileIndex, geo: GeoReference, sampler: HeightSampler, surfaces: SurfaceModel, roads: RoadNetwork | null, atmosphere: Atmosphere,
    buildings: BuildingQueries | null = null, survey: TreeSurvey | null = null) {
    this.buildings = buildings;
    this.survey = survey;
    this.index = index;
    this.geo = geo;
    this.sampler = sampler;
    this.surfaces = surfaces;
    this.roads = roads;
    const c = config.rocks;
    this.cfg = c;
    this.materialNames = index.manifest.landcover?.materials ?? [];
    const { grid } = index.manifest;
    // Ground queries in grid coordinates (metres east and south of the grid origin).
    this.ground = {
      material: (gx, gz) => {
        const id = this.surfaces.materialAt(this.geo.localX(grid.originX + gx), this.geo.localZ(grid.originY - gz));
        return id < 0 ? null : (this.materialNames[id] ?? 'none');
      },
      height: (gx, gz) => {
        const h = this.sampler.heightAt(this.geo.localX(grid.originX + gx), this.geo.localZ(grid.originY - gz));
        return h === null || this.sampler.lastLevel !== 0 ? null : h;
      },
      onRoad: (gx, gz, margin) => (!!this.roads && this.roads.onRoad(this.geo.localX(grid.originX + gx), this.geo.localZ(grid.originY - gz), margin))
        || (!!this.buildings && this.buildings.contains(gx, gz, config.buildings.scatterMargin)),
      nearBuilding: (gx, gz, radius) => !!this.buildings && this.buildings.near(gx, gz, radius),
      survey: survey ?? undefined,
    };
    this.scratch = new Float32Array(chunkCapacity(c) * ROCK_STRIDE);
    this.hullScratch = new Float32Array(0); // sized to the largest hull below

    const material = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const moss = new THREE.Color().setRGB(c.moss[0], c.moss[1], c.moss[2], THREE.SRGBColorSpace);
    material.onBeforeCompile = (shader) => {
      atmosphere.patchShader(shader);
      shader.uniforms.uMoss = { value: moss };
      shader.vertexShader = patchChunks(shader.vertexShader, [
        ['#include <common>', '#include <common>\nattribute float aMoss;\nvarying float vMoss;'],
        // Haze needs the instance transform in the world position.
        ['vHazeWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;', 'vHazeWorld = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;'],
        [
          '#include <beginnormal_vertex>',
          `#include <beginnormal_vertex>
          {
            // Moss on the faces that look up (world space), more on mossier rocks.
            vec3 wn = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * objectNormal);
            vMoss = aMoss * smoothstep(0.75 - 0.6 * aMoss, 1.0 - 0.45 * aMoss, wn.y);
          }`,
        ],
      ]);
      shader.fragmentShader = patchChunks(shader.fragmentShader, [
        ['#include <common>', '#include <common>\nuniform vec3 uMoss;\nvarying float vMoss;'],
        ['#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = mix(diffuseColor.rgb, uMoss, vMoss);'],
      ]);
      patchSnow(shader, 0.55, 0.8); // caps on the rocks
    };
    material.fog = false;
    // Trees: vertex colours (trunk, foliage) tinted per instance.
    const treeMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });
    treeMaterial.onBeforeCompile = (shader) => {
      atmosphere.patchShader(shader);
      shader.vertexShader = patchChunks(shader.vertexShader, [
        ['vHazeWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;', 'vHazeWorld = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;'],
      ]);
      patchSnow(shader, 0.5, 0.9); // on the upper side of the foliage
    };
    treeMaterial.fog = false;

    const max = c.maxInstances;
    for (let k = 0; k < KINDS; k++) {
      const tree = k >= TREE_KIND;
      for (const [list, mossList, detail] of [[this.near, this.mossNear, 1], [this.far, this.mossFar, 0]] as const) {
        const geometry = tree ? treeGeometry(k === TREE_KIND ? 0 : 1, detail === 1) : rockGeometry(k, detail);
        let mossAttr: THREE.InstancedBufferAttribute | null = null;
        if (!tree) {
          mossAttr = new THREE.InstancedBufferAttribute(new Float32Array(max), 1);
          mossAttr.setUsage(THREE.DynamicDrawUsage);
          geometry.setAttribute('aMoss', mossAttr);
        }
        const mesh = new THREE.InstancedMesh(geometry, tree ? treeMaterial : material, max);
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.setColorAt(0, this.colour.set(0xffffff));
        mesh.instanceColor!.setUsage(THREE.DynamicDrawUsage);
        mesh.count = 0;
        mesh.frustumCulled = false; // the rocks surround the camera
        mesh.matrixAutoUpdate = false;
        list.push(mesh);
        mossList.push(mossAttr);
        this.group.add(mesh);
        if (detail === 1 && !tree) {
          this.hulls[k] = hullPoints(geometry); // colliders are near: the near shape's corners
          if (this.hulls[k].length > this.hullScratch.length) this.hullScratch = new Float32Array(this.hulls[k].length);
        }
      }
    }
    geo.onShift(() => (this.dirty = true));
  }

  /**
   * Nearest point to scene (x, z) (searching outwards up to ~30 m) where no solid rock stands
   * within `clearance` metres, written to `out`. Used when the vehicle is placed, so that it never
   * lands on a rock. Returns false, keeping (x, z), if the ground there is not loaded yet.
   */
  clearSpot(x: number, z: number, clearance: number, out: { x: number; z: number }): boolean {
    out.x = x;
    out.z = z;
    const minH = config.rocks.collide.minHeight;
    const bury = this.cfg.bury;
    const size = this.cfg.chunk;
    for (let ring = 0; ring <= 12; ring++) {
      const steps = ring === 0 ? 1 : 8 + ring * 2;
      for (let k = 0; k < steps; k++) {
        const a = (k / steps) * Math.PI * 2;
        const px = x + Math.cos(a) * ring * 2.5, pz = z + Math.sin(a) * ring * 2.5;
        const gx = this.gridX(px), gz = this.gridZ(pz);
        if (this.buildings && !this.buildings.readyAt(gx, gz)) return false;
        let blocked = !!this.buildings?.contains(gx, gz, clearance + 0.5);
        for (let cz = Math.floor((gz - 8) / size); cz <= Math.floor((gz + 8) / size) && !blocked; cz++) {
          for (let cx = Math.floor((gx - 8) / size); cx <= Math.floor((gx + 8) / size) && !blocked; cx++) {
            const key = GroundScatter.key(cx, cz);
            let chunk = this.chunks.get(key);
            if (!chunk) {
              const count = this.roadsReady(cx, cz) ? scatterChunk(cx, cz, this.cfg, this.ground, this.scratch) : -1;
              if (count < 0) return false; // not loaded: keep the requested point
              chunk = this.store(key, count);
              this.chunks.set(key, chunk);
              this.dirty = true;
            }
            const d = chunk.data;
            for (let i = 0; i < chunk.count; i++) {
              const o = i * ROCK_STRIDE;
              const isTree = d[o + R_KIND] >= TREE_KIND;
              if (!isTree && 2 * d[o + R_SY] * (1 - bury) < minH) continue;
              if (isTree && this.felled.has(key * 4096 + i)) continue;
              const r = clearance + (isTree ? 0.5 : Math.max(d[o + R_SX], d[o + R_SZ]));
              const ex = d[o + R_GX] - gx, ez = d[o + R_GZ] - gz;
              if (ex * ex + ez * ez < r * r) {
                blocked = true;
                break;
              }
            }
          }
        }
        if (!blocked) {
          out.x = px;
          out.z = pz;
          return true;
        }
      }
    }
    return true; // no clear spot nearby: keep the requested point
  }

  /** Redraws on the next update (drawing radius changed in the settings). */
  refresh(): void {
    this.dirty = true;
  }

  /** Physics world for rock colliders (after Rapier has loaded). */
  setPhysics(R: typeof RAPIER.default, world: RAPIER.World): void {
    this.physics = { R, world };
  }

  /**
   * Generates missing chunks around the camera (a few per call), rebuilds the instance buffers
   * when the camera has moved or chunks arrived, and keeps colliders around the vehicle.
   */
  update(dt: number, camera: THREE.Vector3, vehicle: THREE.Vector3 | null): void {
    const c = config.rocks;
    this.time += dt;
    this.timer -= dt;
    if (this.timer <= 0) {
      this.timer = 0.2;
      this.survey?.update(0.2, this.gridX(camera.x), this.gridZ(camera.z));
      const reach = Math.max(c.radius, c.trees.radius, c.collide.radius);
      if (this.generate(camera, reach) || (vehicle && this.generate(vehicle, c.collide.radius + c.chunk))) this.dirty = true;
      this.evict(camera, vehicle, reach + 2 * c.chunk);
    }
    const dx = camera.x - this.last.x;
    const dz = camera.z - this.last.z;
    if (this.dirty || dx * dx + dz * dz > 64) {
      this.rebuild(camera);
      if (vehicle) this.updateColliders(vehicle);
      this.last.copy(camera);
      this.dirty = false;
    } else if (this.falling.n > 0) this.updateFalling();
  }

  /**
   * Knocks down the small trees the car is about to hit fast enough (config.rocks.trees.break),
   * before the physics step reaches them: their colliders go, and they fall the way the car goes.
   * The car is a box of half extents (hw, hl) at scene (x, y, z), heading in radians clockwise from
   * north, moving at (vx, vz) m/s. Returns the factor for its horizontal velocity (1 = no tree)
   * and the felled wood's mass in `lastFelledKg`.
   */
  breakTrees(x: number, y: number, z: number, vx: number, vz: number, heading: number, hw: number, hl: number, massKg: number, dt: number): number {
    const s = this.snap;
    this.lastFelledKg = 0;
    if (s.n === 0 || !this.physics) return 1;
    const b = config.rocks.trees.break;
    const speed = Math.hypot(vx, vz);
    if (speed < b.minSpeed || speed > 150) return 1; // above 150 m/s: a teleport, not driving
    const gx = this.gridX(x), gz = this.gridZ(z);
    const fx = Math.sin(heading), fz = -Math.cos(heading); // forward (grid and scene x/z agree)
    const ahead = speed * dt * 2 + 0.3; // reach the trunk a step or two before the chassis does
    let wood = 0;
    for (let k = 0; k < s.n; k++) {
      const key = s.key[k];
      if (key < 0) continue;
      const dx = s.gx[k] - gx, dz = s.gz[k] - gz;
      if (dx * vx + dz * vz <= 0) continue; // behind the direction of travel
      const r = s.r[k];
      const along = Math.abs(dx * fx + dz * fz), side = Math.abs(dz * fx - dx * fz);
      if (along > hl + r + ahead || side > hw + r + ahead) continue;
      if (y - s.y[k] > 0.6 * s.h[k] + 1.5) continue; // flying over it
      const t = r / b.radius;
      if (speed < b.minSpeed + (b.fullSpeed - b.minSpeed) * t * t) continue; // it holds
      const col = this.colliders.get(key);
      if (col) this.physics.world.removeCollider(col, false);
      this.colliders.delete(key);
      s.key[k] = -1;
      // Knocked over as fast as the bumper pushes the trunk (about 1 m up), slower when nudged.
      this.felled.set(key, { t: this.time, dur: Math.min(b.fallTime, Math.max(0.15, b.fallAngle / speed)), dx: vx / speed, dz: vz / speed });
      wood += b.density * Math.PI * r * r * s.h[k] * 0.4; // a tapering trunk
      this.dirty = true;
    }
    this.lastFelledKg = wood;
    return wood > 0 ? massKg / (massKg + wood * b.drag) : 1;
  }

  /** Mass (kg) of the trees the last breakTrees call felled. */
  lastFelledKg = 0;

  /** Rewrites the matrices of felled trees that are still falling (between rebuilds). */
  private updateFalling(): void {
    const f = this.falling;
    let still = 0;
    for (let k = 0; k < f.n; k++) {
      const done = this.composeFelled(f.d[k], f.o[k], f.s[k], f.key[k]);
      const mesh = f.mesh[k];
      mesh.setMatrixAt(f.i[k], this.m);
      mesh.instanceMatrix.addUpdateRange(f.i[k] * 16, 16);
      mesh.instanceMatrix.needsUpdate = true;
      if (!done) {
        f.mesh[still] = mesh;
        f.i[still] = f.i[k];
        f.d[still] = f.d[k];
        f.o[still] = f.o[k];
        f.s[still] = f.s[k];
        f.key[still] = f.key[k];
        still++;
      }
    }
    f.n = still;
  }

  /** Transform of a felled tree into this.m, tipped over as far as it has fallen; true once down. */
  private composeFelled(d: Float32Array, o: number, scale: number, key: number): boolean {
    const b = config.rocks.trees.break;
    const fall = this.felled.get(key)!;
    const t = Math.min(1, (this.time - fall.t) / fall.dur);
    this.compose(d, o, scale);
    // Tip over about the base: a rotation about the horizontal axis across the fall direction,
    // fastest when knocked, slowing as it lands.
    this.fallAxis.set(fall.dz, 0, -fall.dx);
    this.qFall.setFromAxisAngle(this.fallAxis, b.fallAngle * t * (2 - t));
    this.q.premultiply(this.qFall);
    this.m.compose(this.p, this.q, this.s);
    return t >= 1;
  }

  /** Removes every collider (car switch, reset) so they are rebuilt; they are cheap. */
  dispose(): void {
    if (this.physics) for (const col of this.colliders.values()) this.physics.world.removeCollider(col, false);
    this.colliders.clear();
    this.snap.n = 0;
    for (const m of [...this.near, ...this.far]) m.geometry.dispose();
  }

  // ---- chunks -------------------------------------------------------------------------------

  private gridX(x: number): number {
    return this.geo.projectedX(x) - this.index.manifest.grid.originX;
  }

  private gridZ(z: number): number {
    return this.index.manifest.grid.originY - this.geo.projectedY(z);
  }

  private static key(cx: number, cz: number): number {
    return (cx + 32768) * 65536 + (cz + 32768);
  }

  /** Scatters up to a few missing chunks within `reach` of p. Returns true if any were added. */
  private generate(p: THREE.Vector3, reach: number): boolean {
    const size = this.cfg.chunk;
    const gx = this.gridX(p.x);
    const gz = this.gridZ(p.z);
    const { cellsX, cellsY, resolution } = this.index.manifest.grid;
    const cx0 = Math.max(0, Math.floor((gx - reach) / size));
    const cx1 = Math.min(Math.floor((cellsX * resolution) / size) - 1, Math.floor((gx + reach) / size));
    const cz0 = Math.max(0, Math.floor((gz - reach) / size));
    const cz1 = Math.min(Math.floor((cellsY * resolution) / size) - 1, Math.floor((gz + reach) / size));
    this.roads?.update(p.x, p.z);
    let budget = 6;
    let added = false;
    // Nearest chunks first: rings outwards from the centre chunk.
    const ccx = Math.floor(gx / size);
    const ccz = Math.floor(gz / size);
    const rings = Math.ceil(reach / size) + 1;
    for (let ring = 0; ring <= rings && budget > 0; ring++) {
      for (let cz = ccz - ring; cz <= ccz + ring && budget > 0; cz++) {
        for (let cx = ccx - ring; cx <= ccx + ring && budget > 0; cx++) {
          if (Math.max(Math.abs(cx - ccx), Math.abs(cz - ccz)) !== ring) continue; // ring edge only
          if (cx < cx0 || cx > cx1 || cz < cz0 || cz > cz1) continue;
          const key = GroundScatter.key(cx, cz);
          if (this.chunks.get(key)) continue;
          // Chunk distance (nearest point) within reach?
          const ex = Math.max(cx * size - gx, 0, gx - (cx + 1) * size);
          const ez = Math.max(cz * size - gz, 0, gz - (cz + 1) * size);
          if (ex * ex + ez * ez > reach * reach) continue;
          if (!this.roadsReady(cx, cz)) continue;
          budget--;
          const count = scatterChunk(cx, cz, this.cfg, this.ground, this.scratch);
          if (count < 0) {
            this.chunks.set(key, null);
            continue;
          }
          this.chunks.set(key, this.store(key, count));
          added = true;
        }
      }
    }
    return added;
  }

  /** Road and building files covering the chunk's corners have loaded (rocks never land on a road or in a house). */
  private roadsReady(cx: number, cz: number): boolean {
    const size = this.cfg.chunk;
    const { grid } = this.index.manifest;
    for (let k = 0; k < 4; k++) {
      const gx = (cx + (k & 1)) * size;
      const gz = (cz + (k >> 1)) * size;
      if (this.buildings && !this.buildings.readyAt(gx, gz)) return false;
      if (this.roads && !this.roads.loadedAt(this.geo.localX(grid.originX + gx), this.geo.localZ(grid.originY - gz))) return false;
    }
    return true;
  }

  private store(key: number, count: number): Chunk {
    let chunk = this.spare.pop();
    const need = count * ROCK_STRIDE;
    if (!chunk || chunk.data.length < need) chunk = { key, data: new Float32Array(Math.max(need, 64 * ROCK_STRIDE)), count: 0, colours: new Float32Array(Math.max(count, 64) * 3) };
    if (chunk.colours.length < count * 3) chunk.colours = new Float32Array(count * 3);
    chunk.key = key;
    chunk.count = count;
    chunk.data.set(this.scratch.subarray(0, need));
    // Colour per rock: by material, varied in brightness and warmth.
    const cols = config.rocks.colours;
    for (let i = 0; i < count; i++) {
      const o = i * ROCK_STRIDE;
      if (chunk.data[o + R_KIND] >= TREE_KIND) {
        // Trees: a brightness and hue variation of the vertex colours.
        const t = chunk.data[o + R_MOSS];
        this.colour.setRGB(0.85 + 0.3 * t, 0.9 + 0.2 * t, 0.8 + 0.25 * (1 - t));
        chunk.colours.set([this.colour.r, this.colour.g, this.colour.b], i * 3);
        continue;
      }
      const name = this.ground.material(chunk.data[o + R_GX], chunk.data[o + R_GZ]) ?? 'default';
      const base = cols[name] ?? cols.default;
      const v = 0.8 + 0.4 * rand(Math.round(chunk.data[o + R_GX] * 10), Math.round(chunk.data[o + R_GZ] * 10), 21);
      const w = (rand(Math.round(chunk.data[o + R_GX] * 10), Math.round(chunk.data[o + R_GZ] * 10), 22) - 0.5) * 0.025;
      this.colour.setRGB(base[0] * v + w, base[1] * v, base[2] * v - w, THREE.SRGBColorSpace);
      chunk.colours[i * 3] = this.colour.r;
      chunk.colours[i * 3 + 1] = this.colour.g;
      chunk.colours[i * 3 + 2] = this.colour.b;
    }
    return chunk;
  }

  /** Forgets chunks far from both the camera and the vehicle (and retries waiting ones). */
  private evict(camera: THREE.Vector3, vehicle: THREE.Vector3 | null, reach: number): void {
    const size = this.cfg.chunk;
    const cgx = this.gridX(camera.x), cgz = this.gridZ(camera.z);
    const vgx = vehicle ? this.gridX(vehicle.x) : cgx, vgz = vehicle ? this.gridZ(vehicle.z) : cgz;
    for (const [key, chunk] of this.chunks) {
      if (!chunk) {
        this.chunks.delete(key); // waiting for data: try again next time
        continue;
      }
      const cx = Math.floor(key / 65536) - 32768;
      const cz = (key % 65536) - 32768;
      const mx = (cx + 0.5) * size, mz = (cz + 0.5) * size;
      const dc = Math.hypot(mx - cgx, mz - cgz), dv = Math.hypot(mx - vgx, mz - vgz);
      if (Math.min(dc, dv) > reach) {
        this.chunks.delete(key);
        this.spare.push(chunk);
        this.dirty = true;
      }
    }
  }

  // ---- drawing ------------------------------------------------------------------------------

  /** Transform of rock i of a chunk into this.m (scene coordinates). */
  private compose(d: Float32Array, o: number, scale = 1): void {
    const { grid } = this.index.manifest;
    this.p.set(this.geo.localX(grid.originX + d[o + R_GX]), d[o + R_Y], this.geo.localZ(grid.originY - d[o + R_GZ]));
    this.n.set(d[o + R_NX], 0, d[o + R_NZ]);
    this.n.y = Math.sqrt(Math.max(0, 1 - this.n.x * this.n.x - this.n.z * this.n.z));
    this.qTilt.setFromUnitVectors(this.up, this.n);
    this.q.setFromAxisAngle(this.yAxis, d[o + R_YAW]).premultiply(this.qTilt);
    this.s.set(d[o + R_SX] * scale, d[o + R_SY] * scale, d[o + R_SZ] * scale);
    this.m.compose(this.p, this.q, this.s);
  }

  private rebuild(camera: THREE.Vector3): void {
    const c = config.rocks;
    const counts = this.counts; // near kinds, then far kinds
    counts.fill(0);
    const trees = c.trees;
    const max = c.maxInstances;
    const radius = c.radius;
    const cgx = this.gridX(camera.x), cgz = this.gridZ(camera.z);
    let drawn = 0;
    const felled = this.felled.size > 0;
    const falling = this.falling;
    falling.n = 0;
    for (const chunk of this.chunks.values()) {
      if (!chunk) continue;
      const d = chunk.data;
      for (let i = 0; i < chunk.count; i++) {
        const o = i * ROCK_STRIDE;
        const ex = d[o + R_GX] - cgx, ez = d[o + R_GZ] - cgz;
        const dist2 = ex * ex + ez * ez;
        const kind = d[o + R_KIND];
        const tree = kind >= TREE_KIND;
        const size = 2 * Math.max(d[o + R_SX], d[o + R_SZ]);
        const reach = tree ? trees.radius : Math.min(radius, c.drawBase + c.drawPerMetre * size);
        if (dist2 > reach * reach) continue;
        const nearDist = tree ? trees.nearDetail : c.nearDetail;
        const isNear = dist2 < nearDist * nearDist;
        const slot = isNear ? kind : KINDS + kind;
        const n = counts[slot];
        if (n >= max) continue;
        const mesh = isNear ? this.near[kind] : this.far[kind];
        // Grow in over the outer 20 % of the reach instead of popping up.
        const dist = Math.sqrt(dist2);
        const edge = Math.min(1, (reach - dist) / (0.2 * reach));
        const scale = edge * edge * (3 - 2 * edge);
        const key = chunk.key * 4096 + i;
        if (tree && felled && this.felled.has(key)) {
          if (!this.composeFelled(d, o, scale, key)) {
            const k = falling.n++;
            falling.mesh[k] = mesh;
            falling.i[k] = n;
            falling.d[k] = d;
            falling.o[k] = o;
            falling.s[k] = scale;
            falling.key[k] = key;
          }
        } else this.compose(d, o, scale);
        mesh.setMatrixAt(n, this.m);
        this.colour.setRGB(chunk.colours[i * 3], chunk.colours[i * 3 + 1], chunk.colours[i * 3 + 2]);
        mesh.setColorAt(n, this.colour);
        (isNear ? this.mossNear : this.mossFar)[kind]?.setX(n, d[o + R_MOSS]);
        counts[slot] = n + 1;
        drawn++;
      }
    }
    for (let k = 0; k < KINDS; k++) {
      for (const [mesh, moss, n] of [[this.near[k], this.mossNear[k], counts[k]], [this.far[k], this.mossFar[k], counts[KINDS + k]]] as const) {
        mesh.count = n;
        mesh.instanceMatrix.clearUpdateRanges();
        mesh.instanceMatrix.addUpdateRange(0, n * 16);
        mesh.instanceMatrix.needsUpdate = true;
        mesh.instanceColor!.clearUpdateRanges();
        mesh.instanceColor!.addUpdateRange(0, n * 3);
        mesh.instanceColor!.needsUpdate = true;
        if (!moss) continue;
        moss.clearUpdateRanges();
        moss.addUpdateRange(0, n);
        moss.needsUpdate = true;
      }
    }
    this.drawn = drawn;
  }

  // ---- collision ----------------------------------------------------------------------------

  private updateColliders(vehicle: THREE.Vector3): void {
    if (!this.physics) return;
    const { R, world } = this.physics;
    const c = config.rocks.collide;
    const bury = this.cfg.bury;
    const vgx = this.gridX(vehicle.x), vgz = this.gridZ(vehicle.z);
    const keep = this.keep;
    keep.clear();
    // Trees that are not drawn (the Low preset) are not solid either: no invisible obstacles.
    const solidTrees = config.rocks.trees.radius > 0;
    const snapRadius = config.rocks.trees.break.radius;
    const snap = this.snap;
    snap.n = 0;
    for (const chunk of this.chunks.values()) {
      if (!chunk) continue;
      const d = chunk.data;
      for (let i = 0; i < chunk.count; i++) {
        const o = i * ROCK_STRIDE;
        const kind = d[o + R_KIND];
        const tree = kind >= TREE_KIND;
        if (tree ? !solidTrees : 2 * d[o + R_SY] * (1 - bury) < c.minHeight) continue;
        const ex = d[o + R_GX] - vgx, ez = d[o + R_GZ] - vgz;
        const r = c.radius + (tree ? 0 : 2 * d[o + R_SX]);
        if (ex * ex + ez * ez > r * r) continue;
        const key = chunk.key * 4096 + i;
        if (tree && this.felled.has(key)) continue;
        keep.add(key);
        if (tree) {
          // The trunk (the crown is out of a car's reach): an upright cylinder.
          const h = d[o + R_SY];
          const radius = Math.max(0.05, TRUNK_RADIUS[kind - TREE_KIND] * d[o + R_SX] * 0.8);
          if (radius <= snapRadius) {
            const k = snap.n++;
            snap.gx[k] = d[o + R_GX];
            snap.gz[k] = d[o + R_GZ];
            snap.y[k] = d[o + R_Y];
            snap.h[k] = h;
            snap.r[k] = radius;
            snap.key[k] = key;
          }
          if (this.colliders.has(key)) continue;
          const half = 0.3 * h;
          const desc = R.ColliderDesc.cylinder(half, radius)
            .setTranslation(this.geo.localX(this.index.manifest.grid.originX + d[o + R_GX]), d[o + R_Y] + half, this.geo.localZ(this.index.manifest.grid.originY - d[o + R_GZ]))
            .setFriction(0.6);
          this.colliders.set(key, world.createCollider(desc));
          continue;
        }
        if (this.colliders.has(key)) continue;
        this.compose(d, o);
        // Hull points: the shape's corners, rotated and scaled (translation on the collider).
        const src = this.hulls[d[o + R_KIND]];
        const pts = this.hullScratch.subarray(0, src.length);
        const e = this.m.elements;
        // The buried part is flattened to just above the ground plane (local frame, which follows
        // the slope): it is invisible, and a hull reaching below the ground would let a wheel ray
        // that starts inside the rock report the rock's bottom, drawing the tyre underground.
        const floor = -(1 - 2 * bury) + GROUND_CLEARANCE / d[o + R_SY];
        for (let k = 0; k < src.length; k += 3) {
          const x = src[k], y = Math.max(src[k + 1], floor), z = src[k + 2];
          pts[k] = e[0] * x + e[4] * y + e[8] * z;
          pts[k + 1] = e[1] * x + e[5] * y + e[9] * z;
          pts[k + 2] = e[2] * x + e[6] * y + e[10] * z;
        }
        const desc = R.ColliderDesc.convexHull(pts);
        if (!desc) continue;
        desc.setTranslation(e[12], e[13], e[14]).setFriction(0.5);
        this.colliders.set(key, world.createCollider(desc));
      }
    }
    for (const [key, col] of this.colliders) {
      if (keep.has(key)) continue;
      world.removeCollider(col, false);
      this.colliders.delete(key);
    }
  }
}
