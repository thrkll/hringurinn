/**
 * Car health from impacts (config.damage): contact-force events on the chassis are turned into
 * velocity changes; consecutive steps of one impact are summed, and an impact above the threshold
 * costs health. Stages: light smoke, heavy smoke, fire, then an explosion after a delay, then a
 * respawn. A very hard single impact explodes the car at once. No Three.js or DOM imports, no allocation per step.
 */
import { config } from '../config.ts';

export type DamageStage = 'ok' | 'lightSmoke' | 'heavySmoke' | 'fire' | 'exploded';

export class CarHealth {
  health = 100;
  stage: DamageStage = 'ok';
  /** Seconds in the current fire / exploded stage. */
  timer = 0;
  /** Size (km/h) and damage of the last impact that did damage, for the HUD and tests. */
  lastImpactKmh = 0;
  lastDamage = 0;
  /** Velocity change summed over the current impact (m/s). */
  private impact = 0;
  private stepDv = 0;
  /** Speed before the current step, and at the start of the current impact (m/s). */
  private prevSpeed = 0;
  private impactSpeed = 0;

  /** Contact force (N) on the chassis during a step of `dt` seconds, for a car of `mass` kg. */
  contact(force: number, dt: number, mass: number): void {
    this.stepDv += (force * dt) / mass;
  }

  /**
   * Ends a physics step: an impact goes on while each step brings a real velocity change; when
   * it stops, its total is turned into damage, capped at the speed the car had when it began
   * (pitching and rolling after a hit add contact impulse that is not part of the impact).
   * `speed` is the car's speed after the step (m/s). Returns true when the car is due to respawn.
   */
  step(dt: number, mass: number, speed: number): boolean {
    const c = config.damage;
    if (this.stepDv > c.stepDv) {
      if (this.impact === 0) this.impactSpeed = this.prevSpeed;
      this.impact += this.stepDv;
      // A car wedged against something feels a steady force: end the impact once it has taken
      // away all the speed the car had, or it would never end and never do damage.
      if (this.impact > this.impactSpeed + c.stepDv) {
        this.apply(this.impactSpeed + c.stepDv, mass);
        this.impact = 0;
      }
    } else if (this.impact > 0) {
      this.apply(Math.min(this.impact, this.impactSpeed + c.stepDv), mass);
      this.impact = 0;
    }
    this.stepDv = 0;
    this.prevSpeed = speed;
    if (this.stage === 'fire' || this.stage === 'exploded') this.timer += dt;
    if (this.stage === 'fire' && this.timer >= c.fireSeconds) {
      this.stage = 'exploded';
      this.health = 0;
      this.timer = 0;
    }
    return this.stage === 'exploded' && this.timer >= c.respawnSeconds;
  }

  /** Applies an impact with a total velocity change of `dv` m/s. */
  apply(dv: number, mass: number): void {
    const c = config.damage;
    const min = c.minImpactKmh / 3.6;
    if (dv <= min || this.stage === 'exploded') return;
    const damage = c.scale * (dv - min) ** 2 * (c.referenceKg / mass) ** c.massExponent;
    this.lastImpactKmh = dv * 3.6;
    this.lastDamage = damage;
    this.health = Math.max(0, this.health - damage);
    if (damage >= c.explodeDamage) {
      // A very hard crash: the car blows up at once.
      this.stage = 'exploded';
      this.health = 0;
      this.timer = 0;
      return;
    }
    const next: DamageStage = this.health <= c.fire ? 'fire' : this.health <= c.heavySmoke ? 'heavySmoke' : this.health <= c.lightSmoke ? 'lightSmoke' : 'ok';
    if (next === 'fire' && this.stage !== 'fire') this.timer = 0;
    this.stage = next;
  }

  reset(): void {
    this.health = 100;
    this.stage = 'ok';
    this.timer = 0;
    this.impact = 0;
    this.stepDv = 0;
    this.lastImpactKmh = 0;
    this.lastDamage = 0;
  }
}
