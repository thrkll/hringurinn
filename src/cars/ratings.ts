/**
 * Car selector ratings (1–10), computed from each car's figures so that they stay true when a
 * figure changes. No Three.js or DOM imports.
 */
import { carMass } from './derived.ts';
import type { CarSpec } from './types.ts';

export interface Ratings {
  speed: number;
  acceleration: number;
  handling: number;
  offroad: number;
}

const scale = (x: number, lo: number, hi: number): number => Math.round(Math.min(10, Math.max(1, 1 + (9 * (x - lo)) / (hi - lo))));

export function carRatings(car: CarSpec): Ratings {
  // Handling: road grip, lowered by a high centre of gravity and by weight.
  const handling = car.tyreGrip * (1 - 0.8 * (car.cogHeight - 0.45)) - 0.05 * Math.max(0, carMass(car) - 1200) / 500;
  // Off-road: clearance, driven wheels, low range, tyres on loose ground, approach angle.
  const drive = { fwd: 0, rwd: 0.5, awd: 2, '4x4': 2.5 }[car.drivetrain];
  const offroad = (4 * (car.clearanceMm - 100)) / 150 + drive + (car.lowRange > 1 ? 1.5 : 0)
    + 5 * (car.looseGrip - 0.8) + (car.approachDeg - 10) / 30;
  return {
    speed: scale(car.topSpeedKmh, 150, 270),
    acceleration: scale(-car.zeroTo100s, -13, -2.5),
    handling: scale(handling, 0.55, 1.05),
    offroad: scale(offroad, 0, 10),
  };
}
