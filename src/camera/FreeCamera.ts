/**
 * Free exploration camera for inspecting the landscape: Three.js MapControls (drag to pan,
 * right-drag to rotate, wheel to zoom). Terrain streaming follows this camera while active.
 */
import type * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';

export class FreeCamera {
  private readonly controls: MapControls;
  private readonly heightAt: (x: number, z: number) => number | null;
  private readonly camera: THREE.PerspectiveCamera;

  constructor(camera: THREE.PerspectiveCamera, dom: HTMLElement, heightAt: (x: number, z: number) => number | null) {
    this.camera = camera;
    this.heightAt = heightAt;
    this.controls = new MapControls(camera, dom);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI * 0.48;
    this.controls.minDistance = 20;
    this.controls.maxDistance = 30000;
    this.controls.enabled = false;
  }

  get enabled(): boolean {
    return this.controls.enabled;
  }

  /** Starts orbiting around `target` from the current camera position. */
  enable(target: THREE.Vector3): void {
    this.controls.target.copy(target);
    this.camera.position.y += 150;
    this.controls.enabled = true;
    this.controls.update();
  }

  /** Floating origin (GeoReference.shiftOrigin): moves the orbit target with the scene. */
  shift(dx: number, dz: number): void {
    this.controls.target.x -= dx;
    this.controls.target.z -= dz;
  }

  disable(): void {
    this.controls.enabled = false;
  }

  update(): void {
    this.controls.update();
    const ground = this.heightAt(this.camera.position.x, this.camera.position.z);
    if (ground !== null && this.camera.position.y < ground + 5) this.camera.position.y = ground + 5;
    const tg = this.heightAt(this.controls.target.x, this.controls.target.z);
    if (tg !== null) this.controls.target.y = tg;
  }
}
