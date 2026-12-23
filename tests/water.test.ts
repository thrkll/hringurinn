import assert from 'node:assert/strict';
import { test } from 'node:test';
import { config } from '../src/config.ts';
import { WaterModel } from '../src/vehicle/Water.ts';

const materials = ['none', 'water', 'moss'];
const WATER = 1;
const MOSS = 2;

test('water depth: dry land, a narrow river, a lake and the sea', () => {
  // A 20 m wide river along x = 0 (|z| < 10), a lake beyond x = 1000, sea below y = 0 for z > 5000.
  const ground = {
    materialAt: (x: number, z: number): number => (Math.abs(z) < 10 || x > 1000 ? WATER : MOSS),
  };
  const heightAt = (_x: number, z: number): number => (z > 5000 ? -3 : 20);
  const water = new WaterModel(ground, heightAt, 0, materials);
  const w = config.water;

  assert.equal(water.depthAt(0, 100), 0, 'dry moss');
  const river = water.depthAt(0, 0);
  assert.ok(river > 0.2 && river < 0.7, `river centre ${river.toFixed(2)} m: fordable by a high car`);
  assert.ok(water.depthAt(0, 8) < river, 'shallower near the bank');
  assert.ok(water.depthAt(3000, 300) >= 3 && water.depthAt(3000, 300) <= w.maxDepth, 'middle of a lake');
  assert.ok(Math.abs(water.depthAt(0, 6000) - 3) < 1e-9, 'sea: sea level minus the ground');
});

test('water depth: unknown land cover counts as dry', () => {
  const water = new WaterModel({ materialAt: () => -1 }, () => 10, 0, materials);
  assert.equal(water.depthAt(0, 0), 0);
  const none = new WaterModel({ materialAt: () => WATER }, () => 10, 0, ['none', 'moss']);
  assert.equal(none.depthAt(0, 0), 0, 'a region without a water class');
});
