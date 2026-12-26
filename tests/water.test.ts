import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WaterModel } from '../src/vehicle/Water.ts';

test('water depth: dry land, a river, a bank and the sea', () => {
  // A river at 20 m over a bed 1.5 m lower along |z| < 10; its surface layer reaches the banks at
  // |z| < 20, which stand at 21 m. The sea below y = 0 for z > 5000, without a surface layer.
  const heightAt = (_x: number, z: number): number => (z > 5000 ? -3 : Math.abs(z) < 10 ? 18.5 : 21);
  const surfaceAt = (_x: number, z: number): number => (Math.abs(z) < 20 ? 20 : NaN);
  const water = new WaterModel(heightAt, surfaceAt, 0);
  assert.equal(water.depthAt(0, 100), 0, 'dry land');
  assert.ok(Math.abs(water.depthAt(0, 0) - 1.5) < 1e-9, 'river: the surface minus the bed');
  assert.equal(water.lastSea, 0, 'fresh water');
  assert.equal(water.depthAt(0, 15), 0, 'the surface under the bank is no water');
  assert.ok(Math.abs(water.depthAt(0, 6000) - 3) < 1e-9, 'sea: sea level minus the ground');
  assert.ok(Math.abs(water.lastSea - 3) < 1e-9, 'salt water');
});

test('water depth: nothing loaded counts as dry', () => {
  const water = new WaterModel(() => null, () => 5, 0);
  assert.equal(water.depthAt(0, 0), 0);
});
