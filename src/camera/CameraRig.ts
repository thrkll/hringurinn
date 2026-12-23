/**
 * The driving cameras: chase (default), hood and drone, cycled with a key, sharing one mouse
 * input. The free camera (FreeCamera.ts) is separate; disable `input` while it is active.
 */
import type * as THREE from 'three';
import { config } from '../config.ts';
import { tr } from '../ui/i18n.ts';
import { ChaseCamera } from './ChaseCamera.ts';
import { HoodCamera } from './HoodCamera.ts';
import { OrbitInput } from './OrbitInput.ts';

export const CAMERA_MODES = ['chase', 'hood', 'drone'] as const;
export type CameraMode = (typeof CAMERA_MODES)[number];
export const CAMERA_MODE_NAMES: Record<CameraMode, [string, string]> = {
  chase: ['Chase camera', 'Eltimyndavél'],
  hood: ['Hood camera', 'Húddmyndavél'],
  drone: ['Drone camera', 'Drónamyndavél'],
};

export class CameraRig {
  readonly input: OrbitInput;
  /** Keeps orbit offsets instead of easing them back (photo mode). */
  hold = false;
  private modeIndex = 0;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly chase: ChaseCamera;
  private readonly drone: ChaseCamera;
  private readonly hood: HoodCamera;

  constructor(camera: THREE.PerspectiveCamera, dom: HTMLElement, heightAt: (x: number, z: number) => number | null) {
    const c = config.camera;
    this.camera = camera;
    this.input = new OrbitInput(dom);
    this.chase = new ChaseCamera(camera, heightAt, c);
    this.drone = new ChaseCamera(camera, heightAt, c.drone);
    this.hood = new HoodCamera(camera);
  }

  get mode(): CameraMode {
    return CAMERA_MODES[this.modeIndex];
  }

  /** Switches to the next driving camera and returns its display name. */
  cycle(): string {
    this.modeIndex = (this.modeIndex + 1) % CAMERA_MODES.length;
    this.reset();
    return tr(...CAMERA_MODE_NAMES[this.mode]);
  }

  /** Snap the active camera to the vehicle on the next update (after a reset or camera switch). */
  reset(): void {
    this.chase.reset();
    this.drone.reset();
    this.hood.reset();
    this.input.endFrame(0); // drop input gathered while inactive
    this.applyLens(false);
  }

  /**
   * Field of view and near plane of the active mode, or the defaults (`free`, for the free
   * camera). Only the hood view uses a closer near plane: it costs depth precision far away.
   */
  applyLens(free: boolean): void {
    const c = config.camera;
    const r = config.render;
    const mode = free ? 'free' : this.mode;
    const fov = mode === 'hood' ? c.hood.fov : mode === 'drone' ? c.drone.fov : r.fov;
    const near = mode === 'hood' ? c.hood.near : r.near;
    if (this.camera.fov !== fov || this.camera.near !== near) {
      this.camera.fov = fov;
      this.camera.near = near;
      this.camera.updateProjectionMatrix();
    }
  }

  /**
   * `heading` = radians clockwise from north; `rotation` = chassis orientation (forward +z);
   * `speed` = forward speed (m/s); `steer` = steering input (-1 right … 1 left).
   */
  update(dt: number, target: THREE.Vector3, rotation: THREE.Quaternion, heading: number, speed: number, steer: number): void {
    const mode = this.mode;
    if (mode === 'hood') this.hood.update(dt, target, rotation, speed, this.input, this.hold);
    else (mode === 'drone' ? this.drone : this.chase).update(dt, target, heading, speed, steer, this.input, this.hold);
    this.input.endFrame(dt);
  }
}
