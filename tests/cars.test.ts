/**
 * Every car on a test track (Rapier in Node): 0–100 km/h, top speed and braking against the real
 * figures in src/cars/, and timed runs on asphalt, gravel, sand and a rough lava field with rocks
 * (the rocks are convex colliders like the game's, so ground clearance matters).
 * Run with: npm test  (prints a table; `node tests/cars.test.ts` for the table alone)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import RAPIER from '@dimforge/rapier3d-compat';
import { cars, config, type CarId } from '../src/config.ts';
import { VehiclePhysics, type DriveInput } from '../src/vehicle/VehiclePhysics.ts';

await RAPIER.init();
const dt = config.physics.timestep;
const ids = Object.keys(cars) as CarId[];
const S = config.surfaces.table;

/** Deterministic pseudo-random numbers. */
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A flat world, optionally with a rock field along the track (north of z = -20). */
function world(rocks: number): RAPIER.World {
  const w = new RAPIER.World({ x: 0, y: config.physics.gravity, z: 0 });
  w.timestep = dt;
  const n = 16;
  const size = 30000;
  w.createCollider(RAPIER.ColliderDesc.heightfield(n, n, new Float32Array((n + 1) * (n + 1)), { x: size, y: 1, z: size }).setFriction(0.9));
  if (rocks) {
    // Rough lava (seeds below 100): angular blocks standing 0.08–0.34 m above the ground, about
    // one per 5 m². Moss heath (seeds from 100): one per 25 m², 0.05–0.3 m, mostly small.
    const rnd = mulberry(rocks);
    const moss = rocks >= 100;
    for (let i = 0; i < (moss ? 280 : 1400); i++) {
      const x = (rnd() - 0.5) * 16;
      const z = -20 - rnd() * 360;
      const h = moss ? 0.05 + 0.25 * rnd() ** 2.5 : 0.08 + 0.26 * rnd() ** 1.5;
      const r = 0.25 + 0.45 * rnd();
      const pts = new Float32Array(24);
      for (let k = 0; k < 8; k++) {
        pts[k * 3] = (k & 1 ? 1 : -1) * r * (0.6 + 0.4 * rnd());
        pts[k * 3 + 1] = k & 2 ? h * (0.7 + 0.3 * rnd()) : -0.3;
        pts[k * 3 + 2] = (k & 4 ? 1 : -1) * r * (0.6 + 0.4 * rnd());
      }
      const desc = RAPIER.ColliderDesc.convexHull(pts);
      if (desc) w.createCollider(desc.setTranslation(x, 0, z).setRotation({ x: 0, y: Math.sin(rnd() * 3), z: 0, w: Math.cos(rnd() * 3) }).setFriction(0.5));
    }
  }
  return w;
}

function setup(id: CarId, rocks = 0, grip = 1, resist = 0) {
  const w = world(rocks);
  const car = new VehiclePhysics(RAPIER, w, cars[id]);
  for (let i = 0; i < 4; i++) car.setWheelSurface(i, grip, resist, config.surfaces.resistSpeed);
  car.placeAt(0, 1.2, 0, 0); // facing north (-z)
  const idle: DriveInput = { throttle: 0, brake: 0, steer: 0, handbrake: false };
  for (let t = 0; t < 1.5; t += dt) {
    car.update(idle, dt);
    w.step();
  }
  return { w, car };
}

/** Drives north along x = 0 with a simple line-keeping driver. */
function step(w: RAPIER.World, car: VehiclePhysics, throttle: number, brake = 0): void {
  const p = car.body.translation();
  const steer = Math.max(-1, Math.min(1, 2.5 * car.heading + 0.15 * p.x));
  car.update({ throttle, brake, steer, handbrake: false }, dt);
  w.step();
}

function accel(id: CarId) {
  const { w, car } = setup(id);
  let t = 0;
  let t100 = NaN;
  let top = 0;
  while (t < 90) {
    step(w, car, 1);
    t += dt;
    const kmh = car.forwardSpeed * 3.6;
    if (Number.isNaN(t100) && kmh >= 100) t100 = t;
    top = Math.max(top, kmh);
  }
  // Brake from 100 km/h on asphalt.
  const b = setup(id);
  while (b.car.forwardSpeed * 3.6 < 100) step(b.w, b.car, 1);
  const z0 = b.car.body.translation().z;
  while (b.car.forwardSpeed > 0.3) step(b.w, b.car, 0, 1);
  return { t100, top, brake100: Math.abs(b.car.body.translation().z - z0) };
}

/** Seconds to cover `distance` metres from standstill (Infinity if not within `limit` s). */
function run(id: CarId, grip: number, resist: number, rocks: number, distance: number, low = false, limit = 90) {
  const { w, car } = setup(id, rocks, grip, resist);
  if (low) car.setLowRange(true);
  let t = 0;
  let top = 0;
  while (-car.body.translation().z < distance) {
    step(w, car, 1);
    t += dt;
    top = Math.max(top, car.forwardSpeed * 3.6);
    if (t > limit) return { t: Infinity, top, reached: -car.body.translation().z };
  }
  const q = car.body.rotation();
  const upright = 1 - 2 * (q.x * q.x + q.z * q.z) > 0.5;
  return { t: upright ? t : Infinity, top, reached: distance };
}

const results = new Map<CarId, Record<string, number>>();
function figures(id: CarId): Record<string, number> {
  let r = results.get(id);
  if (!r) {
    const a = accel(id);
    const asphalt = run(id, 1, 0, 0, 1000);
    const gravel = run(id, S.gravel.grip, S.gravel.resist, 0, 500);
    const sand = run(id, S.sand.grip, S.sand.resist, 0, 200);
    // Three different rock fields: whether a car gets stuck depends on the rocks it meets.
    const lava = (low: boolean) => {
      let crossed = 0, time = 0, reached = 0;
      for (const seed of [7, 8, 9]) {
        const r = run(id, S.lava.grip, S.lava.resist, seed, 300, low);
        reached += r.reached / 3;
        if (Number.isFinite(r.t)) {
          crossed++;
          time += r.t;
        }
      }
      return { crossed, t: crossed ? time / crossed : Infinity, reached };
    };
    let mossCrossed = 0;
    for (const seed of [101, 102, 103]) if (Number.isFinite(run(id, S.moss.grip, S.moss.resist, seed, 300).t)) mossCrossed++;
    const normal = lava(false);
    const low = cars[id].lowRange > 1 ? lava(true) : null;
    // The better of normal and low range: fewer failures first, then time.
    const best = low && (low.crossed > normal.crossed || (low.crossed === normal.crossed && low.t < normal.t)) ? low : normal;
    r = { ...a, asphalt: asphalt.t, gravel: gravel.t, gravelTop: gravel.top, sand: sand.t,
      mossCrossed, lava: best.t, lavaCrossed: best.crossed, lavaReached: best.reached, lavaLowUsed: best === low ? 1 : 0 };
    results.set(id, r);
  }
  return r;
}

test('car figures (table)', () => {
  const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '\u2013');
  console.log('  car      0-100 (real)   top (real)   100-0 m  asphalt 1 km  gravel 500 m  sand 200 m  rough lava 300 m (3 fields)  moss heath');
  for (const id of ids) {
    const r = figures(id);
    const c = cars[id];
    console.log(`  ${id.padEnd(8)} ${f(r.t100).padStart(5)} (${f(c.zeroTo100s)})  ${f(r.top, 0).padStart(4)} (${c.topSpeedKmh})   ${f(r.brake100, 0).padStart(5)}    ${f(r.asphalt).padStart(6)} s     ${f(r.gravel).padStart(6)} s    ${f(r.sand).padStart(6)} s   crossed ${r.lavaCrossed}/3${r.lavaCrossed ? `, ${f(r.lava)} s` : ''}${r.lavaLowUsed ? ' in low range' : ''}; mean reach ${r.lavaReached.toFixed(0)} m   ${r.mossCrossed}/3`);
  }
});

test('acceleration and top speed follow the real figures', () => {
  for (const id of ids) {
    const r = figures(id);
    const c = cars[id];
    // The Plaid's 2.1 s needs a prepared strip and a rolling start; allow it to be slower.
    const slack = id === 'tesla' ? 0.35 : 0.15;
    assert.ok(Math.abs(r.t100 - c.zeroTo100s) <= c.zeroTo100s * slack, `${id} 0-100 ${r.t100.toFixed(2)} s, real ${c.zeroTo100s} s`);
    assert.ok(r.top <= c.topSpeedKmh + 2 && r.top >= c.topSpeedKmh * 0.96, `${id} top ${r.top.toFixed(0)} km/h, real ${c.topSpeedKmh}`);
    assert.ok(r.brake100 > 30 && r.brake100 < 50, `${id} brakes from 100 km/h in ${r.brake100.toFixed(1)} m`);
  }
});

test('the Tesla wins on asphalt, the Pajero on rough lava; the high cars cross it; every car gets through sand', () => {
  assert.equal(ids.reduce((a, b) => (figures(b).asphalt < figures(a).asphalt ? b : a)), 'tesla');
  // Lava: most fields crossed first, then the shortest time.
  const score = (id: CarId) => figures(id).lavaCrossed * 1000 - figures(id).lava;
  assert.equal(ids.reduce((a, b) => (score(b) > score(a) ? b : a)), 'pajero');
  assert.equal(figures('pajero').lavaCrossed, 3, 'the Pajero crosses every lava field');
  // Low cars may get stuck on rough lava (intended); the high ones get across most of the time.
  for (const id of ids) if (cars[id].clearanceMm >= 200) assert.ok(figures(id).lavaCrossed >= 2, `${id} crosses the lava`);
  for (const id of ids) assert.ok(Number.isFinite(figures(id).sand), `${id} gets through 200 m of sand`);
  // Every car can still potter across moss heath (half the land): no car is only a road car.
  for (const id of ids) assert.ok(figures(id).mossCrossed >= 2, `${id} crosses moss heath (${figures(id).mossCrossed}/3)`);
});

test('selector ratings follow the characters', async () => {
  const { carRatings } = await import('../src/cars/ratings.ts');
  const r = Object.fromEntries(ids.map((id) => [id, carRatings(cars[id])]));
  console.log('  ratings (speed/accel/handling/off-road): ' + ids.map((id) => `${id} ${r[id].speed}/${r[id].acceleration}/${r[id].handling}/${r[id].offroad}`).join(', '));
  const top = (k: 'speed' | 'acceleration' | 'handling' | 'offroad') => ids.reduce((a, b) => (r[b][k] > r[a][k] ? b : a));
  assert.equal(top('offroad'), 'pajero');
  assert.equal(top('acceleration'), 'tesla');
  assert.equal(top('handling'), 'tesla');
  for (const id of ids) for (const v of Object.values(r[id])) assert.ok(v >= 1 && v <= 10);
});
