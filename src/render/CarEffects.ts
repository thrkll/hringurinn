/**
 * Damage effects at the car (src/vehicle/Damage.ts): smoke from the engine bay (light, then
 * heavy), fire, and an explosion burst. Two point clouds (smoke with normal blending, fire with
 * additive blending) with per-particle size and opacity; soft round sprites are drawn in the
 * shader (no texture). A fixed pool of particles: no allocation per frame.
 */
import * as THREE from 'three';
import type { DamageStage } from '../vehicle/Damage.ts';

const SMOKE = 220;
const ATTRIBUTES = ['position', 'aSize', 'aAlpha', 'aColor'];
const FIRE = 160;
const SPRAY = 360;
const DUST = 200;

const vertex = /* glsl */ `
  attribute float aSize;
  attribute float aAlpha;
  attribute vec3 aColor;
  varying float vAlpha;
  varying vec3 vColor;
  uniform float uScale;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = aSize * uScale / max(0.1, -mv.z);
    vAlpha = aAlpha;
    vColor = aColor;
  }`;
const fragment = /* glsl */ `
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.15, d) * vAlpha;
    if (a < 0.01) discard;
    gl_FragColor = vec4(vColor, a);
  }`;

class Cloud {
  readonly points: THREE.Points;
  readonly pos: Float32Array;
  readonly vel: Float32Array;
  readonly age: Float32Array;
  readonly life: Float32Array;
  readonly size0: Float32Array;
  readonly grow: Float32Array;
  readonly alpha0: Float32Array;
  readonly kind: Uint8Array;
  private readonly size: Float32Array;
  private readonly alpha: Float32Array;
  private readonly color: Float32Array;
  private next = 0;
  private wasAlive = true;
  readonly count: number;
  private readonly palette: number[][];

  constructor(count: number, additive: boolean, palette: number[][]) {
    this.count = count;
    this.palette = palette;
    this.pos = new Float32Array(count * 3);
    this.vel = new Float32Array(count * 3);
    this.age = new Float32Array(count).fill(1e9);
    this.life = new Float32Array(count).fill(1);
    this.size0 = new Float32Array(count);
    this.grow = new Float32Array(count);
    this.alpha0 = new Float32Array(count);
    this.kind = new Uint8Array(count);
    this.size = new Float32Array(count);
    this.alpha = new Float32Array(count);
    this.color = new Float32Array(count * 3);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aColor', new THREE.BufferAttribute(this.color, 3).setUsage(THREE.DynamicDrawUsage));
    const m = new THREE.ShaderMaterial({
      vertexShader: vertex, fragmentShader: fragment, transparent: true, depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending, uniforms: { uScale: { value: 600 } },
    });
    this.points = new THREE.Points(g, m);
    this.points.frustumCulled = false;
  }

  set scale(v: number) {
    (this.points.material as THREE.ShaderMaterial).uniforms.uScale.value = v;
  }

  emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number, grow: number, alpha: number, kind: number): void {
    const i = this.next;
    this.next = (this.next + 1) % this.count;
    this.pos[i * 3] = x; this.pos[i * 3 + 1] = y; this.pos[i * 3 + 2] = z;
    this.vel[i * 3] = vx; this.vel[i * 3 + 1] = vy; this.vel[i * 3 + 2] = vz;
    this.age[i] = 0;
    this.life[i] = life;
    this.size0[i] = size;
    this.grow[i] = grow;
    this.alpha0[i] = alpha;
    this.kind[i] = kind;
  }

  update(dt: number, buoyancy: number, drag: number): number {
    let alive = 0;
    const damp = Math.exp(-drag * dt);
    for (let i = 0; i < this.count; i++) {
      const a = (this.age[i] += dt);
      const t = a / this.life[i];
      if (t >= 1) {
        this.alpha[i] = 0;
        this.size[i] = 0;
        continue;
      }
      alive++;
      const o = i * 3;
      this.vel[o] *= damp; this.vel[o + 2] *= damp;
      this.vel[o + 1] = this.vel[o + 1] * damp + buoyancy * dt;
      this.pos[o] += this.vel[o] * dt; this.pos[o + 1] += this.vel[o + 1] * dt; this.pos[o + 2] += this.vel[o + 2] * dt;
      this.size[i] = this.size0[i] + this.grow[i] * a;
      this.alpha[i] = this.alpha0[i] * (t < 0.15 ? t / 0.15 : 1 - (t - 0.15) / 0.85);
      // Colour along the particle's life between its kind's two colours.
      const c = this.palette[this.kind[i]];
      this.color[o] = c[0] + (c[3] - c[0]) * t; this.color[o + 1] = c[1] + (c[4] - c[1]) * t; this.color[o + 2] = c[2] + (c[5] - c[2]) * t;
    }
    // Nothing alive: no draw call and no upload.
    this.points.visible = alive > 0;
    if (alive > 0 || this.wasAlive) {
      const g = this.points.geometry;
      for (const name of ATTRIBUTES) g.getAttribute(name).needsUpdate = true;
    }
    this.wasAlive = alive > 0;
    return alive;
  }

  clear(): void {
    this.age.fill(1e9);
  }
}

export class CarEffects {
  readonly group = new THREE.Group();
  // Smoke kinds: 0 light grey, 1 dark; fire kinds: 0 flame, 1 explosion flash.
  private readonly smoke = new Cloud(SMOKE, false, [[0.62, 0.62, 0.62, 0.78, 0.78, 0.78], [0.16, 0.15, 0.14, 0.32, 0.31, 0.3]]);
  private readonly fire = new Cloud(FIRE, true, [[1.0, 0.75, 0.3, 0.7, 0.15, 0.02], [1.0, 0.95, 0.7, 0.8, 0.25, 0.05]]);
  // Thrown up by the wheels: water spray falls back, dust drifts (kinds 0 light, 1 dark lava grit).
  private readonly spray = new Cloud(SPRAY, false, [[0.86, 0.92, 0.95, 0.75, 0.84, 0.88]]);
  private readonly dust = new Cloud(DUST, false, [[0.84, 0.79, 0.7, 0.86, 0.83, 0.77], [0.42, 0.4, 0.38, 0.56, 0.54, 0.52]]);
  private readonly local = new THREE.Vector3();
  private smokeDebt = 0;
  private fireDebt = 0;
  private readonly wheelDebt = new Float64Array(8);
  private seed = 1;

  private readonly clouds = [this.smoke, this.fire, this.spray, this.dust];

  constructor() {
    this.group.name = 'car-effects';
    this.group.add(this.smoke.points, this.fire.points, this.spray.points, this.dust.points);
  }

  /** Random number in -0.5..0.5. */
  private j(): number {
    return this.rnd() - 0.5;
  }

  private rnd(): number {
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  /** Pixel scale for the point sizes (call on resize): projection focal length in pixels. */
  setViewport(heightPx: number, fovDeg: number): void {
    const s = heightPx / (2 * Math.tan((fovDeg * Math.PI) / 360));
    this.smoke.scale = s;
    this.fire.scale = s;
    this.spray.scale = s;
    this.dust.scale = s;
  }

  /**
   * Emits for the stage at the engine bay: `car` is the car's world matrix, `bay` the emitter in
   * the car frame, `vx/vz` the car's velocity (particles leave with part of it).
   */
  update(dt: number, stage: DamageStage, car: THREE.Matrix4, bay: THREE.Vector3, vx: number, vz: number): void {
    const p = this.local.copy(bay).applyMatrix4(car);
    const smokeRate = stage === 'lightSmoke' ? 7 : stage === 'heavySmoke' ? 18 : stage === 'fire' ? 22 : stage === 'exploded' ? 6 : 0;
    const fireRate = stage === 'fire' ? 30 : stage === 'exploded' ? 14 : 0;
    const dark = stage === 'lightSmoke' ? 0 : 1;
    this.smokeDebt += smokeRate * dt;
    while (this.smokeDebt >= 1) {
      this.smokeDebt -= 1;
      this.smoke.emit(p.x + this.j() * 0.5, p.y + 0.1, p.z + this.j() * 0.5, vx * 0.6 + this.j() * 0.8, 1.2 + this.rnd(), vz * 0.6 + this.j() * 0.8,
        2.5 + 1.5 * this.rnd(), dark ? 0.9 : 0.6, dark ? 1.4 : 0.9, dark ? 0.55 : 0.35, dark);
    }
    this.fireDebt += fireRate * dt;
    while (this.fireDebt >= 1) {
      this.fireDebt -= 1;
      this.fire.emit(p.x + this.j() * 0.9, p.y, p.z + this.j() * 0.9, vx * 0.8 + this.j() * 0.5, 1.5 + this.rnd() * 1.5, vz * 0.8 + this.j() * 0.5,
        0.5 + 0.4 * this.rnd(), 0.6 + 0.4 * this.rnd(), 0.5, 0.8, 0);
    }
    this.smoke.update(dt, 0.4, 0.6);
    this.fire.update(dt, 1.5, 1.2);
  }

  /**
   * Spray or dust from one wheel's contact point (world position) this frame. `kind`: 0 nothing,
   * 1 water spray (`depth` in metres), 2 light dust, 3 dark grit. `speed` in m/s, `vx/vz` the car's
   * velocity. Call once per wheel per frame, then `updateWheels(dt)`.
   */
  wheel(i: number, dt: number, kind: number, x: number, y: number, z: number, speed: number, vx: number, vz: number, depth: number): void {
    if (kind === 0 || speed < 1.5) {
      this.wheelDebt[i] = 0;
      return;
    }
    const water = kind === 1;
    const rate = water ? 80 * Math.min(1, speed / 8) * Math.min(1, 0.3 + depth * 2) : 14 * Math.min(1, (speed - 1.5) / 18);
    this.wheelDebt[i] += rate * dt;
    while (this.wheelDebt[i] >= 1) {
      this.wheelDebt[i] -= 1;
      if (water) {
        const up = 1.5 + 2.5 * this.rnd() + speed * 0.12;
        this.spray.emit(x + this.j() * 0.4, y + 0.1, z + this.j() * 0.4, -vx * 0.15 + this.j() * 2.2, up, -vz * 0.15 + this.j() * 2.2,
          0.6 + 0.4 * this.rnd(), 0.12 + 0.1 * this.rnd(), 0.45, 0.5, 0);
      } else {
        this.dust.emit(x + this.j() * 0.5, y + 0.15, z + this.j() * 0.5, vx * 0.25 + this.j() * 1.2, 0.4 + 0.6 * this.rnd(), vz * 0.25 + this.j() * 1.2,
          1.6 + 1.4 * this.rnd(), 0.7 + 0.4 * this.rnd(), 1.3, kind === 3 ? 0.4 : 0.5, kind === 3 ? 1 : 0);
      }
    }
  }

  /** Moves the spray and dust particles (once per frame, after the wheel() calls). */
  updateWheels(dt: number): void {
    this.spray.update(dt, -9, 0.8);
    this.dust.update(dt, 0.25, 1.4);
  }

  /** An explosion burst at the car's centre (world position). */
  explode(x: number, y: number, z: number): void {
    for (let k = 0; k < 90; k++) {
      const a = this.rnd() * Math.PI * 2, e = this.rnd() * 1.2, s = 4 + 10 * this.rnd();
      this.fire.emit(x, y, z, Math.cos(a) * Math.cos(e) * s, Math.sin(e) * s + 2, Math.sin(a) * Math.cos(e) * s, 0.5 + 0.6 * this.rnd(), 1.2 + this.rnd(), 2.5, 1, 1);
    }
    for (let k = 0; k < 40; k++) {
      const a = this.rnd() * Math.PI * 2, s = 2 + 4 * this.rnd();
      this.smoke.emit(x, y + 0.5, z, Math.cos(a) * s, 2 + 3 * this.rnd(), Math.sin(a) * s, 2.5 + 2 * this.rnd(), 1.5, 0.9, 0.45, 1);
    }
  }

  clear(): void {
    this.smoke.clear();
    this.fire.clear();
    this.spray.clear();
    this.dust.clear();
  }

  /** Floating origin: particles are in scene coordinates. */
  shift(dx: number, dz: number): void {
    for (const c of this.clouds) {
      for (let i = 0; i < c.count; i++) {
        c.pos[i * 3] -= dx;
        c.pos[i * 3 + 2] -= dz;
      }
    }
  }
}
