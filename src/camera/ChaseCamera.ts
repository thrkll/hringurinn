/**
 * Third-person follow camera, used for the chase and drone views (different profiles).
 * Follows behind the vehicle's heading with exponential smoothing (frame-rate independent) and is
 * pushed up when terrain would block or clip it. Dragging orbits around the car (yaw and pitch
 * offsets) and the wheel zooms; after a pause without input the offsets ease back to zero.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import type { OrbitInput } from './OrbitInput.ts';

const damp = (sharpness: number, dt: number) => 1 - Math.exp(-sharpness * dt);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** Points along the pivot→camera line checked for terrain occlusion. */
const SIGHT_FRACTIONS = [1, 0.75, 0.5, 0.25];

export interface FollowProfile {
  /** Default horizontal distance behind and height above the vehicle (metres). */
  distance: number;
  height: number;
  /** Height of the orbit pivot (and look-at point) above the vehicle (metres). */
  lookAtHeight: number;
  /** The camera looks at a point this far past the pivot, away from the camera (metres). */
  lookAhead: number;
  /** Follow sharpness of the position and of the heading (1/s; higher = tighter). */
  positionSharpness: number;
  yawSharpness: number;
  /** Zoom range: distance from the pivot (metres). */
  minDistance: number;
  maxDistance: number;
}

export class ChaseCamera {
  private readonly camera: THREE.PerspectiveCamera;
  private readonly heightAt: (x: number, z: number) => number | null;
  private readonly profile: FollowProfile;
  private yaw = 0;
  private yawOffset = 0;
  private pitchOffset = 0;
  private turnYaw = 0;
  private readonly basePitch: number;
  private distance: number;
  private targetDistance: number;
  private initialised = false;
  private readonly desired = new THREE.Vector3();
  private readonly pivot = new THREE.Vector3();
  private readonly lookAt = new THREE.Vector3();

  constructor(camera: THREE.PerspectiveCamera, heightAt: (x: number, z: number) => number | null, profile: FollowProfile) {
    this.camera = camera;
    this.heightAt = heightAt;
    this.profile = profile;
    const rise = profile.height - profile.lookAtHeight;
    this.basePitch = Math.atan2(rise, profile.distance);
    this.distance = this.targetDistance = Math.hypot(profile.distance, rise);
  }

  /** Snap to the target on the next update and drop the orbit offsets (the zoom is kept). */
  reset(): void {
    this.initialised = false;
    this.yawOffset = this.pitchOffset = this.turnYaw = 0;
  }

  /**
   * `target` = vehicle position, `heading` = radians clockwise from north, `speed` = forward
   * speed (m/s), `steer` = steering input (-1 right … 1 left). `hold` keeps the orbit offsets
   * instead of easing them back (photo mode).
   */
  update(dt: number, target: THREE.Vector3, heading: number, speed: number, steer: number, input: OrbitInput, hold: boolean): void {
    const p = this.profile;
    const o = config.camera.orbit;
    if (!this.initialised) this.yaw = heading;
    // Shortest-path angular smoothing.
    let delta = heading - this.yaw;
    delta = Math.atan2(Math.sin(delta), Math.cos(delta));
    this.yaw += delta * damp(p.yawSharpness, dt);

    // Orbit: mouse right moves the camera to the left (the view turns right), mouse down raises it.
    const yawOffset = this.yawOffset + input.dx;
    this.yawOffset = Math.atan2(Math.sin(yawOffset), Math.cos(yawOffset));
    this.pitchOffset = clamp(this.pitchOffset + input.dy, o.minPitch - this.basePitch, o.maxPitch - this.basePitch);
    // Recentre behind the car after a pause, but only while driving (stopped, the view stays put).
    if (!hold && input.idle > o.returnDelay && speed > o.returnMinSpeed) {
      const k = 1 - damp(o.returnSharpness, dt);
      this.yawOffset *= k;
      this.pitchOffset *= k;
    }
    this.targetDistance = clamp(this.targetDistance * Math.exp(input.wheel * o.zoomPerPixel), p.minDistance, p.maxDistance);
    this.distance += (this.targetDistance - this.distance) * damp(o.zoomSharpness, dt);

    // Look into turns: steering left turns the view left, more so at speed.
    const turn = -steer * o.turnLook * clamp(speed / o.turnLookSpeed, 0, 1);
    this.turnYaw += (turn - this.turnYaw) * damp(o.turnLookSharpness, dt);

    // Behind the vehicle: opposite to its heading (north = -z, east = +x).
    const yaw = this.yaw + this.yawOffset + this.turnYaw;
    const pitch = this.basePitch + this.pitchOffset;
    const bx = -Math.sin(yaw);
    const bz = Math.cos(yaw);
    const horizontal = Math.cos(pitch) * this.distance;
    this.pivot.set(target.x, target.y + p.lookAtHeight, target.z);
    this.desired.set(this.pivot.x + bx * horizontal, this.pivot.y + Math.sin(pitch) * this.distance, this.pivot.z + bz * horizontal);
    this.keepAboveTerrain(this.desired, this.pivot);

    if (!this.initialised) {
      this.camera.position.copy(this.desired);
      this.initialised = true;
    } else {
      // Follow the mouse tightly while it moves; the usual lag otherwise.
      const sharpness = input.idle < 0.25 ? Math.max(p.positionSharpness, o.dragSharpness) : p.positionSharpness;
      this.camera.position.lerp(this.desired, damp(sharpness, dt));
    }
    // Never clip into the ground, even while smoothing.
    const clearance = config.camera.terrainClearance;
    const ground = this.heightAt(this.camera.position.x, this.camera.position.z);
    if (ground !== null) this.camera.position.y = Math.max(this.camera.position.y, ground + clearance);

    this.lookAt.set(this.pivot.x - bx * p.lookAhead, this.pivot.y, this.pivot.z - bz * p.lookAhead);
    this.camera.lookAt(this.lookAt);
  }

  /** Raises `pos` so the camera, and the line of sight to the pivot, stay above the terrain. */
  private keepAboveTerrain(pos: THREE.Vector3, pivot: THREE.Vector3): void {
    const clearance = config.camera.terrainClearance;
    for (const t of SIGHT_FRACTIONS) {
      const x = pivot.x + (pos.x - pivot.x) * t;
      const z = pivot.z + (pos.z - pivot.z) * t;
      const ground = this.heightAt(x, z);
      if (ground === null) continue;
      // Height the sight line must have at this point, extrapolated to the camera position.
      const needed = pivot.y + (ground + clearance - pivot.y) / t;
      if (needed > pos.y) pos.y = needed;
    }
  }
}
