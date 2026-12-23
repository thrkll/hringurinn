/**
 * Street lamps (config.lights): poles at their OpenStreetMap positions (the region's feature
 * files, pipeline/build_features.py), their glow at night, and the light they cast.
 *
 * - Poles: one InstancedMesh (a tapered pole, an arm and a head whose underside glows at night),
 *   standing on the terrain with the arm reaching towards the nearest road centreline.
 * - Glow: one InstancedMesh of camera-facing additive sprites at the heads, at least a few pixels
 *   across so distant streets still sparkle, faded by the haze (San Andreas' "coronas").
 * - Light: lamps are drawn as soft discs into a top-down light map around the camera (half-float
 *   RGBA: light, and in alpha 1000 + the lamps' base height, max-blended), redrawn only after the
 *   camera moves. Atmosphere's nightLight() adds it in every hazed material, so terrain, roads,
 *   buildings, rocks and trees are lit by one texture fetch per pixel, and only at night.
 *
 * Lamps are kept in grid coordinates (metres east and south of the grid origin) and placed in the
 * scene on each rebuild, so the floating origin can move. Ground heights and arm directions are
 * looked up once per lamp, when the finest terrain level and the roads under it have loaded.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { config } from '../config.ts';
import type { GeoReference } from '../geo/GeoReference.ts';
import type { HeightSampler } from '../terrain/HeightSampler.ts';
import { rootDistance, type TileIndex } from '../terrain/manifest.ts';
import type { RoadNetwork } from '../terrain/RoadNetwork.ts';
import { HAZE_GLSL, patchChunks, patchSnow, type Atmosphere } from './Atmosphere.ts';

interface FeatureFile {
  version: number;
  kinds: string[];
  /** Per kind: gx, gz pairs in decimetres from the grid origin. */
  points: number[][];
}

/** Pole geometry is built for this height (m); instances scale it to theirs. */
const POLE = 8;

const key = (rx: number, ry: number): number => rx * 65536 + ry;

export class StreetLights {
  readonly group = new THREE.Group();
  private readonly index: TileIndex;
  private readonly geo: GeoReference;
  private readonly sampler: HeightSampler;
  private readonly roads: RoadNetwork | null;
  private readonly atmosphere: Atmosphere;
  private readonly rootSize: number;
  private readonly withFile = new Set<number>();
  private readonly files = new Map<number, 'loading' | 'loaded'>();
  private baseUrl: string | null = null;
  // Lamps: grid position, ground height (NaN until known, final once from the finest level),
  // yaw of the arm (NaN until the roads there are known) and height.
  private n = 0;
  private gx = new Float32Array(0);
  private gz = new Float32Array(0);
  private y = new Float32Array(0);
  private yFinal = new Uint8Array(0);
  private yaw = new Float32Array(0);
  private h = new Float32Array(0);
  /** The root tile each lamp came from (dropped together when far away). */
  private root = new Int32Array(0);
  private readonly poles: THREE.InstancedMesh;
  private readonly glows: THREE.InstancedMesh;
  private readonly glowUniforms: Record<string, THREE.IUniform>;
  // The light map.
  private readonly poolScene = new THREE.Scene();
  private readonly poolCamera = new THREE.Camera();
  private readonly pools: THREE.InstancedMesh;
  private readonly poolTarget: THREE.WebGLRenderTarget;
  private readonly poolRect = new THREE.Vector4();
  /** Scene positions of the lamps in the light map (x, base y, z of the light's centre), for lightAt. */
  private poolPos = new Float32Array(0);
  private poolN = 0;
  private poolX = Infinity;
  private poolZ = Infinity;
  private poolDirty = true;
  private readonly last = new THREE.Vector3(Infinity, 0, Infinity);
  private dirty = true;
  private timer = 0;
  private readonly m = new THREE.Matrix4();
  private readonly clear = new THREE.Color();

  constructor(index: TileIndex, geo: GeoReference, sampler: HeightSampler, roads: RoadNetwork | null, atmosphere: Atmosphere) {
    this.index = index;
    this.geo = geo;
    this.sampler = sampler;
    this.roads = roads;
    this.atmosphere = atmosphere;
    this.group.name = 'street-lights';
    const t = index.manifest.tiling;
    this.rootSize = t.tileCells * 2 ** (t.levels - 1) * index.manifest.grid.resolution;
    for (const [rx, ry] of index.manifest.features?.roots ?? []) this.withFile.add(key(rx, ry));
    const c = config.lights;
    const colour = new THREE.Vector3(...c.colour);
    const max = c.maxInstances;

    // Poles: Lambert with the haze, the head's underside glowing at night.
    const poleMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });
    poleMaterial.onBeforeCompile = (shader) => {
      atmosphere.patchShader(shader);
      shader.uniforms.uLampColour = { value: colour };
      shader.vertexShader = patchChunks(shader.vertexShader, [
        ['#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;'],
        ['#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;'],
        ['vHazeWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;', 'vHazeWorld = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;'],
      ]);
      shader.fragmentShader = patchChunks(shader.fragmentShader, [
        ['#include <common>', '#include <common>\nvarying float vGlow;\nuniform vec3 uLampColour;'],
        ['#include <color_fragment>', '#include <color_fragment>\ntotalEmissiveRadiance += vGlow * uLampColour * uLights * 3.0;'],
      ]);
      patchSnow(shader, 0.5, 0.9);
    };
    poleMaterial.fog = false;
    this.poles = new THREE.InstancedMesh(poleGeometry(c.arm), poleMaterial, max);
    this.poles.count = 0;
    this.poles.frustumCulled = false;
    this.poles.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.poles);

    // Glow sprites: additive, camera-facing, display colours (like the sky), faded by the haze.
    this.glowUniforms = {
      ...atmosphere.uniforms,
      uColour: { value: colour.clone().multiplyScalar(c.glow.intensity) },
      uSize: { value: c.glow.size },
      uMinPx: { value: c.glow.minPixels },
      uScale: { value: 600 },
      uFar: { value: c.glowRadius },
    };
    const glowMaterial = new THREE.ShaderMaterial({
      uniforms: this.glowUniforms,
      vertexShader: /* glsl */ `
        ${HAZE_GLSL()}
        uniform float uSize;
        uniform float uMinPx;
        uniform float uScale;
        uniform float uFar;
        varying vec2 vUv;
        varying float vFade;
        void main() {
          vec3 world = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          vec4 c = viewMatrix * vec4(world, 1.0);
          float dist = max(-c.z, 0.1);
          float size = max(uSize, uMinPx * dist / uScale);
          c.xy += position.xy * size;
          gl_Position = projectionMatrix * c;
          vUv = position.xy;
          vec3 ray = world - cameraPosition;
          float len = length(ray);
          float haze = hazeAmount(cameraPosition.y, ray / max(len, 1e-3), len);
          vFade = uLights * (1.0 - smoothstep(0.6 * uFar, uFar, dist)) * sqrt(uSize / size) * (1.0 - haze);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColour;
        varying vec2 vUv;
        varying float vFade;
        void main() {
          float d2 = dot(vUv, vUv);
          float a = exp(-d2 * 6.0) + 0.7 * exp(-d2 * 60.0);
          gl_FragColor = vec4(uColour * a * vFade, 1.0);
        }`,
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    this.glows = new THREE.InstancedMesh(new THREE.PlaneGeometry(2, 2), glowMaterial, max);
    this.glows.count = 0;
    this.glows.frustumCulled = false;
    this.glows.renderOrder = 2; // after the opaque scene
    this.glows.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.glows);

    // Light map: soft discs, light added and the base height max-blended.
    const p = c.pool;
    const poolMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uRect: { value: this.poolRect },
        uRadius: { value: p.radius },
        uMount: { value: p.mount },
        uColour: { value: colour.clone().multiplyScalar(p.intensity) },
      },
      vertexShader: /* glsl */ `
        uniform vec4 uRect;
        uniform float uRadius;
        varying vec2 vOff;
        varying float vBase;
        void main() {
          vec3 c = (instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          vOff = position.xy;
          vBase = c.y;
          vec2 uv = (c.xz + position.xy * uRadius - uRect.xy) * uRect.z;
          gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColour;
        uniform float uRadius;
        uniform float uMount;
        varying vec2 vOff;
        varying float vBase;
        void main() {
          float r = length(vOff) * uRadius;
          float h2 = uMount * uMount;
          float i = pow(h2 / (h2 + r * r), 1.5) * (1.0 - smoothstep(0.7 * uRadius, uRadius, r));
          gl_FragColor = vec4(uColour * i, vBase + 1000.0);
        }`,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquationAlpha: THREE.MaxEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
    });
    this.pools = new THREE.InstancedMesh(new THREE.PlaneGeometry(2, 2), poolMaterial, max);
    this.pools.count = 0;
    this.pools.frustumCulled = false;
    this.pools.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.poolScene.add(this.pools);
    this.poolTarget = new THREE.WebGLRenderTarget(p.texels, p.texels, {
      type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
    });
    this.poolTarget.texture.wrapS = this.poolTarget.texture.wrapT = THREE.ClampToEdgeWrapping;
    geo.onShift(() => {
      this.dirty = true;
      this.poolDirty = true;
    });
  }

  /** Lamps loaded, and drawn in the last rebuild (developer overlay, tests). */
  get loaded(): number {
    return this.n;
  }

  get drawn(): number {
    return this.poles.count;
  }

  /** Starts loading the lamps around the spawn point (the rest follow the camera). */
  start(baseUrl: string): void {
    if (!this.index.manifest.features) return;
    this.baseUrl = baseUrl;
    const { grid, spawn } = this.index.manifest;
    this.requestNear(spawn.x - grid.originX, grid.originY - spawn.y);
  }

  /**
   * Loads files near the camera, rebuilds the instances after the camera moves, and redraws the
   * light map at night. `pixels` = viewport height / (2 tan(fov / 2)), for the glows' least size.
   */
  update(dt: number, camera: THREE.Vector3, renderer: THREE.WebGLRenderer, pixels: number): void {
    if (!this.index.manifest.features) return;
    const gx = this.geo.projectedX(camera.x) - this.index.manifest.grid.originX;
    const gz = this.index.manifest.grid.originY - this.geo.projectedY(camera.z);
    this.timer -= dt;
    if (this.timer <= 0) {
      this.timer = 0.5;
      this.requestNear(gx, gz);
      this.dropFar(gx, gz);
    }
    const dx = camera.x - this.last.x, dz = camera.z - this.last.z;
    if (this.dirty || dx * dx + dz * dz > 400) {
      this.rebuild(camera);
      this.last.copy(camera);
      this.dirty = false;
    }
    this.glowUniforms.uScale.value = pixels;
    const night = (this.atmosphere.uniforms.uLights.value as number) > 0;
    this.glows.visible = night;
    const c = config.lights.pool;
    const px = camera.x - this.poolX, pz = camera.z - this.poolZ;
    if (night && (this.poolDirty || px * px + pz * pz > c.recentre * c.recentre)) {
      this.renderPools(renderer, camera.x, camera.z);
      this.poolDirty = false;
    }
  }

  private requestNear(gx: number, gz: number): void {
    if (this.baseUrl === null) return;
    const r = config.lights.loadRadius;
    const size = this.rootSize;
    for (let ry = Math.floor((gz - r) / size); ry <= Math.floor((gz + r) / size); ry++) {
      for (let rx = Math.floor((gx - r) / size); rx <= Math.floor((gx + r) / size); rx++) {
        const k = key(rx, ry);
        if (!this.withFile.has(k) || this.files.has(k)) continue;
        this.files.set(k, 'loading');
        const url = new URL(this.index.manifest.features!.path.replace('{x}', String(rx)).replace('{y}', String(ry)), this.baseUrl).href;
        fetch(url)
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json() as Promise<FeatureFile>;
          })
          .then((file) => {
            if (this.files.get(k) === 'loading') this.add(file, k);
          })
          .catch((err) => console.warn(`Street lamps ${rx},${ry} unavailable`, err))
          .finally(() => this.files.set(k, 'loaded'));
      }
    }
  }

  /** Drops the lamps of root tiles more than the load radius + config.overlays.keep away. */
  private dropFar(gx: number, gz: number): void {
    const far = config.lights.loadRadius + config.overlays.keep;
    let gone = false;
    for (const [k, state] of this.files) {
      if (state === 'loading' || rootDistance(gx, gz, Math.floor(k / 65536), k % 65536, this.rootSize) <= far) continue;
      this.files.delete(k);
      gone = true;
    }
    if (!gone) return;
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      if (!this.files.has(this.root[i])) continue;
      this.gx[n] = this.gx[i]; this.gz[n] = this.gz[i]; this.y[n] = this.y[i]; this.yFinal[n] = this.yFinal[i];
      this.yaw[n] = this.yaw[i]; this.h[n] = this.h[i]; this.root[n] = this.root[i];
      n++;
    }
    this.n = n;
    this.dirty = true;
    this.poolDirty = true;
  }

  /** Root tiles whose lamps are held (for tests and the developer overlay). */
  get filesHeld(): number {
    return this.files.size;
  }

  private add(file: FeatureFile, rootKey: number): void {
    const k = file.kinds.indexOf('street_lamp');
    const pts = k >= 0 ? file.points[k] : [];
    const add = pts.length / 2;
    if (!add) return;
    const need = this.n + add;
    if (need > this.gx.length) {
      const cap = Math.max(need, this.gx.length * 2);
      const grow = <T extends Float32Array | Uint8Array>(a: T, make: (n: number) => T): T => {
        const b = make(cap);
        b.set(a);
        return b;
      };
      this.gx = grow(this.gx, (n) => new Float32Array(n));
      this.gz = grow(this.gz, (n) => new Float32Array(n));
      this.y = grow(this.y, (n) => new Float32Array(n));
      this.yFinal = grow(this.yFinal, (n) => new Uint8Array(n));
      this.yaw = grow(this.yaw, (n) => new Float32Array(n));
      this.h = grow(this.h, (n) => new Float32Array(n));
      const root = new Int32Array(cap);
      root.set(this.root);
      this.root = root;
    }
    const [h0, h1] = config.lights.height;
    for (let i = 0; i < add; i++) {
      const j = this.n + i;
      const x = pts[2 * i], z = pts[2 * i + 1];
      this.gx[j] = x / 10;
      this.gz[j] = z / 10;
      this.y[j] = NaN;
      this.yFinal[j] = 0;
      this.yaw[j] = NaN;
      // Height by a hash of the position: varied but the same every time.
      const u = ((Math.imul(x | 0, 0x9e3779b1) ^ Math.imul(z | 0, 0x85ebca6b)) >>> 0) / 4294967296;
      this.h[j] = h0 + (h1 - h0) * u;
      this.root[j] = rootKey;
    }
    this.n = need;
    this.dirty = true;
    this.poolDirty = true;
  }

  /** Ground height and arm direction of lamp i (cached once final); false if the ground is not loaded. */
  private settle(i: number, x: number, z: number): boolean {
    if (!this.yFinal[i]) {
      const y = this.sampler.heightAt(x, z);
      if (y === null) return Number.isFinite(this.y[i]);
      this.y[i] = y;
      if (this.sampler.lastLevel === 0) this.yFinal[i] = 1;
    }
    if (Number.isNaN(this.yaw[i])) {
      const roads = this.roads;
      if (!roads || roads.loadedAt(x, z)) {
        this.yaw[i] = roads && roads.nearest(x, z, config.lights.roadSearch)
          ? Math.atan2(roads.nearX - x, roads.nearZ - z)
          : (this.h[i] * 7.31) % (2 * Math.PI); // no road near: any direction
      }
    }
    return true;
  }

  private rebuild(camera: THREE.Vector3): void {
    const c = config.lights;
    const { grid } = this.index.manifest;
    const cgx = this.geo.projectedX(camera.x) - grid.originX;
    const cgz = grid.originY - this.geo.projectedY(camera.z);
    const poleR2 = c.poleRadius * c.poleRadius, glowR2 = c.glowRadius * c.glowRadius;
    const max = c.maxInstances;
    const m = this.m;
    let np = 0, ng = 0;
    for (let i = 0; i < this.n; i++) {
      const ex = this.gx[i] - cgx, ez = this.gz[i] - cgz;
      const d2 = ex * ex + ez * ez;
      if (d2 > glowR2) continue;
      const x = this.geo.localX(grid.originX + this.gx[i]);
      const z = this.geo.localZ(grid.originY - this.gz[i]);
      if (!this.settle(i, x, z)) continue;
      const s = this.h[i] / POLE;
      const yaw = Number.isNaN(this.yaw[i]) ? 0 : this.yaw[i];
      const sin = Math.sin(yaw), cos = Math.cos(yaw);
      if (d2 <= poleR2 && np < max) {
        m.makeRotationY(yaw).scale(scaleOf(s)).setPosition(x, this.y[i], z);
        this.poles.setMatrixAt(np++, m);
      }
      if (ng < max) {
        // The head, at the end of the arm.
        m.makeTranslation(x + sin * c.arm * s, this.y[i] + (POLE - 0.2) * s, z + cos * c.arm * s);
        this.glows.setMatrixAt(ng++, m);
      }
    }
    for (const [mesh, count] of [[this.poles, np], [this.glows, ng]] as const) {
      mesh.count = count;
      mesh.instanceMatrix.clearUpdateRanges();
      mesh.instanceMatrix.addUpdateRange(0, count * 16);
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  /** Draws the light map around scene (cx, cz), snapped to its texels, and hands it to the shaders. */
  private renderPools(renderer: THREE.WebGLRenderer, cx: number, cz: number): void {
    const c = config.lights;
    const p = c.pool;
    const texel = p.size / p.texels;
    const x0 = Math.floor((cx - p.size / 2) / texel) * texel;
    const z0 = Math.floor((cz - p.size / 2) / texel) * texel;
    const { grid } = this.index.manifest;
    const m = this.m;
    let n = 0;
    for (let i = 0; i < this.n && n < c.maxInstances; i++) {
      if (!Number.isFinite(this.y[i])) continue;
      const x = this.geo.localX(grid.originX + this.gx[i]);
      const z = this.geo.localZ(grid.originY - this.gz[i]);
      if (x < x0 - p.radius || x > x0 + p.size + p.radius || z < z0 - p.radius || z > z0 + p.size + p.radius) continue;
      const s = this.h[i] / POLE;
      const yaw = Number.isNaN(this.yaw[i]) ? 0 : this.yaw[i];
      // Centred under the head; alpha carries the lamp's base height.
      const lx = x + Math.sin(yaw) * c.arm * s, lz = z + Math.cos(yaw) * c.arm * s;
      m.makeTranslation(lx, this.y[i], lz);
      if (this.poolPos.length < (n + 1) * 3) {
        const grown = new Float32Array(Math.max(3072, this.poolPos.length * 2));
        grown.set(this.poolPos);
        this.poolPos = grown;
      }
      this.poolPos[n * 3] = lx;
      this.poolPos[n * 3 + 1] = this.y[i];
      this.poolPos[n * 3 + 2] = lz;
      this.pools.setMatrixAt(n++, m);
    }
    this.pools.count = n;
    this.poolN = n;
    this.pools.instanceMatrix.clearUpdateRanges();
    this.pools.instanceMatrix.addUpdateRange(0, n * 16);
    this.pools.instanceMatrix.needsUpdate = true;
    this.poolRect.set(x0, z0, 1 / p.size, 0);
    const alpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clear);
    const target = renderer.getRenderTarget();
    renderer.setRenderTarget(this.poolTarget);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    if (n) renderer.render(this.poolScene, this.poolCamera);
    renderer.setRenderTarget(target);
    renderer.setClearColor(this.clear, alpha);
    const u = this.atmosphere.uniforms;
    u.uLampMap.value = this.poolTarget.texture;
    (u.uLampRect.value as THREE.Vector4).set(x0, z0, 1 / p.size, 1);
    this.poolX = cx;
    this.poolZ = cz;
  }

  /**
   * The lamps' light at scene point (x, y, z), as the light map gives it (without the day/night
   * factor), into `out`: for the car, whose materials are not hazed. No allocation.
   */
  lightAt(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = config.lights.pool;
    const r2 = p.radius * p.radius, h2 = p.mount * p.mount;
    let sum = 0;
    const pos = this.poolPos;
    for (let i = 0; i < this.poolN; i++) {
      const dx = pos[i * 3] - x, dz = pos[i * 3 + 2] - z;
      const d2 = dx * dx + dz * dz;
      if (d2 >= r2) continue;
      const above = y - pos[i * 3 + 1];
      if (above > 14 || above < -8) continue;
      const r = Math.sqrt(d2);
      const edge = Math.min(1, Math.max(0, (r - 0.7 * p.radius) / (0.3 * p.radius)));
      sum += (h2 / (h2 + d2)) ** 1.5 * (1 - edge * edge * (3 - 2 * edge));
    }
    const c = config.lights.colour;
    sum *= p.intensity / (1 + 0.4 * sum * p.intensity * c[0]);
    return out.set(c[0] * sum, c[1] * sum, c[2] * sum);
  }

  dispose(): void {
    this.poolTarget.dispose();
    this.poles.geometry.dispose();
    this.glows.geometry.dispose();
    this.pools.geometry.dispose();
  }
}

const scaleVec = new THREE.Vector3();
const scaleOf = (s: number): THREE.Vector3 => scaleVec.set(s, s, s);

/**
 * A street lamp 8 m tall with its base at the origin and the arm along +z: a tapered grey pole, a
 * slightly rising arm and a flat head whose underside glows (aGlow = 1). Vertex colours.
 */
function poleGeometry(arm: number): THREE.BufferGeometry {
  const grey = new THREE.Color().setRGB(0.42, 0.43, 0.44, THREE.SRGBColorSpace);
  const dark = new THREE.Color().setRGB(0.22, 0.23, 0.24, THREE.SRGBColorSpace);
  const lens = new THREE.Color().setRGB(0.95, 0.85, 0.7, THREE.SRGBColorSpace);
  const part = (g: THREE.BufferGeometry, colour: THREE.Color, glow: number): THREE.BufferGeometry => {
    const ng = g.index ? g.toNonIndexed() : g;
    const n = ng.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) col.set([colour.r, colour.g, colour.b], i * 3);
    ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
    ng.setAttribute('aGlow', new THREE.BufferAttribute(new Float32Array(n).fill(glow), 1));
    ng.deleteAttribute('uv');
    return ng;
  };
  const pole = new THREE.CylinderGeometry(0.06, 0.1, POLE, 6, 1, true).translate(0, POLE / 2, 0);
  const armLen = Math.hypot(arm, 0.25);
  const armG = new THREE.CylinderGeometry(0.04, 0.05, armLen, 4, 1, true)
    .rotateX(Math.PI / 2 - Math.atan2(0.25, arm)).translate(0, POLE - 0.15, arm / 2);
  const head = new THREE.BoxGeometry(0.28, 0.12, 0.6).translate(0, POLE - 0.05, arm);
  const lensG = new THREE.PlaneGeometry(0.22, 0.5).rotateX(Math.PI / 2).translate(0, POLE - 0.115, arm);
  const parts = [part(pole, grey, 0), part(armG, grey, 0), part(head, dark, 0), part(lensG, lens, 1)];
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeVertexNormals();
  return g;
}
