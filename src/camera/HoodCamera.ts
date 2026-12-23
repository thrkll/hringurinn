/**
 * Hood (bonnet) camera: fixed to the chassis, looking forward. The position follows the car
 * rigidly; the orientation is slightly smoothed so bumps do not shake the view. Dragging looks
 * around, and the view eases back to the front after a pause without input.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import type { OrbitInput } from './OrbitInput.ts';

const damp = (sharpness: number, dt: number) => 1 - Math.exp(-sharpness * dt);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);

export class HoodCamera {
  private readonly camera: THREE.PerspectiveCamera;
  private readonly smoothed = new THREE.Quaternion();
  private readonly look = new THREE.Quaternion();
  private readonly offset = new THREE.Vector3();
  private yawOffset = 0;
  private pitchOffset = 0;
  private initialised = false;

  constructor(camera: THREE.PerspectiveCamera) {
    this.camera = camera;
  }

  reset(): void {
    this.initialised = false;
    this.yawOffset = this.pitchOffset = 0;
  }

  /** `target` and `rotation` = the vehicle's (interpolated) pose; chassis forward is +z. */
  update(dt: number, target: THREE.Vector3, rotation: THREE.Quaternion, speed: number, input: OrbitInput, hold: boolean): void {
    const h = config.camera.hood;
    const o = config.camera.orbit;
    if (!this.initialised) {
      this.smoothed.copy(rotation);
      this.initialised = true;
    } else this.smoothed.slerp(rotation, damp(h.rotationSharpness, dt));

    // Mouse look: right looks right, down looks down (as in the chase camera).
    const yawOffset = this.yawOffset + input.dx;
    this.yawOffset = Math.atan2(Math.sin(yawOffset), Math.cos(yawOffset));
    this.pitchOffset = Math.min(h.maxLookPitch, Math.max(-h.maxLookPitch, this.pitchOffset + input.dy));
    if (!hold && input.idle > o.returnDelay && speed > o.returnMinSpeed) {
      const k = 1 - damp(o.returnSharpness, dt);
      this.yawOffset *= k;
      this.pitchOffset *= k;
    }

    // Rigidly attached to the chassis.
    this.offset.set(h.offset[0], h.offset[1], h.offset[2]).applyQuaternion(rotation);
    this.camera.position.copy(target).add(this.offset);
    // Cameras look along -z: turn half a revolution to face the chassis forward (+z).
    this.camera.quaternion.copy(this.smoothed);
    this.camera.quaternion.multiply(this.look.setFromAxisAngle(Y_AXIS, Math.PI - this.yawOffset));
    this.camera.quaternion.multiply(this.look.setFromAxisAngle(X_AXIS, h.pitch - this.pitchOffset));
  }
}
