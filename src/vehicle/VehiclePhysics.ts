/**
 * Vehicle on Rapier's ray-cast vehicle controller (suspension, wheel friction, engine and brake
 * impulses are Rapier's). This module maps driver input to wheel forces from each car's own
 * figures (src/cars/): power and torque through the driven wheels, traction, air drag and
 * rolling resistance, brakes, weight, centre of gravity, suspension, ground clearance and low
 * range. Chassis frame: +x = left, +y = up, +z = forward.
 * No Three.js dependency, so it can run in Node tests.
 */
import type * as RAPIER from '@dimforge/rapier3d-compat';
import { cars, config, type CarId } from '../config.ts';
import { carMass, centreOfMassY, chassisBox, speedLimitKmh } from '../cars/derived.ts';
import type { Rapier } from '../physics/PhysicsWorld.ts';

/** Corner rounding of the chassis collider (m); the half extents include it. */
const CHASSIS_ROUNDING = 0.1;
const G = 9.81;
/** Surface grip at or below which ground counts as fully loose (between it and 1 the tyre factors blend). */
const LOOSE_GRIP = 0.65;

export interface DriveInput {
  /** 0..1 forward pedal. */
  throttle: number;
  /** 0..1 brake pedal; reverses when (nearly) stopped. */
  brake: number;
  /** -1..1, positive = left. */
  steer: number;
  handbrake: boolean;
}

type Car = typeof cars[CarId];

export class VehiclePhysics {
  readonly body: RAPIER.RigidBody;
  readonly controller: RAPIER.DynamicRayCastVehicleController;
  readonly wheelCount = 4;
  private car: Car;
  private mass = 0;
  private steering = 0;
  private low = false;
  /** Per wheel: whether the engine drives it. */
  private readonly driven = [true, true, true, true];
  private drivenCount = 4;
  /** Per wheel: surface grip and resistance as given, and after the car's tyre factors. */
  private readonly surfaceGrip = new Float64Array(4).fill(1);
  private readonly surfaceResist = new Float64Array(4);
  private readonly grip = new Float64Array(4).fill(1);
  private readonly resist = new Float64Array(4);
  private resistSpeed = 10;

  constructor(R: Rapier, world: RAPIER.World, car: Car = cars.polo) {
    this.car = car;
    this.body = world.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setLinearDamping(0) // air drag is applied from each car's drag area (update)
        .setAngularDamping(config.vehicle.angularDamping)
        .setCanSleep(false)
        .setCcdEnabled(true),
    );
    // A rounded box: its edges glance off rocks and terrain steps instead of catching on them
    // (a sharp box edge hitting a rock gave a rolling kick that could flip a low car).
    const br = CHASSIS_ROUNDING;
    // Contact-force events on the chassis feed the damage model (the wheels are rays: ordinary
    // driving never touches the chassis, so only real impacts and scrapes are reported).
    world.createCollider(R.ColliderDesc.roundCuboid(0.5, 0.5, 0.5, br).setFriction(0.25).setRestitution(0)
      .setActiveEvents(R.ActiveEvents.CONTACT_FORCE_EVENTS).setContactForceEventThreshold(config.damage.eventForceN), this.body);

    const c = world.createVehicleController(this.body);
    c.indexUpAxis = 1;
    c.setIndexForwardAxis = 2;
    const v = config.vehicle;
    for (let i = 0; i < 4; i++) {
      c.addWheel({ x: 0, y: v.wheelY, z: 0 }, { x: 0, y: -1, z: 0 }, { x: -1, y: 0, z: 0 }, v.suspensionRestLength, car.wheelRadius);
      c.setWheelSuspensionCompression(i, v.suspensionCompression);
      c.setWheelSuspensionRelaxation(i, v.suspensionRelaxation);
      c.setWheelMaxSuspensionForce(i, v.maxSuspensionForce);
      c.setWheelSideFrictionStiffness(i, v.sideFrictionStiffness);
    }
    this.controller = c;
    this.fitCar(car);
  }

  /** Handle of the chassis collider (contact-force events). */
  get chassisHandle(): number {
    return this.body.collider(0).handle;
  }

  /** Mass with the driver (kg). */
  get massKg(): number {
    return this.mass;
  }

  /** The car being driven. */
  get spec(): Car {
    return this.car;
  }

  /** Switches to another car in place, preserving pose and velocity. */
  fitCar(car: Car): void {
    this.car = car;
    const [hx, , hz] = car.halfExtents;
    const box = chassisBox(car);
    const br = CHASSIS_ROUNDING;
    const collider = this.body.collider(0);
    collider.setHalfExtents({ x: hx - br, y: box.halfY - br, z: hz - br });
    collider.setTranslationWrtParent({ x: 0, y: box.centreY, z: 0 });
    // Box inertia of the body (about 1.4 m tall), centre of mass from the scaled CoG height.
    const m = carMass(car);
    const hy = 0.7;
    this.mass = m;
    this.inertiaY = (m / 12) * (4 * hx * hx + 4 * hz * hz);
    this.inertiaPitch = (m / 12) * (4 * hy * hy + 4 * hz * hz);
    this.inertiaRoll = (m / 12) * (4 * hx * hx + 4 * hy * hy);
    collider.setMassProperties(m, { x: 0, y: centreOfMassY(car) - box.centreY, z: 0 }, {
      x: (m / 12) * (4 * hy * hy + 4 * hz * hz),
      y: (m / 12) * (4 * hx * hx + 4 * hz * hz),
      z: (m / 12) * (4 * hx * hx + 4 * hy * hy),
    }, { w: 1, x: 0, y: 0, z: 0 });

    const c = this.controller;
    for (let i = 0; i < 4; i++) {
      c.setWheelRadius(i, car.wheelRadius);
      c.setWheelChassisConnectionPointCs(i, {
        x: i % 2 === 0 ? car.wheelX : -car.wheelX, y: config.vehicle.wheelY,
        z: i < 2 ? car.wheelFrontZ : car.wheelRearZ,
      });
      c.setWheelSuspensionStiffness(i, car.suspensionStiffness);
      c.setWheelMaxSuspensionTravel(i, car.suspensionTravel);
      this.driven[i] = car.drivetrain === 'fwd' ? i < 2 : car.drivetrain === 'rwd' ? i >= 2 : true;
    }
    this.drivenCount = car.drivetrain === 'fwd' || car.drivetrain === 'rwd' ? 2 : 4;
    if (car.lowRange <= 1) this.low = false;
    for (let i = 0; i < 4; i++) this.applySurface(i);
  }

  /** Whether the car has a low range, and whether it is engaged. */
  get hasLowRange(): boolean {
    return this.car.lowRange > 1;
  }

  get lowRange(): boolean {
    return this.low;
  }

  /** Engages or releases the low range; refused (false) without one or above lowRangeSwitchKmh. */
  setLowRange(on: boolean): boolean {
    if (!this.hasLowRange || Math.abs(this.forwardSpeed) * 3.6 > config.vehicle.lowRangeSwitchKmh) return false;
    this.low = on;
    return true;
  }

  /**
   * Surface properties under wheel i. `grip` multiplies the tyre's friction limit (Rapier's
   * frictionSlip, which governs cornering and wheelspin) and, up to 1, the brakes (Rapier's
   * forward friction limit is far above the brake impulses, so low grip would not lengthen
   * braking otherwise). `resist` is an extra rolling-resistance coefficient
   * (force = resist · m·g / wheels · (1 + speed / resistSpeed)). The car's tyres change both:
   * road tyres grip best on asphalt, off-road tyres on loose ground.
   */
  setWheelSurface(i: number, grip: number, resist: number, resistSpeed: number): void {
    this.surfaceGrip[i] = grip;
    this.surfaceResist[i] = resist;
    this.resistSpeed = resistSpeed;
    this.applySurface(i);
  }

  private applySurface(i: number): void {
    const car = this.car;
    const grip = this.surfaceGrip[i];
    const loose = Math.min(1, Math.max(0, (1 - grip) / (1 - LOOSE_GRIP)));
    this.grip[i] = grip * (car.tyreGrip + (car.looseGrip - car.tyreGrip) * loose);
    this.resist[i] = this.surfaceResist[i] * (1 + (car.softResist - 1) * loose);
    this.controller.setWheelFrictionSlip(i, config.vehicle.frictionSlip * this.grip[i]);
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

  /** Cheat: adds `speed` m/s upwards (on top of any upward speed it has). */
  jump(speed: number): void {
    const v = this.body.linvel();
    this.body.setLinvel({ x: v.x, y: Math.max(v.y, 0) + speed, z: v.z }, true);
  }

  /** Heading of the chassis, radians clockwise from north. */
  get heading(): number {
    const q = this.body.rotation();
    // Forward (+z) rotated by q, projected on the ground plane.
    const fx = 2 * (q.x * q.z + q.w * q.y);
    const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
    return Math.atan2(fx, -fz);
  }

  /**
   * Total drive force at the wheels (N) at speed v (m/s) with full throttle, before traction:
   * constant at low speed (torque through first gear, or low range), then the power available
   * (an average share of peak power while accelerating through the gears, all of it at top speed).
   */
  driveForce(v: number): number {
    const car = this.car;
    const eta = config.vehicle.drivelineEfficiency;
    const ratio = this.low ? car.lowRange : 1;
    const pull = (car.torqueNm * car.firstGear * ratio * eta) / car.wheelRadius;
    const share = car.accelPower + (1 - car.accelPower) * Math.min(1, Math.abs(v) / (car.topSpeedKmh / 3.6));
    return Math.min(pull, (car.powerKw * 1000 * eta * share) / Math.max(Math.abs(v), 0.5));
  }

  /** Seconds since a wheel last touched the ground. */
  airTime = 0;
  /** Seconds the car has lain on its side or roof (slow, more than config.vehicle.flip.maxUp tilted); 0 otherwise. */
  overturned = 0;
  private inertiaY = 1;
  private inertiaPitch = 1;
  private inertiaRoll = 1;
  private readonly torque = { x: 0, y: 0, z: 0 };

  /**
   * On its side or roof and nearly still: A/D roll the car about its own length and W/S tip it
   * end over end (torque impulses, with damping of the rate in that direction), so it can be
   * rolled back onto its wheels. Returns whether the car is overturned.
   */
  private flipControl(input: DriveInput, dt: number): boolean {
    const f = config.vehicle.flip;
    const q = this.body.rotation();
    const upY = 1 - 2 * (q.x * q.x + q.z * q.z);
    const v = this.body.linvel();
    if (upY > f.maxUp || v.x * v.x + v.y * v.y + v.z * v.z > f.maxSpeed * f.maxSpeed) {
      this.overturned = 0;
      return false;
    }
    this.overturned += dt;
    const roll = input.steer;
    const pitch = input.throttle - input.brake;
    if (!roll && !pitch) return true;
    const w = this.body.angvel();
    // The body's forward (+z) and left (+x) axes in the world.
    const fx = 2 * (q.x * q.z + q.w * q.y), fy = 2 * (q.y * q.z - q.w * q.x), fz = 1 - 2 * (q.x * q.x + q.y * q.y);
    const lx = 1 - 2 * (q.y * q.y + q.z * q.z), ly = 2 * (q.x * q.y + q.w * q.z), lz = 2 * (q.x * q.z - q.w * q.y);
    // A positive turn about forward is clockwise seen from behind: left rolls it anticlockwise.
    const r = roll ? (-roll * f.rollAccel - f.damping * (w.x * fx + w.y * fy + w.z * fz)) * this.inertiaRoll * dt : 0;
    // A positive turn about left dips the nose: W tips it forwards.
    const p = pitch ? (pitch * f.pitchAccel - f.damping * (w.x * lx + w.y * ly + w.z * lz)) * this.inertiaPitch * dt : 0;
    this.torque.x = fx * r + lx * p;
    this.torque.y = fy * r + ly * p;
    this.torque.z = fz * r + lz * p;
    this.body.applyTorqueImpulse(this.torque, true);
    return true;
  }

  /**
   * In the air: A/D turn the car about the vertical (a torque impulse), and a yaw-only damping
   * caps the rate and slows the spin it had. Pitch and roll are left alone, so crashes and flips
   * behave as on the ground. Uses the wheel contacts of the previous step.
   */
  private airControl(input: DriveInput, dt: number): void {
    const c = this.controller;
    const air = config.vehicle.air;
    let contact = false;
    for (let i = 0; i < this.wheelCount && !contact; i++) contact = c.wheelIsInContact(i);
    this.airTime = contact ? 0 : this.airTime + dt;
    if (this.airTime <= air.delay) return;
    const spin = this.body.angvel().y;
    this.torque.x = this.torque.z = 0;
    this.torque.y = (input.steer * air.yawAccel - air.damping * spin) * this.inertiaY * dt;
    this.body.applyTorqueImpulse(this.torque, true);
  }

  /** Applies driver input and advances the vehicle controller by one fixed step. */
  update(input: DriveInput, dt: number): void {
    const car = this.car;
    const cfg = config.vehicle;
    const c = this.controller;
    if (!this.flipControl(input, dt)) this.airControl(input, dt);
    else this.airTime += dt;
    const m = this.mass;
    const v = this.forwardSpeed;
    const speed = Math.abs(v);
    const vmax = speedLimitKmh(car, this.low) / 3.6;
    const vrev = cfg.maxReverseKmh / 3.6;
    const wheelWeight = (m * G) / this.wheelCount;
    // Brake impulse per wheel and step for a deceleration of 1 g.
    const brake1g = wheelWeight * dt;

    let engine = 0; // total drive force (N), shared by the driven wheels
    let brake = 0;
    if (input.throttle > 0) {
      // The governor fades the force over the last 1 m/s below the speed limit.
      if (v < vmax) engine = this.driveForce(v) * input.throttle * Math.min(1, vmax - v);
      if (v < -2) brake = car.brakeG * brake1g * input.throttle; // reversing fast: brake as well
    }
    if (input.brake > 0) {
      if (v > 1) brake = Math.max(brake, car.brakeG * brake1g * input.brake);
      else if (v > -vrev) engine = -Math.min(this.driveForce(0), cfg.reverseG * m * G) * input.brake;
    }
    if (input.throttle === 0 && input.brake === 0) {
      // Engine braking when rolling; hold the car still on slopes when (almost) stopped.
      brake = (speed < 4 ? cfg.holdBrakeG : cfg.engineBrakeG) * brake1g;
    }

    const speedFactor = Math.min(1, (speed * 3.6) / cfg.steerFadeKmh);
    const target = input.steer * (cfg.maxSteer + (cfg.steerAtSpeed - cfg.maxSteer) * speedFactor);
    const maxDelta = cfg.steerRate * dt;
    this.steering += Math.max(-maxDelta, Math.min(maxDelta, target - this.steering));

    // Resistance per wheel: air drag and rolling resistance on asphalt, plus the surface's extra
    // rolling resistance. It opposes the engine on a driven wheel and acts as a brake on the
    // others (Rapier ignores a wheel's brake while it has an engine force; brakes are impulses).
    const common = (0.5 * cfg.airDensity * car.dragArea * v * v + cfg.rollingResistance * m * G) / this.wheelCount;
    const soft = wheelWeight * (1 + speed / this.resistSpeed);
    const dir = Math.sign(v);
    for (let i = 0; i < this.wheelCount; i++) {
      const front = i < 2;
      const resist = (common + this.resist[i] * soft) * Math.min(1, speed);
      let drive = 0;
      if (engine !== 0 && this.driven[i]) {
        // Traction control: no more than the tyre can transmit on this surface.
        const limit = cfg.tractionLimit * this.grip[i] * wheelWeight;
        drive = Math.max(-limit, Math.min(limit, engine / this.drivenCount));
      }
      c.setWheelEngineForce(i, drive === 0 ? 0 : drive - resist * dir);
      c.setWheelSteering(i, front ? this.steering : 0);
      const brakes = brake + (!front && input.handbrake ? cfg.handbrakeG * brake1g : 0);
      c.setWheelBrake(i, brakes * Math.min(1, this.grip[i]) + (drive === 0 ? resist * dt : 0));
    }
    c.updateVehicle(dt);
  }
}
