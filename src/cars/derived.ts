/**
 * Quantities derived from a car's figures, shared by the physics, the model fitting and the
 * menu. No Three.js or DOM imports.
 */
import { config } from '../config.ts';
import type { CarSpec } from './types.ts';

const G = 9.81;

/** Mass with the driver (kg). */
export function carMass(car: CarSpec): number {
  return car.kerbKg + config.vehicle.driverKg;
}

/** Suspension compression at rest (m): Rapier's spring force is stiffness × compression × chassis mass. */
export function restSag(car: CarSpec): number {
  return Math.min(G / (4 * car.suspensionStiffness), car.suspensionTravel);
}

/** Height of the wheel centres in the chassis frame when the car stands at rest. */
export function restWheelY(car: CarSpec): number {
  const v = config.vehicle;
  return v.wheelY - (v.suspensionRestLength - restSag(car));
}

/** Height of the ground in the chassis frame when the car stands at rest. */
export function restGroundY(car: CarSpec): number {
  return restWheelY(car) - car.wheelRadius;
}

/**
 * The chassis collider in the chassis frame: its top is the model's halfExtents[1]; its bottom
 * is at the real ground clearance above the ground at rest, so that low cars scrape and catch
 * on rocks that a high car clears.
 */
export function chassisBox(car: CarSpec): { centreY: number; halfY: number } {
  const top = car.halfExtents[1];
  const bottom = Math.min(top - 0.2, restGroundY(car) + car.clearanceMm / 1000);
  return { centreY: (top + bottom) / 2, halfY: (top - bottom) / 2 };
}

/** Centre of mass in the chassis frame (y), from the scaled centre-of-gravity height. */
export function centreOfMassY(car: CarSpec): number {
  return restGroundY(car) + car.cogHeight * config.vehicle.cogScale;
}

/** Speed limit (km/h) in normal or low range. */
export function speedLimitKmh(car: CarSpec, low: boolean): number {
  const top = Math.min(car.topSpeedKmh, config.vehicle.maxSpeedKmh);
  return low && car.lowRange > 1 ? (top / car.lowRange) * config.vehicle.lowRangeSpeedFactor : top;
}
