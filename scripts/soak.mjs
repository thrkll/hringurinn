/**
 * Long drive for memory leaks, with the dev server or a preview running:
 *   node scripts/soak.mjs [--url http://localhost:4173/] [--minutes 12]
 * Drives at full throttle and teleports to a new spot of the region every 20 s (so tiles, roads,
 * buildings, rocks and places stream in and out), switching car every minute, and samples the
 * JS heap, terrain GPU memory, geometries/textures and draw calls. A leak shows as steady growth.
 * Writes test-results/soak.json.
 */
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const url = new URL(opt('url', 'http://localhost:4173/'));
for (const [k, v] of [['menu', '0'], ['region', 'hengill'], ['mute', '1'], ['time', '16'], ['quality', 'high']]) url.searchParams.set(k, v);
const minutes = Number(opt('minutes', '12'));
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11', '--enable-precise-memory-info', '--js-flags=--expose-gc'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => (m.type() === 'error') && problems.push(m.text()));
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
const cars = ['polo', 'suzuki', 'volvo', 'duster', 'tesla', 'pajero'];
const samples = [];
const t0 = Date.now();
let k = 0;
await page.keyboard.down('KeyW');
while (Date.now() - t0 < minutes * 60000) {
  // A pseudo-random spot inside the region, 1 km from the edges.
  const fx = 0.05 + 0.9 * ((k * 0.6180339) % 1), fz = 0.05 + 0.9 * ((k * 0.7548776 + 0.3) % 1);
  await page.evaluate(([fx, fz, car]) => {
    const a = window.app, [x0, y0, x1, y1] = a.terrain.index.manifest.grid.bounds;
    if (car) a.switchCar(car);
    a.placeVehicle(a.geo.localX(x0 + (x1 - x0) * fx), a.geo.localZ(y1 - (y1 - y0) * fz), (fx * 7) % 6.28);
  }, [fx, fz, k % 3 === 0 ? cars[(k / 3) % cars.length] : null]);
  await page.waitForTimeout(20000);
  k++;
  const s = await page.evaluate(() => {
    globalThis.gc?.();
    const a = window.app, info = a.env.renderer.info;
    return {
      heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1e6 : -1,
      geometries: info.memory.geometries, textures: info.memory.textures, draws: a.perf.drawCalls,
      tiles: a.terrain.stats().displayed, fps: a.perf.fps,
    };
  });
  s.minute = (Date.now() - t0) / 60000;
  samples.push(s);
  console.log(`${s.minute.toFixed(1)} min  heap ${s.heapMB.toFixed(1)} MB  geometries ${s.geometries}  textures ${s.textures}  draws ${s.draws}  tiles ${s.tiles}  fps ${s.fps?.toFixed(0)}`);
}
await page.keyboard.up('KeyW');
writeFileSync('test-results/soak.json', JSON.stringify({ minutes, samples, problems }, null, 1));
const half = Math.floor(samples.length / 2);
const avg = (a, key) => a.reduce((t, s) => t + s[key], 0) / a.length;
console.log(`heap first half ${avg(samples.slice(0, half), 'heapMB').toFixed(1)} MB, second half ${avg(samples.slice(half), 'heapMB').toFixed(1)} MB; geometries ${avg(samples.slice(0, half), 'geometries').toFixed(0)} → ${avg(samples.slice(half), 'geometries').toFixed(0)}`);
console.log('console:', problems.length ? problems : 'clean');
await browser.close();
