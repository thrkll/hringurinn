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
import { patchChunks, type Atmosphere } from './Atmosphere.ts';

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
  });
  const n = w.styles.length;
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
      uniform vec3 uDoorColour[${n}];`],
    ['#include <color_fragment>', /* glsl */ `#include <color_fragment>
      // Derivatives outside the branch: they are undefined in divergent control flow.
      float fu = fwidth(vFacade.x) + 1e-4, fv = fwidth(vFacade.y) + 1e-4;
      if (vFacade.w > 0.5) {
        float style = floor(vFacade.w / 1000.0);
        float top = vFacade.w - style * 1000.0; // wall height above the floor
        float hasDoor = step(500.0, top);
        top -= 500.0 * hasDoor;
        int si = clamp(int(style) - 1, 0, ${n - 1});
        vec4 st = uWinStyle[si];
        float width = uWinWidth[si];
        float u = vFacade.x, v = vFacade.y, hl = vFacade.z;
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
        float nearDoor = 1.0 - far; // one door per building is too small to matter far away
        diffuseColor.rgb = mix(diffuseColor.rgb, uWinFrame, doorFrame * nearDoor);
        diffuseColor.rgb = mix(diffuseColor.rgb, uDoorColour[si], door * nearDoor);
      }`],
    [
      '#include <emissivemap_fragment>',
      /* glsl */ `#include <emissivemap_fragment>
      // Settled snow on roofs (SkyController; normal is in view space here).
      float roofUp = dot(normal, normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz));
      diffuseColor.rgb = mix(diffuseColor.rgb, uSnowColour, uSnow * smoothstep(0.6, 0.85, roofUp));`,
    ],
  ]);
}
