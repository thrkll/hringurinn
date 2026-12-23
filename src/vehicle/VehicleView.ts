/** Vehicle meshes fitted to the Rapier chassis (+x left, +y up, +z forward). */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { cars, config, type CarId } from '../config.ts';
import { restWheelY } from '../cars/derived.ts';
import type { VehiclePhysics } from './VehiclePhysics.ts';

export class VehicleView {
  readonly root = new THREE.Group();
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
    const materials: Record<string, THREE.Material> = {
      paint: new THREE.MeshPhongMaterial({ color: v.paint, side: THREE.DoubleSide }),
      windows: new THREE.MeshPhongMaterial({ color: v.windows, side: THREE.DoubleSide }),
      tailLenses: new THREE.MeshLambertMaterial({ color: v.tailLenses, transparent: true, opacity: v.tailOpacity, depthWrite: false }),
      lenses: new THREE.MeshLambertMaterial({ color: v.lenses, transparent: true, opacity: v.lensOpacity, depthWrite: false }),
    };
    const textured = (m: THREE.Material & { map?: THREE.Texture | null }): THREE.Material => {
      let t = this.texturedCache.get(m);
      if (!t) {
        t = new THREE.MeshLambertMaterial({ map: m.map, side: THREE.DoubleSide, transparent: m.transparent, opacity: m.opacity, depthWrite: !m.transparent });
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

  /** Burnt-out look after an explosion: body and trim darkened (lights and glass too). */
  setCharred(on: boolean): void {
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
