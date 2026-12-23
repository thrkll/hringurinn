/**
 * Fixed viewpoints for comparing the look of the ground before and after a change: one spot per
 * land-cover type in the Hengill region, each shot from the chase camera and from a low camera
 * beside the car. Same spots, headings and cameras on every run.
 *
 *   node scripts/views.mjs --label before [--url http://localhost:5173/] [--quality high]
 *
 * Writes test-results/views-<label>-<spot>-{chase,low}.png and prints console problems.
 */
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const label = opt('label', 'run');
const url = new URL(opt('url', 'http://localhost:5173/'));
for (const [k, v] of [['menu', '0'], ['quality', opt('quality', 'high')], ['region', 'hengill'], ['mute', '1']]) if (!url.searchParams.has(k)) url.searchParams.set(k, v);
// [name, fraction east, fraction south, heading]: spots inside solid patches of one land-cover class.
const spots = [
  ['moss', 0.619, 0.02, 0.6],
  ['lava', 0.178, 0.805, 2.2],
  ['rock', 0.461, 0.313, 1.0],
  ['woodland', 0.592, 0.033, 4.0],
  ['heath', 0.316, 0.441, 5.2],
  ['gravel', 0.652, 0.295, 3.3],
];
const only = opt('spots', '');
mkdirSync('test-results', { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && console.log(`${m.type()}: ${m.text().slice(0, 300)}`));
page.on('pageerror', (e) => console.log(`pageerror: ${e.message}`));
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
const settled = () => page.waitForFunction(() => !window.app.paused && window.app.terrain.stats().queued === 0 && window.app.terrain.stats().loading === 0, null, { timeout: 60000, polling: 50 });
for (const [name, fx, fz, heading] of spots) {
  if (only && !only.split(',').includes(name)) continue;
  await page.evaluate(([fx, fz, heading]) => {
    const a = window.app;
    const [minX, minY, maxX, maxY] = a.terrain.index.manifest.grid.bounds;
    a.placeVehicle(a.geo.localX(minX + (maxX - minX) * fx), a.geo.localZ(maxY - (maxY - minY) * fz), heading);
  }, [fx, fz, heading]);
  await page.waitForTimeout(150);
  await settled();
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `test-results/views-${label}-${name}-chase.png` });
  // Low camera: 1.6 m above the ground, 7 m to the right of the car, looking ahead and down.
  await page.evaluate(() => {
    const a = window.app;
    a.__chaseUpdate ??= a.chase.update;
    a.chase.update = () => {};
    const r = a.view.root, cam = a.env.camera;
    r.updateMatrixWorld(true);
    const e = r.matrixWorld.elements; // x axis = car's left, z axis = forward
    const x = r.position.x - e[0] * 7, z = r.position.z - e[2] * 7;
    cam.position.set(x, (a.terrain.sampler.heightAt(x, z) ?? r.position.y) + 1.6, z);
    const tx = x + e[8] * 14, tz = z + e[10] * 14;
    cam.lookAt(tx, (a.terrain.sampler.heightAt(tx, tz) ?? r.position.y) + 0.2, tz);
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `test-results/views-${label}-${name}-low.png` });
  await page.evaluate(() => (window.app.chase.update = window.app.__chaseUpdate));
}
await browser.close();
