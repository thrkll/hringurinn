/**
 * Virtual automatic gearbox for the engine sound: engine rpm from road speed and throttle.
 * It only drives the sound (the physics has no gears). No DOM APIs, no allocation.
 */
import { config } from '../config.ts';

type EngineConfig = typeof config.audio.engine;

export class Gearbox {
  /** Current gear: 1… forward, -1 reverse. */
  gear = 1;
  rpm: number;
  private readonly cfg: EngineConfig;

  constructor(cfg: EngineConfig = config.audio.engine) {
    this.cfg = cfg;
    this.rpm = cfg.idleRpm;
  }

  /** Advances by dt seconds; speed is the signed forward speed (m/s), throttle 0..1. Returns rpm. */
  update(speed: number, throttle: number, dt: number): number {
    const c = this.cfg;
    const kmh = Math.abs(speed) * 3.6;
    const tops = c.gearTopKmh;
    const span = c.redlineRpm - c.idleRpm;
    let target: number;
    if (speed < -0.5) {
      this.gear = -1;
      target = c.idleRpm + (span * kmh) / c.reverseTopKmh;
    } else {
      let g = this.gear < 1 ? 1 : this.gear;
      while (g < tops.length && kmh > tops[g - 1] * c.upshift) g++;
      while (g > 1 && kmh < tops[g - 2] * c.downshift) g--;
      this.gear = g;
      target = c.idleRpm + (span * kmh) / tops[g - 1];
    }
    // The clutch slips while pulling away: throttle revs the engine above the road speed.
    if (this.gear === 1 || this.gear === -1) target = Math.max(target, c.idleRpm + throttle * c.launchRpm);
    target = Math.min(target, c.redlineRpm);
    this.rpm += (target - this.rpm) * (1 - Math.exp(-dt / c.rpmTime));
    return this.rpm;
  }

  /** Engine firing frequency (Hz) at the current rpm: the fundamental of the engine sound. */
  get firingHz(): number {
    return (this.rpm / 60) * this.cfg.firingPerRev;
  }
}
