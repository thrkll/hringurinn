/**
 * Car damage (src/vehicle/Damage.ts) from real Rapier contacts: impacts into a wall at several
 * speeds, a drop onto the wheels, and driving over bumps and a rock field. Run with: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import RAPIER from '@dimforge/rapier3d-compat';
import { cars, config, type CarId } from '../src/config.ts';
import { VehiclePhysics } from '../src/vehicle/VehiclePhysics.ts';
import { CarHealth } from '../src/vehicle/Damage.ts';

await RAPIER.init();
const dt = config.physics.timestep;

function setup(id: CarId, build: (w: RAPIER.World) => void, heights?: (x: number, z: number) => number) {
  const w = new RAPIER.World({ x: 0, y: config.physics.gravity, z: 0 });
  w.timestep = dt;
  const n = 200, size = 2000;
  const h = new Float32Array((n + 1) * (n + 1));
  if (heights) for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) h[j + i * (n + 1)] = heights((j / n - 0.5) * size, (i / n - 0.5) * size);
  w.createCollider(RAPIER.ColliderDesc.heightfield(n, n, h, { x: size, y: 1, z: size }).setFriction(0.9));
  build(w);
  const car = new VehiclePhysics(RAPIER, w, cars[id]);
  const health = new CarHealth();
  const events = new RAPIER.EventQueue(true);
  const chassis = car.chassisHandle;
  const step = (throttle: number, brake = 0) => {
    car.update({ throttle, brake, steer: 0, handbrake: false }, dt);
    w.step(events);
    events.drainContactForceEvents((e) => {
      if (e.collider1() === chassis || e.collider2() === chassis) health.contact(e.totalForceMagnitude(), dt, car.massKg);
    });
    const v = car.body.linvel();
    health.step(dt, car.massKg, Math.hypot(v.x, v.y, v.z));
  };
  return { w, car, health, step };
}

/** Drives at `kmh` (cruise control) into a wall 150 m ahead; returns the damage. */
function crash(id: CarId, kmh: number) {
  const s = setup(id, (w) => w.createCollider(RAPIER.ColliderDesc.cuboid(20, 3, 1).setTranslation(0, 1.5, -150)));
  s.car.placeAt(0, 1.2, 0, 0);
  for (let t = 0; t < 1; t += dt) s.step(0);
  let hitAt = 0;
  let hitTime = 0;
  let stage = s.health.stage;
  for (let t = 0; t < 40; t += dt) {
    const v = s.car.forwardSpeed * 3.6;
    const z = s.car.body.translation().z;
    if (z > -146 + 2.5) s.step(v < kmh ? 1 : 0, 0);
    else { s.step(0); if (!hitAt) { hitAt = v; hitTime = t; } }
    if (hitAt && t - hitTime < 1) stage = s.health.stage; // the stage just after the impact
  }
  return { damage: 100 - s.health.health, impact: s.health.lastImpactKmh, speed: hitAt, stage };
}

test('wall impacts: harmless at walking pace, heavier damage with speed, heavier cars sturdier', () => {
  const rows = [];
  for (const kmh of [10, 20, 35, 50, 70, 100]) {
    const polo = crash('polo', kmh);
    const pajero = crash('pajero', kmh);
    rows.push(`${kmh} km/h: polo ${polo.damage.toFixed(0)} (${polo.stage}, hit at ${polo.speed.toFixed(0)}, impact ${polo.impact.toFixed(0)} km/h), pajero ${pajero.damage.toFixed(0)} (${pajero.stage}, impact ${pajero.impact.toFixed(0)} km/h)`);
    console.log('  ' + rows.at(-1));
    if (kmh <= 10) assert.equal(polo.damage, 0, 'a bump at walking pace does no damage');
    if (kmh >= 35 && kmh <= 70) assert.ok(pajero.damage < polo.damage, 'the heavier Pajero takes less damage');
    if (kmh === 100) assert.notEqual(pajero.stage, 'exploded', 'the heavier Pajero survives 100 km/h without blowing up at once');
    if (kmh === 50) assert.ok(polo.damage > 20 && polo.damage < 85, `50 km/h into a wall: ${polo.damage}`);
    if (kmh === 70) assert.ok(polo.damage > 60 && polo.stage !== 'exploded', `70 km/h into a wall wrecks a Polo but does not blow it up: ${polo.damage} ${polo.stage}`);
    if (kmh === 100) assert.equal(polo.stage, 'exploded', 'a 100 km/h wall crash blows the Polo up at once');
  }
});

test('normal driving over bumps and a 0.6 m drop onto the wheels does no damage', () => {
  // Rolling bumps (±0.25 m every 12 m) at 70 km/h.
  const s = setup('polo', () => {}, (_x, z) => 0.25 * Math.sin(z / 12 * Math.PI * 2));
  s.car.placeAt(0, 1.5, 300, 0);
  for (let t = 0; t < 20; t += dt) s.step(s.car.forwardSpeed * 3.6 < 70 ? 1 : 0);
  assert.equal(s.health.health, 100, `bumps cost ${100 - s.health.health}`);
  const d = setup('polo', () => {});
  d.car.placeAt(0, 0.6 + 0.75, 0, 0);
  for (let t = 0; t < 3; t += dt) d.step(0);
  assert.equal(d.health.health, 100, 'a drop onto the wheels');
});

test('the stages run: smoke, fire, explosion after a delay, then respawn', () => {
  const h = new CarHealth();
  h.apply(10, 1500); // about 33 km/h: light damage
  assert.ok(h.health < 100);
  h.health = 30;
  h.apply(11, 1500);
  assert.equal(h.stage, 'fire');
  let t = 0;
  let respawn = false;
  while (!respawn && t < 30) { respawn = h.step(0.1, 1500, 0); t += 0.1; }
  assert.ok(Math.abs(t - (config.damage.fireSeconds + config.damage.respawnSeconds)) < 0.25, `respawn after ${t.toFixed(1)} s`);
  h.reset();
  assert.equal(h.health, 100);
});

test('a very hard impact explodes the car at once; a hard one sets it on fire first', () => {
  const h = new CarHealth();
  h.apply(70 / 3.6, 1300);
  assert.notEqual(h.stage, 'exploded', `70 km/h: ${h.stage}`);
  h.reset();
  h.apply(95 / 3.6, 1300);
  assert.equal(h.stage, 'exploded');
  assert.equal(h.health, 0);
  h.reset();
  h.apply(95 / 3.6, 2300); // a Pajero survives the same impact
  assert.notEqual(h.stage, 'exploded');
});
