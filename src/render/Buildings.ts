/**
 * Buildings around the camera, from the region's building files (OpenStreetMap footprints,
 * preprocessed by pipeline/build_buildings.py; one file per root tile, fetched when the camera or
 * the car comes within `config.buildings.loadRadius`). Buildings are grouped in square cells; each cell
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
import { BuildingSet, buildingGeometry, cellKey, type BuildingData } from '../terrain/buildings.ts';
import { patchChunks, patchSnow, type Atmosphere } from './Atmosphere.ts';

interface Cell {
  key: number;
  /** Cell origin in grid metres. */
  x: number;
  z: number;
  ids: number[];
  /** The root tile's footprints the ids refer to. */
  set: BuildingSet;
  mesh: THREE.Mesh | null;
  /** Terrain level the ground heights came from (rebuilt with level 0 when near). */
  level: number;
  collider: RAPIER.Collider | null;
}

export class Buildings {
  readonly group = new THREE.Group();
  private readonly index: TileIndex;
  private readonly geo: GeoReference;
  private readonly sampler: HeightSampler;
  private readonly material: THREE.MeshLambertMaterial;
  private readonly cells = new Map<number, Cell>();
  private physics: { R: typeof RAPIER.default; world: RAPIER.World } | null = null;
  private timer = 0;
  private drawnCount = 0;
  private baseUrl: string | null = null;
  /** Root tile size (m) and the state of each root tile's file by key: loading or loaded (or failed). */
  private readonly rootSize: number;
  private readonly files = new Map<number, 'loading' | 'loaded'>();
  /** Root tiles that have a building file. */
  private readonly withFile = new Set<number>();

  constructor(index: TileIndex, geo: GeoReference, sampler: HeightSampler, atmosphere: Atmosphere) {
    this.index = index;
    this.geo = geo;
    this.sampler = sampler;
    this.group.name = 'buildings';
    const t = index.manifest.tiling;
    this.rootSize = t.tileCells * 2 ** (t.levels - 1) * index.manifest.grid.resolution;
    for (const [rx, ry] of index.manifest.buildings?.roots ?? []) this.withFile.add(cellKey(rx, ry));
    this.material = new THREE.MeshLambertMaterial({ vertexColors: true });
    this.material.onBeforeCompile = (shader) => {
      atmosphere.patchShader(shader);
      patchWindows(shader);
    };
    // Floating origin: move the cell meshes (their colliders are moved by PhysicsWorld).
    geo.onShift((dx, dz) => {
      for (const c of this.cells.values()) {
        if (!c.mesh) continue;
        c.mesh.position.x -= dx;
        c.mesh.position.z -= dz;
      }
    });
  }

  /** Starts loading the footprints around the spawn point (the rest follow the camera and car). */
  start(baseUrl: string): void {
    this.baseUrl = baseUrl;
    const { grid, spawn } = this.index.manifest;
    this.requestNear(spawn.x - grid.originX, grid.originY - spawn.y);
  }

  /**
   * Whether the footprints at grid point (gx, gz) are known: its root tile's file has loaded (or
   * failed), or it has none. Rocks and trees wait for this, so none lands inside a building.
   */
  readyAt(gx: number, gz: number): boolean {
    const key = cellKey(Math.floor(gx / this.rootSize), Math.floor(gz / this.rootSize));
    return !this.withFile.has(key) || this.files.get(key) === 'loaded';
  }

  /** Whether (gx, gz) lies inside a footprint or within `margin` metres of one. */
  contains(gx: number, gz: number, margin: number): boolean {
    const c = config.buildings.cell;
    // Footprints are much smaller than a cell, but one can reach into the next cell.
    const cx = Math.floor(gx / c), cz = Math.floor(gz / c);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cell = this.cells.get(cellKey(cx + dx, cz + dz));
        if (!cell) continue;
        for (let k = 0; k < cell.ids.length; k++) if (cell.set.inside(cell.ids[k], gx, gz, margin)) return true;
      }
    }
    return false;
  }

  /** Whether a building's bounding box is within `radius` metres of (gx, gz) (radius ≤ cell size). */
  near(gx: number, gz: number, radius: number): boolean {
    const c = config.buildings.cell;
    const cx = Math.floor(gx / c), cz = Math.floor(gz / c);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cell = this.cells.get(cellKey(cx + dx, cz + dz));
        if (cell && cell.set.nearAny(cell.ids, gx, gz, radius)) return true;
      }
    }
    return false;
  }

  /** Fetches the files of the root tiles within the load radius of grid point (gx, gz). */
  private requestNear(gx: number, gz: number): void {
    if (this.baseUrl === null || !this.withFile.size) return;
    const r = Math.max(config.buildings.loadRadius, config.buildings.radius + 1000);
    const size = this.rootSize;
    for (let ry = Math.floor((gz - r) / size); ry <= Math.floor((gz + r) / size); ry++) {
      for (let rx = Math.floor((gx - r) / size); rx <= Math.floor((gx + r) / size); rx++) {
        const key = cellKey(rx, ry);
        if (!this.withFile.has(key) || this.files.has(key)) continue;
        const ex = Math.max(rx * size - gx, 0, gx - (rx + 1) * size);
        const ez = Math.max(ry * size - gz, 0, gz - (ry + 1) * size);
        if (ex * ex + ez * ez > r * r) continue;
        this.files.set(key, 'loading');
        this.loadFile(rx, ry)
          .catch((err) => console.warn(`Buildings ${rx},${ry} unavailable`, err))
          .finally(() => this.files.set(key, 'loaded'));
      }
    }
  }

  private worker: Worker | null = null;
  private readonly pending = new Map<number, { resolve: (d: BuildingData) => void; reject: (e: Error) => void }>();
  private nextJob = 0;

  /** Fetches and decodes a root tile's file in the worker (no hitch for a city's few MB). */
  private async loadFile(rx: number, ry: number): Promise<void> {
    const info = this.index.manifest.buildings!;
    const path = info.path.replace('{x}', String(rx)).replace('{y}', String(ry));
    if (!this.worker) {
      this.worker = new Worker(new URL('../terrain/buildingsWorker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<{ id: number; data?: BuildingData; error?: string }>) => {
        const job = this.pending.get(e.data.id);
        this.pending.delete(e.data.id);
        if (e.data.data) job?.resolve(e.data.data);
        else job?.reject(new Error(e.data.error));
      };
    }
    const id = this.nextJob++;
    const data = await new Promise<BuildingData>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ id, url: new URL(path, this.baseUrl!).href });
    });
    const set = new BuildingSet(data, config.buildings.cell);
    for (const [key, ids] of set.cells) {
      const cx = Math.floor(set.xs[set.start[ids[0]]] / set.cellSize);
      const cz = Math.floor(set.zs[set.start[ids[0]]] / set.cellSize);
      this.cells.set(key, { key, x: cx * set.cellSize, z: cz * set.cellSize, ids, set, mesh: null, level: 99, collider: null });
    }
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
    const { grid } = this.index.manifest;
    const cfg = config.buildings;
    const half = cfg.cell / 2;
    this.timer -= dt;
    if (this.timer > 0) return;
    this.timer = 0.25;
    this.requestNear(this.geo.projectedX(camera.x) - grid.originX, grid.originY - this.geo.projectedY(camera.z));
    if (vehicle) this.requestNear(this.geo.projectedX(vehicle.x) - grid.originX, grid.originY - this.geo.projectedY(vehicle.z));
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
    const set = c.set;
    const { grid } = this.index.manifest;
    const k = set.start[c.ids[0]];
    if (this.sampler.heightAt(this.geo.localX(grid.originX + set.xs[k]), this.geo.localZ(grid.originY - set.zs[k])) === null) return false;
    return this.sampler.lastLevel < c.level;
  }

  private build(c: Cell): boolean {
    const set = c.set;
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
    g.setAttribute('facade', new THREE.BufferAttribute(mesh.facade.slice(), 4));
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

/**
 * Windows drawn by the building shader from the `facade` attribute (src/terrain/buildings.ts): rows
 * per storey, centred on each wall, antialiased with screen-space derivatives, and blended into
 * their average tone where they get too small to draw (no shimmer far away). No texture.
 */
function patchWindows(shader: THREE.WebGLProgramParametersWithUniforms): void {
  const w = config.buildings.windows;
  const lit = w.lit;
  const average = new THREE.Vector3();
  for (const c of lit.colours) average.add(new THREE.Vector3(c[0], c[1], c[2]));
  average.divideScalar(lit.colours.length);
  const glass = new THREE.Color().setRGB(w.glass[0], w.glass[1], w.glass[2], THREE.SRGBColorSpace);
  const frame = new THREE.Color().setRGB(w.frameColour[0], w.frameColour[1], w.frameColour[2], THREE.SRGBColorSpace);
  Object.assign(shader.uniforms, {
    uWinStyle: { value: w.styles.map((st) => new THREE.Vector4(st[0], st[1], st[2], st[3])) },
    uWinWidth: { value: w.styles.map((st) => st[4]) },
    uWinGlass: { value: glass },
    uWinFrame: { value: frame },
    uWinFrameWidth: { value: w.frame },
    uWinFade: { value: w.fade },
    uDoor: { value: w.doors.map((d) => new THREE.Vector2(d[0], d[1])) },
    uDoorColour: { value: w.doors.map((d) => new THREE.Color().setRGB(d[2], d[3], d[4], THREE.SRGBColorSpace)) },
    uLitColour: { value: lit.colours.map((c) => new THREE.Vector3(c[0], c[1], c[2])) },
    uLitAverage: { value: average },
    uLitIntensity: { value: lit.intensity },
    uLitVary: { value: lit.vary },
  });
  const n = w.styles.length;
  const nc = lit.colours.length;
  shader.vertexShader = patchChunks(shader.vertexShader, [
    ['#include <common>', '#include <common>\nattribute vec4 facade;\nvarying vec4 vFacade;'],
    ['#include <begin_vertex>', '#include <begin_vertex>\nvFacade = facade;'],
  ]);
  shader.fragmentShader = patchChunks(shader.fragmentShader, [
    ['#include <common>', `#include <common>
      varying vec4 vFacade;
      uniform vec4 uWinStyle[${n}]; // storey, sill, head, spacing (m)
      uniform float uWinWidth[${n}];
      uniform vec3 uWinGlass;
      uniform vec3 uWinFrame;
      uniform float uWinFrameWidth;
      uniform float uWinFade;
      uniform vec2 uDoor[${n}]; // width, height (m)
      uniform vec3 uDoorColour[${n}];
      uniform vec3 uLitColour[${nc}];
      uniform vec3 uLitAverage;
      uniform float uLitIntensity;
      uniform float uLitVary;`],
    ['#include <color_fragment>', /* glsl */ `#include <color_fragment>
      // Derivatives outside the branch: they are undefined in divergent control flow.
      float fu = fwidth(vFacade.x) + 1e-4, fv = fwidth(vFacade.y) + 1e-4;
      vec3 winGlow = vec3(0.0);
      if (vFacade.w > 0.5) {
        float style = floor(vFacade.w / 1000.0);
        float top = vFacade.w - style * 1000.0; // wall height above the floor
        float hasDoor = step(500.0, top);
        top -= 500.0 * hasDoor;
        int si = clamp(int(style) - 1, 0, ${n - 1});
        vec4 st = uWinStyle[si];
        float width = uWinWidth[si];
        float seed = floor(vFacade.z / 1000.0); // the building's, for lit windows
        float u = vFacade.x, v = vFacade.y, hl = vFacade.z - 1000.0 * seed;
        // Columns: as many windows as fit, 0.4 m clear of the corners, centred on the wall.
        float cols = floor((2.0 * hl - 0.8 - width) / st.w) + 1.0;
        float t = u / st.w + (cols - 1.0) * 0.5;
        float k = clamp(floor(t + 0.5), 0.0, max(cols - 1.0, 0.0));
        float du = abs(t - k) * st.w;
        // Rows: one per storey whose window head stays 0.25 m under the eaves.
        float storey = floor(v / st.x);
        float fy = v - storey * st.x;
        float fr = uWinFrameWidth;
        float here = step(0.0, v) * step(storey * st.x + st.z, top - 0.25) * step(0.5, cols);
        // The door, in the middle of the longest wall; no window next to it in its storey.
        vec2 dr = uDoor[si];
        float dh = min(dr.y, top - 0.3);
        float doorZone = hasDoor * step(abs(u), 0.5 * dr.x + fr + 0.25) * step(v, max(st.x, dh + 0.3));
        here *= 1.0 - doorZone;
        float onDoorWall = hasDoor * step(0.0, v) * step(1.0, hl) * step(1.8, dh);
        float door = onDoorWall * (1.0 - smoothstep(0.5 * dr.x - fu, 0.5 * dr.x + fu, abs(u)))
          * (1.0 - smoothstep(dh - fv, dh + fv, v));
        float doorFrame = onDoorWall * (1.0 - smoothstep(0.5 * dr.x + fr - fu, 0.5 * dr.x + fr + fu, abs(u)))
          * (1.0 - smoothstep(dh + fr - fv, dh + fr + fv, v));
        float g = (1.0 - smoothstep(width * 0.5 - fu, width * 0.5 + fu, du))
          * smoothstep(st.y - fv, st.y + fv, fy) * (1.0 - smoothstep(st.z - fv, st.z + fv, fy)) * here;
        float f = (1.0 - smoothstep(width * 0.5 + fr - fu, width * 0.5 + fr + fu, du))
          * smoothstep(st.y - fr - fv, st.y - fr + fv, fy) * (1.0 - smoothstep(st.z + fr - fv, st.z + fr + fv, fy)) * here;
        // Far away: the average share of frame and glass on the walls that have windows.
        float rows = floor((top - 0.25 - st.z) / st.x) + 1.0;
        float wall = step(0.5, cols) * step(0.5, rows) * step(0.0, v) * step(v, rows * st.x);
        float far = smoothstep(uWinFade * 0.4, uWinFade, max(fu, fv));
        g = mix(g, wall * (width / st.w) * ((st.z - st.y) / st.x), far);
        f = mix(f, wall * ((width + 2.0 * fr) / st.w) * ((st.z - st.y + 2.0 * fr) / st.x), far);
        diffuseColor.rgb = mix(diffuseColor.rgb, uWinFrame, f);
        diffuseColor.rgb = mix(diffuseColor.rgb, uWinGlass, f > 1e-3 ? min(g / f, 1.0) : 0.0);
        // Lit windows after dusk: a hash per window (building, wall, storey, column) decides
        // whether it is lit, its colour and brightness; far away, the wall glows at the average.
        if (uLights > 0.0) {
          float hw = fract(sin(dot(vec4(seed, k, storey, hl + top * 7.31), vec4(12.9898, 78.233, 37.719, 4.581))) * 43758.5453);
          int ci = int(min(fract(hw * 13.17 + 0.31) * ${nc}.0, ${nc - 1}.0));
          // Brighter near the ceiling light; some windows behind warm curtains.
          float rise = clamp((fy - st.y) / max(st.z - st.y, 0.1), 0.0, 1.0);
          vec3 curtain = fract(hw * 3.11) < 0.3 ? vec3(0.95, 0.55, 0.32) : vec3(1.0);
          vec3 litNear = step(hw, uLitShare) * uLitColour[ci] * curtain * (0.65 + 0.55 * rise)
            * (1.0 + uLitVary * (2.0 * fract(hw * 7.73) - 1.0));
          winGlow = mix(litNear, uLitShare * uLitAverage, far) * g * uLitIntensity * uLights;
        }
        float nearDoor = 1.0 - far; // one door per building is too small to matter far away
        diffuseColor.rgb = mix(diffuseColor.rgb, uWinFrame, doorFrame * nearDoor);
        diffuseColor.rgb = mix(diffuseColor.rgb, uDoorColour[si], door * nearDoor);
      }
      totalEmissiveRadiance += winGlow;`],
  ]);
  patchSnow(shader, 0.6, 0.85); // roofs
}
