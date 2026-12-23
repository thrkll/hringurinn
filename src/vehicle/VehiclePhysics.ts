/**
 * Arcade off-road vehicle on Rapier's ray-cast vehicle controller (suspension, wheel friction,
 * engine and brake forces are Rapier's). This module only maps driver input to wheel forces and
 * tunes the car to be forgiving. Chassis frame: +x = left, +y = up, +z = forward.
 * No Three.js dependency, so it can run in Node tests.
 */
import type * as RAPIER from '@dimforge/rapier3d-compat';
import { config, type cars, type CarId } from '../config.ts';
import type { Rapier } from '../physics/PhysicsWorld.ts';


/** Corner rounding of the chassis collider (m); the half extents include it. */
const CHASSIS_ROUNDING = 0.1;
export interface DriveInput {
  /** 0..1 forward pedal. */
  throttle: number;
  /** 0..1 brake pedal; reverses when (nearly) stopped. */
  brake: number;
  /** -1..1, positive = left. */
  steer: number;
  handbrake: boolean;
}

type VehicleConfig = typeof config.vehicle;

export class VehiclePhysics {
  readonly body: RAPIER.RigidBody;
  readonly controller: RAPIER.DynamicRayCastVehicleController;
  readonly wheelCount = 4;
  private readonly cfg: VehicleConfig;
  private steering = 0;
  /** Per wheel: grip multiplier and extra rolling-resistance coefficient of the surface (see setWheelSurface). */
  private readonly grip = new Float64Array(4).fill(1);
  private readonly resist = new Float64Array(4);
  private resistSpeed = 10;

  constructor(R: Rapier, world: RAPIER.World, cfg: VehicleConfig = config.vehicle) {
    this.cfg = cfg;
    const [hx, hy, hz] = cfg.halfExtents;
    this.body = world.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setLinearDamping(cfg.linearDamping)
        .setAngularDamping(cfg.angularDamping)
        .setCanSleep(false)
        .setCcdEnabled(true),
    );
    // Box inertia, with the centre of mass lowered for stability.
    const m = cfg.mass;
    const inertia = {
      x: (m / 12) * (4 * hy * hy + 4 * hz * hz),
      y: (m / 12) * (4 * hx * hx + 4 * hz * hz),
      z: (m / 12) * (4 * hx * hx + 4 * hy * hy),
    };
    // A rounded box: its edges glance off rocks and terrain steps instead of catching on them
    // (a sharp box edge hitting a rock gave a rolling kick that could flip a low car).
    const br = CHASSIS_ROUNDING;
    world.createCollider(
      R.ColliderDesc.roundCuboid(hx - br, hy - br, hz - br, br)
        .setMassProperties(m, { x: 0, y: cfg.centreOfMassY, z: 0 }, inertia, { w: 1, x: 0, y: 0, z: 0 })
        .setFriction(0.25)
        .setRestitution(0),
      this.body,
    );

    const c = world.createVehicleController(this.body);
    c.indexUpAxis = 1;
    c.setIndexForwardAxis = 2;
    const positions = [
      [cfg.wheelX, cfg.wheelFrontZ], // front left
      [-cfg.wheelX, cfg.wheelFrontZ], // front right
      [cfg.wheelX, cfg.wheelRearZ], // rear left
      [-cfg.wheelX, cfg.wheelRearZ], // rear right
    ];
    positions.forEach(([x, z], i) => {
      c.addWheel({ x, y: cfg.wheelY, z }, { x: 0, y: -1, z: 0 }, { x: -1, y: 0, z: 0 }, cfg.suspensionRestLength, cfg.wheelRadius);
      c.setWheelSuspensionStiffness(i, cfg.suspensionStiffness);
      c.setWheelSuspensionCompression(i, cfg.suspensionCompression);
      c.setWheelSuspensionRelaxation(i, cfg.suspensionRelaxation);
      c.setWheelMaxSuspensionTravel(i, cfg.maxSuspensionTravel);
      c.setWheelMaxSuspensionForce(i, cfg.maxSuspensionForce);
      c.setWheelFrictionSlip(i, cfg.frictionSlip);
      c.setWheelSideFrictionStiffness(i, cfg.sideFrictionStiffness);
    });
    this.controller = c;
  }

  /** Change the contact geometry in place, preserving pose, velocity and suspension state. */
  fitCar(car: typeof cars[CarId]): void {
    const [x, y, z] = car.halfExtents;
    const br = CHASSIS_ROUNDING;
    this.body.collider(0).setHalfExtents({ x: x - br, y: y - br, z: z - br });
    for (let i = 0; i < 4; i++) {
      this.controller.setWheelRadius(i, car.wheelRadius);
      this.controller.setWheelChassisConnectionPointCs(i, {
        x: i % 2 === 0 ? car.wheelX : -car.wheelX, y: car.wheelY,
        z: i < 2 ? car.wheelFrontZ : car.wheelRearZ,
      });
    }
  }

  /**
   * Surface properties under wheel i. `grip` multiplies cfg.frictionSlip (Rapier's friction
   * limit, which in practice governs cornering) and, up to 1, the brakes (Rapier's forward
   * friction limit is far above the brake impulses, so low grip would not lengthen braking
   * otherwise). `resist` is an extra rolling-resistance coefficient
   * (force = resist · m·g / wheels · (1 + speed / resistSpeed)).
   */
  setWheelSurface(i: number, grip: number, resist: number, resistSpeed: number): void {
    this.controller.setWheelFrictionSlip(i, this.cfg.frictionSlip * grip);
    this.grip[i] = grip;
    this.resist[i] = resist;
    this.resistSpeed = resistSpeed;
  }

  /** World-space contact point of wheel i written into `target`; false if the wheel is in the air. */
  wheelContact(i: number, target: { x: number; y: number; z: number }): boolean {
    return this.controller.wheelIsInContact(i) && this.controller.wheelContactPoint(i, target) !== null;
  }

  /** Signed speed along the chassis forward axis (m/s). */
  get forwardSpeed(): number {
    return this.controller.currentVehicleSpeed();
  }

  /** Places the vehicle at a scene position with a heading (radians clockwise from north). */
  placeAt(x: number, y: number, z: number, headingRad: number): void {
    // Chassis forward is +z; north is -z in the scene, so yaw = π - heading.
    const yaw = Math.PI - headingRad;
    this.body.setTranslation({ x, y, z }, true);
    this.body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.steering = 0;
  }

  /** Heading of the chassis, radians clockwise from north. */
  get heading(): number {
    const q = this.body.rotation();
    // Forward (+z) rotated by q, projected on the ground plane.
    const fx = 2 * (q.x * q.z + q.w * q.y);
    const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
    return Math.atan2(fx, -fz);
  }

  /** Applies driver input and advances the vehicle controller by one fixed step. */
  update(input: DriveInput, dt: number): void {
    const cfg = this.cfg;
    const c = this.controller;
    const v = this.forwardSpeed;
    const vmax = cfg.maxSpeedKmh / 3.6;
    const vrev = cfg.maxReverseKmh / 3.6;

    let engine = 0;
    let brake = 0;
    if (input.throttle > 0) {
      // Constant force at low speed, then constant power (the force falls as 1/speed).
      if (v < vmax) engine = Math.min(cfg.engineForce, cfg.enginePower / (this.wheelCount * Math.max(v, 1))) * input.throttle;
      if (v < -2) brake = cfg.brakeForce * input.throttle; // reversing fast: brake as well
    }
    if (input.brake > 0) {
      if (v > 1) brake = Math.max(brake, cfg.brakeForce * input.brake);
      else if (v > -vrev) engine = -cfg.reverseForce * input.brake;
    }
    if (input.throttle === 0 && input.brake === 0) {
      // Engine braking when rolling; hold the car still on slopes when (almost) stopped.
      brake = Math.abs(v) < 4 ? cfg.holdBrakeForce : cfg.rollingBrakeForce;
    }

    const speedFactor = Math.min(1, (Math.abs(v) * 3.6) / cfg.steerFadeKmh);
    const target = input.steer * (cfg.maxSteer + (cfg.steerAtSpeed - cfg.maxSteer) * speedFactor);
    const maxDelta = cfg.steerRate * dt;
    this.steering += Math.max(-maxDelta, Math.min(maxDelta, target - this.steering));

    // Rolling resistance of the surface: opposes the engine while driving, brakes while coasting
    // (Rapier ignores a wheel's brake while it has an engine force; brakes are impulses per step).
    const weight = (cfg.mass * -config.physics.gravity) / this.wheelCount;
    const speed = Math.abs(v);
    const resistScale = weight * (1 + speed / this.resistSpeed);
    const resistDir = Math.sign(v) * Math.min(1, speed);
    for (let i = 0; i < this.wheelCount; i++) {
      const front = i < 2;
      const resist = this.resist[i] * resistScale;
      c.setWheelEngineForce(i, engine === 0 ? 0 : engine - resist * resistDir);
      c.setWheelSteering(i, front ? this.steering : 0);
      const brakes = brake + (!front && input.handbrake ? cfg.handbrakeForce : 0);
      c.setWheelBrake(i, brakes * Math.min(1, this.grip[i]) + resist * dt);
    }
    c.updateVehicle(dt);
  }
}
