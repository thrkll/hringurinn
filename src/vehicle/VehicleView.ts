/** Vehicle meshes fitted to the Rapier chassis (+x left, +y up, +z forward). */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { cars, config, type CarId } from '../config.ts';
import { restWheelY } from '../cars/derived.ts';
import type { VehiclePhysics } from './VehiclePhysics.ts';
import { christmasTreeGeometry } from './ChristmasTree.ts';
import { buildSnorkel } from './Snorkel.ts';

/** Shared by the textured parts of a car whose colour is in its texture (CarSpec.paintInTexture). */
interface TexturePaint {
  uPaint: { value: THREE.Color };
  uPaintKey: { value: THREE.Color };
  uPaintOn: { value: number };
}

/**
 * Recolours the texels of the original paint colour: those whose colour points the same way as the
 * key (hue and saturation) take the new colour at their own brightness, so painted-on shading,
 * seams and dirt stay. Grey, black and other colours are left alone.
 */
function patchTexturePaint(material: THREE.Material, u: TexturePaint): void {
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uPaint;\nuniform vec3 uPaintKey;\nuniform float uPaintOn;')
      .replace('#include <map_fragment>', `#include <map_fragment>
  if (uPaintOn > 0.5) {
    vec3 c = diffuseColor.rgb;
    float hi = max(max(c.r, c.g), c.b);
    float sat = (hi - min(min(c.r, c.g), c.b)) / max(hi, 1e-4);
    float same = dot(normalize(c + 1e-5), normalize(uPaintKey));
    float w = smoothstep(0.965, 0.99, same) * smoothstep(0.3, 0.5, sat);
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722)) / dot(uPaintKey, vec3(0.2126, 0.7152, 0.0722));
    diffuseColor.rgb = mix(c, uPaint * lum, w);
  }`);
  };
}

/**
 * Sunlight on the car, 0–1: the terrain sun shadow at its position (App sets it each frame), so
 * the car darkens with the valley it drives into. Shared by every car.
 */
export const CAR_SUN = { value: 1 };

/** Street-lamp light at the car (StreetLights.lightAt × the night factor; App sets it each frame). */
export const CAR_LAMP = { value: new THREE.Vector3() };

const CAR_LIGHTS = (() => {
  const call = 'getDirectionalLightInfo( directionalLight, directLight );';
  const chunk = THREE.ShaderChunk.lights_fragment_begin;
  if (!chunk.includes(call)) throw new Error('Shader patch failed: directional light call not found in lights_fragment_begin');
  return chunk.replace(call, `${call}\n\t\tdirectLight.color *= uCarSun;`);
})();

/** Scales the sun's light on a car material by CAR_SUN (keeps any earlier patch). */
function patchCarSun(material: THREE.Material): void {
  if (material.userData.carSun) return;
  material.userData.carSun = true;
  const previous = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    shader.uniforms.uCarSun = CAR_SUN;
    shader.uniforms.uCarLamp = CAR_LAMP;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uCarSun;\nuniform vec3 uCarLamp;')
      .replace('#include <lights_fragment_begin>', CAR_LIGHTS)
      .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\nreflectedLight.indirectDiffuse += uCarLamp * BRDF_Lambert(diffuseColor.rgb);');
  };
  material.customProgramCacheKey = () => `${key}|carSun`;
}

export class VehicleView {
  readonly root = new THREE.Group();
  /** The paint material, and the texture recolouring (for setPaint). */
  private paintMaterial: THREE.MeshPhongMaterial | null = null;
  private texturePaint: TexturePaint | null = null;
  private originalPaint = 0;
  private readonly wheels: THREE.Group[] = [];
  private readonly spin: THREE.Group[] = [];

  async load(id: CarId): Promise<void> {
    const { scene } = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(`${import.meta.env.BASE_URL}models/${id}.glb`);
    this.fitModel(scene, id);
  }

  fitModel(scene: THREE.Group, id: CarId = 'polo'): void {
    const v = cars[id];
    this.root.name = 'vehicle';
    scene.updateMatrixWorld(true);
    // The source axles can be asymmetric about z=0. Use tyre bounds for each pivot.
    const ids = ['FL', 'FR', 'BL', 'BR'];
    const scales: THREE.Vector3[] = [];
    const centres = ids.map((id, i) => {
      const tyre = scene.getObjectByName(`wheel${id}`);
      if (!tyre) throw new Error(`${v.name} missing tyre ${id}`);
      const steer = new THREE.Group();
      const roll = new THREE.Group();
      steer.name = id;
      steer.position.set(i % 2 === 0 ? v.wheelX : -v.wheelX,
        restWheelY(v), i < 2 ? v.wheelFrontZ : v.wheelRearZ);
      steer.add(roll);
      this.root.add(steer);
      this.wheels.push(steer);
      this.spin.push(roll);
      const bounds = new THREE.Box3().setFromObject(tyre, true);
      const size = bounds.getSize(new THREE.Vector3());
      const scale = 2 * v.wheelRadius / size.y;
      scales.push(new THREE.Vector3(v.wheelWidth / size.x, scale, scale));
      return bounds.getCenter(new THREE.Vector3());
    });
    const front = centres[0], rear = centres[2];
    const body = new THREE.Group();
    body.scale.set(2 * v.wheelX / (front.x - centres[1].x), scales[0].y,
      (v.wheelFrontZ - v.wheelRearZ) / (front.z - rear.z));
    body.position.set(v.wheelX - front.x * body.scale.x,
      this.wheels[0].position.y - front.y * body.scale.y + v.bodyLift, v.wheelFrontZ - front.z * body.scale.z);
    this.root.add(body);

    // Bake meshopt's dequantization transforms once, before moving parts to their pivots.
    const colours = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    this.paintMaterial = new THREE.MeshPhongMaterial({ color: v.paint, side: THREE.DoubleSide });
    this.originalPaint = v.paint;
    this.texturePaint = v.paintInTexture
      ? { uPaint: { value: new THREE.Color(v.paint) }, uPaintKey: { value: new THREE.Color(v.paint) }, uPaintOn: { value: 0 } }
      : null;
    const materials: Record<string, THREE.Material> = {
      paint: this.paintMaterial,
      windows: new THREE.MeshPhongMaterial({ color: v.windows, side: THREE.DoubleSide }),
      tailLenses: new THREE.MeshLambertMaterial({ color: v.tailLenses, transparent: true, opacity: v.tailOpacity, depthWrite: false }),
      lenses: new THREE.MeshLambertMaterial({ color: v.lenses, transparent: true, opacity: v.lensOpacity, depthWrite: false }),
    };
    const textured = (m: THREE.Material & { map?: THREE.Texture | null }): THREE.Material => {
      let t = this.texturedCache.get(m);
      if (!t) {
        t = new THREE.MeshLambertMaterial({ map: m.map, side: THREE.DoubleSide, transparent: m.transparent, opacity: m.opacity, depthWrite: !m.transparent });
        if (this.texturePaint) patchTexturePaint(t, this.texturePaint);
        this.texturedCache.set(m, t);
      }
      return t;
    };
    for (const part of scene.children) {
      if (!(part instanceof THREE.Mesh)) continue;
      // A copy: the compressed file can share one geometry between parts (identical wheels).
      const geometry = part.geometry.clone();
      const pos = geometry.getAttribute('position');
      const decoded = new THREE.Float32BufferAttribute(new Float32Array(pos.count * 3), 3);
      for (let j = 0; j < pos.count; j++) decoded.setXYZ(j, pos.getX(j), pos.getY(j), pos.getZ(j));
      geometry.setAttribute('position', decoded).applyMatrix4(part.matrixWorld);
      if (!geometry.getAttribute('normal')) geometry.computeVertexNormals(); // some models carry none
      const mesh = new THREE.Mesh(geometry, materials[part.name] ?? (part.material.map ? textured(part.material) : colours));
      mesh.name = part.name;
      const i = ids.indexOf(part.name.slice(-2));
      if (i < 0) {
        body.add(mesh);
        continue;
      }
      const centre = centres[i];
      mesh.geometry.translate(-centre.x, -centre.y, -centre.z);
      mesh.scale.copy(scales[i]);
      (part.name.startsWith('wheel') ? this.spin : this.wheels)[i].add(mesh);
    }
    this.addUnderbody(body, v);
    this.measureRoof(body);
    if (v.snorkelMm) this.addSnorkel(body);
    this.root.traverse((o) => {
      const m = (o as THREE.Mesh).material;
      if (m) for (const x of Array.isArray(m) ? m : [m]) patchCarSun(x);
    });
  }

  /** Body size and roof (root frame), for the Christmas tree and the snorkel; the height
   *  profile along the middle line in 10 cm bins from the body's back. */
  private readonly bodyBox = new THREE.Box3();
  private roofY = 0;
  private roofFront = 0;
  private profile = new Float32Array(0);
  private tree: THREE.Mesh | null = null;

  /**
   * The body's bounds and roof, from a height profile along the middle line: the roof top is the
   * highest point over the middle of the car (not a spoiler or a roof box at the back), its front
   * the frontmost point within 15 cm of that.
   */
  private measureRoof(body: THREE.Group): void {
    this.root.updateMatrixWorld(true);
    const box = this.bodyBox.setFromObject(body);
    const bin = 0.1;
    const profile = new Float32Array(Math.ceil((box.max.z - box.min.z) / bin) + 1).fill(-Infinity);
    const p = new THREE.Vector3();
    body.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      const pos = o.geometry.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        p.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
        if (Math.abs(p.x) > 0.35) continue; // the middle line, not rails or mirrors
        const k = Math.round((p.z - box.min.z) / bin);
        profile[k] = Math.max(profile[k], p.y);
      }
    });
    let top = -Infinity;
    for (let k = Math.round(profile.length * 0.2); k < Math.round(profile.length * 0.65); k++) top = Math.max(top, profile[k]);
    let front = profile.length - 1;
    while (front > 0 && !(profile[front] > top - 0.15)) front--;
    this.roofY = Number.isFinite(top) ? top : box.max.y;
    this.roofFront = box.min.z + front * bin;
    this.profile = profile;
  }

  /** A snorkel (CarSpec.snorkelMm) up the right A-pillar, fitted to the measured body. */
  private addSnorkel(body: THREE.Group): void {
    // The windscreen runs down forwards from the roof's front edge; its base is the first point
    // of the middle line at bonnet height (the highest point of the bonnet's front half, 0.4 to
    // 1 m behind the nose; the profile is sparse, so no slopes).
    const prof = this.profile, bin = 0.1, z0 = this.bodyBox.min.z;
    let bonnet = -Infinity;
    for (let j = Math.round((this.bodyBox.max.z - 1 - z0) / bin); j <= Math.round((this.bodyBox.max.z - 0.4 - z0) / bin); j++) bonnet = Math.max(bonnet, prof[j]);
    let k = Math.min(prof.length - 1, Math.round((this.roofFront - z0) / bin));
    while (k < prof.length - 1 && !(prof[k] <= bonnet + 0.06)) k++;
    const y = prof[k];
    const pts: number[] = [];
    const p = new THREE.Vector3();
    body.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      const pos = o.geometry.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        p.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
        pts.push(p.x, p.y, p.z);
      }
    });
    const material = new THREE.MeshLambertMaterial({ color: 0x161616 });
    const grille = new THREE.MeshLambertMaterial({ color: 0x3a3a3a, side: THREE.DoubleSide });
    this.root.add(buildSnorkel({ points: new Float32Array(pts), baseY: y, baseZ: z0 + k * bin, roofY: this.roofY, roofZ: this.roofFront }, material, grille));
  }

  /** Christmas mode: the tree on the roof (made on first use). */
  setChristmas(on: boolean): void {
    if (!on && !this.tree) return;
    if (!this.tree) {
      const c = config.christmas;
      const material = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, side: THREE.DoubleSide });
      patchCarSun(material);
      const tree = (this.tree = new THREE.Mesh(christmasTreeGeometry(), material));
      tree.name = 'christmasTree';
      const size = this.bodyBox.getSize(new THREE.Vector3());
      const across = (c.width * size.x) / (2 * c.tree.radius);
      tree.scale.set(across, across, (c.length * size.z) / c.tree.length);
      tree.position.set(0, this.roofY - 0.03, this.roofFront + c.frontOverhang);
      this.root.add(tree);
      material.userData.colour = 0xffffff; // what setCharred restores
      if (this.charred) material.color.setHex(0x1c1a18);
    }
    this.tree.visible = on;
  }

  /** Closes the body from below between the wheels (see config.vehicle.underbody). */
  private addUnderbody(body: THREE.Group, v: (typeof cars)[CarId]): void {
    const u = config.vehicle.underbody;
    this.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(body);
    const halfWidth = v.wheelX - v.wheelWidth / 2 - u.wheelInset;
    const length = box.max.z - box.min.z - 2 * u.endInset;
    if (halfWidth <= 0 || length <= 0) return;
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(2 * halfWidth, length).rotateX(-Math.PI / 2),
      new THREE.MeshLambertMaterial({ color: u.colour, side: THREE.DoubleSide }),
    );
    floor.name = 'underbody';
    floor.position.set(0, box.min.y + u.lift, (box.min.z + box.max.z) / 2);
    this.root.add(floor);
  }

  /** Body colour (sRGB hex), or null for the car's own. */
  setPaint(colour: number | null): void {
    const hex = colour ?? this.originalPaint;
    const m = this.paintMaterial;
    if (m) {
      m.userData.colour = hex; // what setCharred restores
      if (!this.charred) m.color.setHex(hex);
    }
    const t = this.texturePaint;
    if (t) {
      t.uPaint.value.setHex(hex);
      t.uPaintOn.value = colour === null || colour === this.originalPaint ? 0 : 1;
    }
  }

  private charred = false;

  /** Burnt-out look after an explosion: body and trim darkened (lights and glass too). */
  setCharred(on: boolean): void {
    this.charred = on;
    if (this.texturePaint) this.texturePaint.uPaintOn.value = on ? 0 : this.texturePaint.uPaint.value.getHex() === this.originalPaint ? 0 : 1;
    this.root.traverse((o) => {
      const m = (o as THREE.Mesh).material as (THREE.Material & { color?: THREE.Color }) | undefined;
      if (!m || !m.color) return;
      const original = (m.userData.colour ??= m.color.getHex()) as number;
      m.color.setHex(on ? 0x1c1a18 : original);
    });
  }

  /** Cached Lambert copies of textured glTF materials (cheaper than the glTF PBR material). */
  private readonly texturedCache = new Map<THREE.Material, THREE.Material>();

  /** Updates wheel poses from the vehicle controller (chassis transform is set by the caller). */
  updateWheels(physics: VehiclePhysics): void {
    const c = physics.controller;
    const v = config.vehicle;
    for (let i = 0; i < 4; i++) {
      const conn = c.wheelChassisConnectionPointCs(i)!;
      const len = c.wheelSuspensionLength(i) ?? v.suspensionRestLength;
      this.wheels[i].position.set(conn.x, conn.y - len, conn.z);
      this.wheels[i].rotation.y = c.wheelSteering(i) ?? 0;
      this.spin[i].rotation.x = c.wheelRotation(i) ?? 0;
    }
  }
}
