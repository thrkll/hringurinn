/** Vehicle behaviour on flat ground and a slope (Rapier in Node). Run with: npm test */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import RAPIER from '@dimforge/rapier3d-compat';
import { cars, config } from '../src/config.ts';
import { VehiclePhysics, type DriveInput } from '../src/vehicle/VehiclePhysics.ts';

await RAPIER.init();
const dt = config.physics.timestep;

function setup(slopeDeg = 0) {
  const world = new RAPIER.World({ x: 0, y: config.physics.gravity, z: 0 });
  world.timestep = dt;
  const n = 64;
  const size = 6000; // room for the top-speed run (~2 km)
  const h = new Float32Array((n + 1) * (n + 1));
  // Height rises towards -z (north) for a positive slope.
  for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) h[j + i * (n + 1)] = (-(j / n - 0.5) * size) * Math.tan((slopeDeg * Math.PI) / 180);
  world.createCollider(RAPIER.ColliderDesc.heightfield(n, n, h, { x: size, y: 1, z: size }).setFriction(0.9));
  const car = new VehiclePhysics(RAPIER, world);
  car.placeAt(0, 2 + 0, 0, 0); // facing north (-z)
  return { world, car };
}

function run(world: RAPIER.World, car: VehiclePhysics, input: DriveInput, seconds: number) {
  for (let t = 0; t < seconds; t += dt) {
    car.update(input, dt);
    world.step();
  }
}

const idle: DriveInput = { throttle: 0, brake: 0, steer: 0, handbrake: false };

test('settles on its suspension, accelerates forward, reaches but does not exceed max speed', () => {
  const { world, car } = setup();
  run(world, car, idle, 2);
  const y = car.body.translation().y;
  assert.ok(y > 0.3 && y < 1.6, `rest height ${y}`);
  run(world, car, { ...idle, throttle: 1 }, 4);
  const p = car.body.translation();
  const kmh4 = car.forwardSpeed * 3.6;
  console.log(`  after 4 s full throttle: ${kmh4.toFixed(1)} km/h, moved z=${p.z.toFixed(1)} m`);
  assert.ok(p.z < -20, 'moves north (-z)');
  assert.ok(kmh4 > 40, 'accelerates briskly');
  run(world, car, { ...idle, throttle: 1 }, 36);
  const top = car.forwardSpeed * 3.6;
  console.log(`  top speed: ${top.toFixed(1)} km/h`);
  assert.ok(top <= cars.polo.topSpeedKmh + 3 && top > cars.polo.topSpeedKmh - 15, `top speed ${top}`);
  assert.ok(Math.abs(car.heading) < 0.05, `drives straight, heading ${car.heading}`);
});

test('brakes to a stop, then reverses', () => {
  const { world, car } = setup();
  run(world, car, idle, 1);
  run(world, car, { ...idle, throttle: 1 }, 5);
  const v0 = car.forwardSpeed;
  let t = 0;
  while (car.forwardSpeed > 0.5 && t < 15) {
    run(world, car, { ...idle, brake: 1 }, 0.1);
    t += 0.1;
  }
  console.log(`  braking from ${(v0 * 3.6).toFixed(0)} km/h took ${t.toFixed(1)} s`);
  assert.ok(t < 6, 'stops within 6 s');
  run(world, car, { ...idle, brake: 1 }, 4);
  assert.ok(car.forwardSpeed < -2, `reverses (${car.forwardSpeed})`);
});

test('steering left turns anticlockwise (heading decreases) without rolling over', () => {
  const { world, car } = setup();
  run(world, car, idle, 1);
  run(world, car, { ...idle, throttle: 1 }, 3);
  run(world, car, { ...idle, throttle: 0.6, steer: 1 }, 1.5);
  console.log(`  heading after left turn: ${((car.heading * 180) / Math.PI).toFixed(0)}°`);
  assert.ok(car.heading < -0.3, `heading ${car.heading}`);
  run(world, car, { ...idle, throttle: 0.8, steer: 1 }, 6);
  const q = car.body.rotation();
  const upY = 1 - 2 * (q.x * q.x + q.z * q.z);
  assert.ok(upY > 0.7, `stays upright (up.y=${upY.toFixed(2)})`);
});

test('holds still on and climbs a 20° slope', () => {
  const { world, car } = setup(20);
  run(world, car, idle, 3);
  assert.ok(Math.abs(car.forwardSpeed) < 0.5, `rolls away while idle (${car.forwardSpeed} m/s)`);
  const y0 = car.body.translation().y;
  run(world, car, { ...idle, throttle: 1 }, 6);
  const climbed = car.body.translation().y - y0;
  console.log(`  climbed ${climbed.toFixed(1)} m in 6 s on 20°`);
  assert.ok(climbed > 6); // the Polo is front-wheel drive: less traction uphill
});

test('rough, slippery surfaces slow the car down and lengthen braking', () => {
  const drive = (grip: number, resist: number) => {
    const { world, car } = setup();
    for (let i = 0; i < car.wheelCount; i++) car.setWheelSurface(i, grip, resist, config.surfaces.resistSpeed);
    run(world, car, idle, 1);
    run(world, car, { ...idle, throttle: 1 }, 4);
    const kmh = car.forwardSpeed * 3.6;
    let t = 0;
    while (car.forwardSpeed > 0.5 && t < 15) {
      run(world, car, { ...idle, brake: 1 }, 0.1);
      t += 0.1;
    }
    let contact = 0;
    const p = { x: 0, y: 0, z: 0 };
    for (let i = 0; i < car.wheelCount; i++) if (car.wheelContact(i, p) && Math.abs(p.y - car.body.translation().y) < 2) contact++;
    return { kmh, brake: t, contact };
  };
  const paved = drive(1, 0);
  const sand = drive(config.surfaces.table.sand.grip, config.surfaces.table.sand.resist);
  const ice = drive(config.surfaces.table.glacier.grip, 0);
  console.log(`  4 s: paved ${paved.kmh.toFixed(0)} km/h, sand ${sand.kmh.toFixed(0)} km/h; braking: paved ${(paved.kmh / paved.brake).toFixed(0)} km/h/s, glacier ${(ice.kmh / ice.brake).toFixed(0)} km/h/s`);
  assert.equal(paved.contact, 4, 'wheel contact points under the car');
  assert.ok(sand.kmh < paved.kmh - 10, 'sand is slower');
  assert.ok(sand.kmh > 8, 'but still drivable (in a front-wheel-drive Polo)');
  assert.ok(ice.kmh / ice.brake < (paved.kmh / paved.brake) / 1.3, 'low grip brakes more gently');
});

test('in the air, steering turns the car a little about the vertical; on the ground it does not spin it', () => {
  const turn = (steer: number) => {
    const { world, car } = setup();
    run(world, car, idle, 1.5); // settled on the ground
    const ground0 = car.heading;
    run(world, car, { ...idle, steer }, 0.5); // standing still: steering alone must not turn it
    const groundTurn = car.heading - ground0;
    car.jump(14); // about 2.9 s in the air
    const h0 = car.heading;
    run(world, car, { ...idle, steer }, 1.5);
    assert.ok(car.airTime > 1, `airborne ${car.airTime.toFixed(2)} s`);
    return { air: ((car.heading - h0) * 180) / Math.PI, ground: (groundTurn * 180) / Math.PI };
  };
  const none = turn(0), left = turn(1), right = turn(-1);
  assert.ok(Math.abs(none.air) < 1, `no input: ${none.air.toFixed(1)}°`);
  assert.ok(left.air < -20 && left.air > -60, `left (A): ${left.air.toFixed(1)}° (heading clockwise from north)`);
  assert.ok(right.air > 20 && right.air < 60, `right (D): ${right.air.toFixed(1)}°`);
  assert.ok(Math.abs(left.ground) < 1, `on the ground at rest: ${left.ground.toFixed(1)}°`);
});

test('on its roof, the arrow keys roll it (A/D) or tip it (W/S) back onto its wheels', () => {
  const upAfter = (input: DriveInput) => {
    const { world, car } = setup();
    // Upside down: half a turn about the forward axis.
    car.body.setRotation({ x: 0, y: 0, z: 1, w: 0 }, true);
    run(world, car, idle, 2);
    const lying = car.overturned;
    run(world, car, input, 3);
    run(world, car, idle, 2);
    const q = car.body.rotation();
    return { lying, up: 1 - 2 * (q.x * q.x + q.z * q.z) };
  };
  const still = upAfter(idle);
  assert.ok(still.lying > 1, `counts as overturned (${still.lying.toFixed(2)} s)`);
  assert.ok(still.up < -0.8, `stays on its roof without input (up.y=${still.up.toFixed(2)})`);
  for (const [name, input] of [['left', { ...idle, steer: 1 }], ['right', { ...idle, steer: -1 }], ['forward', { ...idle, throttle: 1 }], ['back', { ...idle, brake: 1 }]] as const) {
    const r = upAfter(input);
    assert.ok(r.up > 0.9, `${name}: back on its wheels (up.y=${r.up.toFixed(2)})`);
  }
});
