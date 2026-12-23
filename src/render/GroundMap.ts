/**
 * Town ground (config.ground): a top-down map around the camera that the terrain shader paints the
 * ground from, sharper than the 10 m land-cover samples.
 *
 * - Areas: OpenStreetMap lawns and parks, car parks and squares, gravel lots (the region's ground
 *   files, pipeline/build_ground.py), triangulated in a worker (earcut), one mesh per file.
 * - Margins around buildings (src/terrain/ground.ts buildingHalo): gardens around houses, paved
 *   yards around industrial buildings, and contact shade at the foot of every wall. Built per
 *   building cell when the map first covers it, and kept while it is near.
 *
 * Everything is drawn into an RGBA8 target (R lawn, G paved, B gravel, A contact shade; all
 * max-blended, so the order does not matter) only after the camera moves `recentre` m or new data
 * arrives. The terrain reads it with one texture fetch per pixel (TerrainMaterial.ts).
 * Map geometry is in grid metres; the map rectangle is converted in double precision on the CPU.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import type { GeoReference } from '../geo/GeoReference.ts';
import { rootDistance, type TileIndex } from '../terrain/manifest.ts';
import type { BuildingSet } from '../terrain/buildings.ts';
import { buildingHalo, type GroundMesh } from '../terrain/ground.ts';
import type { Atmosphere } from './Atmosphere.ts';
import type { Buildings } from './Buildings.ts';

const key = (rx: number, ry: number): number => rx * 65536 + ry;

export class GroundMap {
  private readonly index: TileIndex;
  private readonly geo: GeoReference;
  private readonly atmosphere: Atmosphere;
  private readonly buildings: Buildings;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();
  private readonly target: THREE.WebGLRenderTarget;
  private readonly material: THREE.ShaderMaterial;
  /** The map in grid metres: x0, z0, 1 / size. */
  private readonly gridRect = new THREE.Vector4();
  private readonly rootSize: number;
  private readonly withFile = new Set<number>();
  private readonly files = new Map<number, 'loading' | 'loaded'>();
  /** Area meshes by root tile (dropped when far away). */
  private readonly areas = new Map<number, THREE.Mesh>();
  /** Building margins by building cell key. */
  private readonly halos = new Map<number, { set: BuildingSet; mesh: THREE.Mesh }>();
  private baseUrl: string | null = null;
  private worker: Worker | null = null;
  private readonly pending = new Map<number, { resolve: (m: GroundMesh) => void; reject: (e: Error) => void }>();
  private nextJob = 0;
  private dirty = true;
  private timer = 0;
  private cx = Infinity;
  private cz = Infinity;
  private readonly clear = new THREE.Color();

  constructor(index: TileIndex, geo: GeoReference, atmosphere: Atmosphere, buildings: Buildings) {
    this.index = index;
    this.geo = geo;
    this.atmosphere = atmosphere;
    this.buildings = buildings;
    const t = index.manifest.tiling;
    this.rootSize = t.tileCells * 2 ** (t.levels - 1) * index.manifest.grid.resolution;
    for (const [rx, ry] of index.manifest.ground?.roots ?? []) this.withFile.add(key(rx, ry));
    const c = config.ground;
    this.target = new THREE.WebGLRenderTarget(c.texels, c.texels, {
      type: THREE.UnsignedByteType, format: THREE.RGBAFormat, depthBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
    });
    this.target.texture.wrapS = this.target.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.material = new THREE.ShaderMaterial({
      uniforms: { uRect: { value: this.gridRect }, uContact: { value: c.contact.width } },
      vertexShader: /* glsl */ `
        uniform vec4 uRect;
        attribute float code;
        varying vec2 vC;
        void main() {
          vC = vec2(position.z, code);
          vec2 uv = (position.xy - uRect.xy) * uRect.z;
          gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform float uContact;
        varying vec2 vC; // metres from the wall, class × 100 + reach (0: a filled area)
        void main() {
          float cls = floor(vC.y / 100.0 + 0.01);
          float reach = vC.y - 100.0 * cls;
          float w = reach > 0.25 ? 1.0 - smoothstep(0.5 * reach, reach, vC.x) : 1.0;
          float contact = reach > 0.25 ? 1.0 - smoothstep(0.0, uContact, vC.x) : 0.0;
          gl_FragColor = vec4(cls < 0.5 ? w : 0.0, abs(cls - 1.0) < 0.5 ? w : 0.0, abs(cls - 2.0) < 0.5 ? w : 0.0, contact);
        }`,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendEquationAlpha: THREE.MaxEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    geo.onShift(() => (this.dirty = true));
  }

  /** Starts loading the ground around the spawn point (the rest follows the camera). */
  start(baseUrl: string): void {
    if (!this.index.manifest.ground && !this.index.manifest.buildings) return;
    this.baseUrl = baseUrl;
    const { grid, spawn } = this.index.manifest;
    this.requestNear(spawn.x - grid.originX, grid.originY - spawn.y);
  }

  update(dt: number, camera: THREE.Vector3, renderer: THREE.WebGLRenderer): void {
    if (this.baseUrl === null) return;
    const { grid } = this.index.manifest;
    const c = config.ground;
    // Camera in grid metres.
    const gx = this.geo.projectedX(camera.x) - grid.originX;
    const gz = grid.originY - this.geo.projectedY(camera.z);
    this.timer -= dt;
    if (this.timer > 0) return;
    this.timer = 0.25;
    this.requestNear(gx, gz);
    this.dropFar(gx, gz);
    const moved = Math.hypot(gx - this.cx, gz - this.cz) > c.recentre;
    if (moved) {
      this.cx = gx;
      this.cz = gz;
      this.dirty = true;
    }
    if (this.updateHalos()) this.dirty = true;
    if (this.dirty) this.render(renderer);
  }

  /** Builds the margins of building cells the map covers (a few per update) and drops far ones. */
  private updateHalos(): boolean {
    const c = config.ground;
    const half = c.size / 2 + 30;
    const cell = config.buildings.cell;
    let built = 0;
    const seen = new Set<number>();
    this.buildings.forEachCell((k, set, ids, x, z) => {
      if (x + cell < this.cx - half || x > this.cx + half || z + cell < this.cz - half || z > this.cz + half) return;
      seen.add(k);
      const have = this.halos.get(k);
      if ((have && have.set === set) || built >= 4) return;
      if (have) this.dropHalo(k);
      const m = buildingHalo(set, ids, c.halo, c.contact.width, 0, 0);
      const mesh = this.meshOf(m);
      this.scene.add(mesh);
      this.halos.set(k, { set, mesh });
      built++;
    });
    for (const k of this.halos.keys()) if (!seen.has(k)) this.dropHalo(k);
    return built > 0;
  }

  /** Drops the areas of root tiles more than the load radius + config.overlays.keep away. */
  private dropFar(gx: number, gz: number): void {
    const far = config.ground.loadRadius + config.overlays.keep;
    for (const [k, state] of this.files) {
      if (state === 'loading' || rootDistance(gx, gz, Math.floor(k / 65536), k % 65536, this.rootSize) <= far) continue;
      const mesh = this.areas.get(k);
      if (mesh) {
        this.scene.remove(mesh);
        mesh.geometry.dispose();
        this.areas.delete(k);
        this.dirty = true;
      }
      this.files.delete(k);
    }
  }

  /** Root tiles whose areas are held (for tests and the developer overlay). */
  get filesHeld(): number {
    return this.files.size;
  }

  private dropHalo(k: number): void {
    const h = this.halos.get(k);
    if (!h) return;
    this.scene.remove(h.mesh);
    h.mesh.geometry.dispose();
    this.halos.delete(k);
  }

  private meshOf(m: GroundMesh): THREE.Mesh {
    const g = new THREE.BufferGeometry();
    const v = new THREE.InterleavedBuffer(m.vertices, 4);
    g.setAttribute('position', new THREE.InterleavedBufferAttribute(v, 3, 0));
    g.setAttribute('code', new THREE.InterleavedBufferAttribute(v, 1, 3));
    const mesh = new THREE.Mesh(g, this.material);
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    return mesh;
  }

  private render(renderer: THREE.WebGLRenderer): void {
    const c = config.ground;
    const { grid } = this.index.manifest;
    const texel = c.size / c.texels;
    // Snapped to texels, so a redraw does not shift the pattern under the camera.
    const x0 = Math.floor((this.cx - c.size / 2) / texel) * texel;
    const z0 = Math.floor((this.cz - c.size / 2) / texel) * texel;
    this.gridRect.set(x0, z0, 1 / c.size, 0);
    const alpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clear);
    const target = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.render(this.scene, this.camera);
    renderer.setRenderTarget(target);
    renderer.setClearColor(this.clear, alpha);
    const u = this.atmosphere.uniforms;
    u.uGroundMap.value = this.target.texture;
    // Scene coordinates of the map's corner (grid x east, z south = scene x, z).
    (u.uGroundGrid.value as THREE.Vector2).set(x0, z0);
    (u.uGroundRect.value as THREE.Vector4).set(this.geo.localX(grid.originX + x0), this.geo.localZ(grid.originY - z0), 1 / c.size, 1);
    this.dirty = false;
  }

  /** Fetches the ground files of the root tiles within the load radius of grid point (gx, gz). */
  private requestNear(gx: number, gz: number): void {
    if (this.baseUrl === null || !this.withFile.size) return;
    const r = config.ground.loadRadius;
    const size = this.rootSize;
    for (let ry = Math.floor((gz - r) / size); ry <= Math.floor((gz + r) / size); ry++) {
      for (let rx = Math.floor((gx - r) / size); rx <= Math.floor((gx + r) / size); rx++) {
        const k = key(rx, ry);
        if (!this.withFile.has(k) || this.files.has(k)) continue;
        this.files.set(k, 'loading');
        this.load(rx, ry)
          .then((m) => {
            if (this.files.get(k) !== 'loading') return;
            const mesh = this.meshOf(m);
            this.scene.add(mesh);
            this.areas.set(k, mesh);
            this.dirty = true;
          })
          .catch((err) => console.warn(`Town ground ${rx},${ry} unavailable`, err))
          .finally(() => this.files.set(k, 'loaded'));
      }
    }
  }

  private load(rx: number, ry: number): Promise<GroundMesh> {
    const info = this.index.manifest.ground!;
    const url = new URL(info.path.replace('{x}', String(rx)).replace('{y}', String(ry)), this.baseUrl!).href;
    if (!this.worker) {
      this.worker = new Worker(new URL('../terrain/groundWorker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<{ id: number; mesh?: GroundMesh; error?: string }>) => {
        const job = this.pending.get(e.data.id);
        this.pending.delete(e.data.id);
        if (e.data.mesh) job?.resolve(e.data.mesh);
        else job?.reject(new Error(e.data.error));
      };
    }
    const id = this.nextJob++;
    return new Promise<GroundMesh>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ id, url });
    });
  }
}
