import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sunDirection } from '../src/render/SkyController.ts';

test('sun path at 64° N on midsummer: high in the south at noon, just below the north horizon at midnight', () => {
  const d = { x: 0, y: 0, z: 0 };
  const noon = sunDirection(12, 64, 172, d);
  assert.ok(Math.abs(noon - 49.4) < 0.5, `noon elevation ${noon.toFixed(1)}°`);
  assert.ok(d.z > 0.6 && Math.abs(d.x) < 1e-6, 'due south (+z)');
  const midnight = sunDirection(0, 64, 172, d);
  assert.ok(midnight < 0 && midnight > -4, `midnight elevation ${midnight.toFixed(1)}°`);
  assert.ok(d.z < 0, 'due north (-z)');
  const evening = sunDirection(18, 64, 172, d);
  assert.ok(evening > 15 && evening < 25 && d.x < 0, `evening: ${evening.toFixed(1)}° in the west`);
});
