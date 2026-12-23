import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearSky, sunDirection } from '../src/render/SkyController.ts';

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

test('winter day (config.sky.seasons.winter): a low sun all day, about 9½ hours above the horizon', async () => {
  const { config } = await import('../src/config.ts');
  const d = { x: 0, y: 0, z: 0 };
  const day = config.sky.seasons.winter.dayOfYear;
  const noon = sunDirection(12, 64, day, d);
  assert.ok(noon > 8 && noon < 16, `winter noon elevation ${noon.toFixed(1)}°`);
  let hours = 0;
  for (let h = 0; h < 24; h += 0.25) if (sunDirection(h, 64, day, d) > 0) hours += 0.25;
  assert.ok(hours > 8 && hours < 11, `${hours} h of daylight`);
});

test('clear-sky light: the direct share grows with the sun, nothing below the horizon', () => {
  assert.deepEqual(clearSky(-2), { direct: 0, diffuse: 0 });
  const ratios = [3, 10, 25, 45].map((e) => { const c = clearSky(e); return c.direct / c.diffuse; });
  for (let i = 1; i < ratios.length; i++) assert.ok(ratios[i] >= ratios[i - 1] - 1e-9, `ratio ${ratios.map((r) => r.toFixed(2))}`);
  const noon = clearSky(45);
  assert.ok(noon.direct + noon.diffuse > 600 && noon.direct + noon.diffuse < 900, 'about 700 W/m² at 45°');
});

test('terrain sun shadow: a ridge shades the ground on its far side from the sun only', async () => {
  const { SunShadow } = await import('../src/render/SunShadow.ts');
  const THREE = await import('three');
  // An east-west ridge 300 m high along z = 0; the sun in the south (+z), 10° high.
  const ridge = (_x: number, z: number) => Math.max(0, 300 - Math.abs(z) * 1.5);
  const s = new SunShadow(ridge);
  const e = 10 * Math.PI / 180;
  s.setSun(new THREE.Vector3(0, Math.sin(e), Math.cos(e)));
  for (let k = 0; k < 1000 && s.rect.w === 0; k++) s.update(0.016, 0, 0);
  assert.equal(s.rect.w, 1, 'swept');
  assert.equal(s.shadowAt(0, 1000), 1, 'south side, facing the sun: lit');
  assert.equal(s.shadowAt(0, -400), 0, 'north, just behind the ridge: shade');
  // The shadow of a 300 m ridge at 10° reaches about 300 / tan 10° ≈ 1.7 km (a little less on the
  // 40 m grid, which samples the crest 20 m off the top).
  assert.equal(s.shadowAt(0, -1200), 0, 'still shade at 1.2 km');
  assert.equal(s.shadowAt(0, -2400), 1, 'lit again beyond the shadow');
  assert.equal(s.shadowAt(50_000, 0), 1, 'outside the grid: lit');
});
