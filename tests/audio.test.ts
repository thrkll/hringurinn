/** Virtual gearbox behind the engine sound. Run with: npm test */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.ts';
import { Gearbox } from '../src/audio/Gearbox.ts';

const e = config.audio.engine;

function settle(g: Gearbox, kmh: number, throttle = 1): number {
  for (let i = 0; i < 100; i++) g.update(kmh / 3.6, throttle, 0.05);
  return g.rpm;
}

test('idles at standstill and revs with throttle while pulling away', () => {
  const g = new Gearbox();
  assert.ok(Math.abs(settle(g, 0, 0) - e.idleRpm) < 1);
  assert.ok(settle(g, 0, 1) > e.idleRpm + 0.9 * e.launchRpm);
});

test('shifts up through the gears with rising speed and stays below the redline', () => {
  const g = new Gearbox();
  let gear = 1;
  for (let kmh = 0; kmh <= 230; kmh += 2) {
    const rpm = settle(g, kmh);
    assert.ok(g.gear >= gear, `no downshift while accelerating (${kmh} km/h)`);
    assert.ok(rpm <= e.redlineRpm + 1 && rpm >= e.idleRpm - 1);
    gear = g.gear;
  }
  assert.equal(gear, e.gearTopKmh.length);
});

test('hysteresis: no gear hunting around a shift point', () => {
  const g = new Gearbox();
  settle(g, 0);
  for (let kmh = 0; kmh <= 60; kmh += 1) settle(g, kmh);
  const gear = g.gear;
  const shift = e.gearTopKmh[gear - 2] * e.upshift; // speed of the last upshift
  settle(g, shift - 2);
  assert.equal(g.gear, gear);
});

test('reverse gear', () => {
  const g = new Gearbox();
  settle(g, -15, 1);
  assert.equal(g.gear, -1);
  assert.ok(g.rpm > e.idleRpm && g.firingHz > 0);
});
