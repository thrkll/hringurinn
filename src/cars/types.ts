/**
 * The fields every car file in src/cars/ fills in, so that the cars can be compared and the
 * physics (src/vehicle/VehiclePhysics.ts) drives each one from its own figures. Real figures
 * carry their sources; any field that is a guess is named in `estimates`.
 * No Three.js or DOM imports: the physics, the worker and the Node tests use this.
 */

/** Which wheels the engine drives. 'awd' = all wheels, no low range; '4x4' = all wheels with a low range. */
export type Drivetrain = 'fwd' | 'rwd' | 'awd' | '4x4';

export interface CarSpec {
  name: string;
  /** Model years of the generation the model is taken to be. */
  year: string;
  /** Which car the 3D model is taken to be, and how sure that is. */
  identification: string;

  // ---- real figures ----
  /** Peak power (kW). */
  powerKw: number;
  /** Peak torque (Nm). */
  torqueNm: number;
  /** Kerb weight (kg), without the driver (the physics adds config.vehicle.driverKg). */
  kerbKg: number;
  topSpeedKmh: number;
  /** 0–100 km/h (s), the maker's figure where there is one. */
  zeroTo100s: number;
  drivetrain: Drivetrain;
  /** Kind of motor (the electric car gets a motor whine instead of the engine sound). */
  motor: 'petrol' | 'diesel' | 'electric';
  /** Low-range reduction ratio; 1 = no low range. */
  lowRange: number;
  /** Ground clearance (mm). */
  clearanceMm: number;
  /** Wading depth (mm): water deeper than this stalls the car (task 8b). */
  wadingMm: number;
  /** Height of a snorkel's air intake above the ground (mm), if the car has one (drawn up the
   *  right A-pillar). The engine then never drowns in lakes and rivers, and in the sea only
   *  above the intake. */
  snorkelMm?: number;
  /** Tyre size as fitted to the model's generation. */
  tyres: string;
  approachDeg: number;
  departureDeg: number;
  /** Where the real figures come from. */
  sources: string[];
  /** Fields above (and below) that are estimates rather than published figures. */
  estimates: string[];

  // ---- handling model ----
  /** Height of the centre of gravity above the ground (m). Estimate for every car. */
  cogHeight: number;
  /** Drag coefficient × frontal area (m²). */
  dragArea: number;
  /** Overall ratio in first gear (gearbox × final drive): sets the pull at low speed. */
  firstGear: number;
  /**
   * Share of peak power available on average while accelerating through the gears (0–1).
   * Tuned so that the simulated 0–100 km/h matches the real one (an electric car has no gears).
   */
  accelPower: number;
  /** Tyre friction on asphalt relative to an ordinary road tyre. */
  tyreGrip: number;
  /** Multiplier on the surface grip of loose ground (gravel, grass, moss, sand, snow). */
  looseGrip: number;
  /** Multiplier on the rolling resistance of soft ground. */
  softResist: number;
  /** Full braking on dry asphalt (g). */
  brakeG: number;
  /** Suspension stiffness (Rapier units: per unit of chassis mass; the sag is g / (4 · stiffness)). */
  suspensionStiffness: number;
  /** Suspension travel each way from rest (m). */
  suspensionTravel: number;
  /** Changes made for fun rather than realism (logged here and in PROGRESS.md). */
  funChanges: string[];

  // ---- the 3D model: measured from the prepared model (scripts/prepare-car.mjs) ----
  paint: number;
  /** The body colour is painted into the model's texture (`paint` is that colour): recoloured in the shader. */
  paintInTexture?: boolean;
  wheelRadius: number;
  wheelWidth: number;
  wheelX: number;
  wheelFrontZ: number;
  wheelRearZ: number;
  /** Chassis collider half width, half height above the chassis origin, half length (m). */
  halfExtents: readonly [number, number, number];
  /** Extra height of the drawn body above the wheel centres (m). */
  bodyLift: number;
}
