/**
 * Browser smoke test: loads the app, waits for the vehicle, drives for a while and reports
 * terrain/vehicle consistency and performance figures. Saves screenshots to test-results/.
 *
 *   npm run dev            (in another terminal), then
 *   npm run smoke [-- --url http://localhost:5173/ --headed --seconds 20]
 *
 * Uses an installed Microsoft Edge or Google Chrome via playwright-core (no browser download).
 */
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
// Skip the start menu and fix the quality preset (Auto would change it while measuring),
// unless the URL sets them.
const url = (() => {
  const u = new URL(opt('url', 'http://localhost:5173/'));
  if (!u.searchParams.has('menu')) u.searchParams.set('menu', '0');
  if (!u.searchParams.has('quality')) u.searchParams.set('quality', 'high');
  if (!u.searchParams.has('time')) u.searchParams.set('time', '16'); // repeatable light (the default follows the real clock)
  return u.href;
})();
const seconds = Number(opt('seconds', 16));
const headed = args.includes('--headed');
const out = 'test-results';
mkdirSync(out, { recursive: true });

async function launch() {
  const gpuArgs = ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11', '--enable-unsafe-swiftshader'];
  for (const channel of ['msedge', 'chrome']) {
    try {
      return await chromium.launch({ channel, headless: !headed, args: gpuArgs });
    } catch {
      /* try the next browser */
    }
  }
  throw new Error('Neither Microsoft Edge nor Google Chrome could be launched');
}

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const problems = [];
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && problems.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

const t0 = Date.now();
await page.goto(url);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 60000 });
const loadSeconds = (Date.now() - t0) / 1000;
await page.keyboard.press('F3');
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/01-spawn.png` });

const sample = () =>
  page.evaluate(() => {
    const a = window.app;
    const p = a.vehiclePos;
    const ground = a.terrain.sampler.heightAt(p.x, p.z);
    return {
      x: p.x,
      y: p.y,
      z: p.z,
      ground,
      aboveGround: ground === null ? null : p.y - ground,
      kmh: a.vehicle.forwardSpeed * 3.6,
      fps: a.perf.fps,
      ms: a.perf.averageMs,
      worstMs: a.perf.worstMs,
      draws: a.perf.drawCalls,
      tris: a.perf.triangles,
      paused: a.paused,
      stats: a.terrain.stats(),
      colliders: a.physics.colliderCount,
    };
  });

const start = await sample();
const samples = [];
await page.keyboard.down('KeyW');
for (let t = 0; t < seconds; t++) {
  // Weave left and right to cover varied terrain.
  const key = t % 6 < 2 ? 'KeyA' : t % 6 >= 4 ? 'KeyD' : null;
  if (key) await page.keyboard.down(key);
  await page.waitForTimeout(1000);
  if (key) await page.keyboard.up(key);
  samples.push(await sample());
  if (t === Math.floor(seconds / 2)) await page.screenshot({ path: `${out}/02-driving.png` });
}
await page.keyboard.up('KeyW');
const end = await sample();
await page.screenshot({ path: `${out}/03-end.png` });
const devText = await page.locator('#dev').textContent();

const heights = samples.map((s) => s.aboveGround).filter((h) => h !== null);
const report = {
  url,
  loadSeconds,
  distanceDriven: Math.hypot(end.x - start.x, end.z - start.z),
  maxKmh: Math.max(...samples.map((s) => s.kmh)),
  chassisAboveGround: { min: Math.min(...heights), max: Math.max(...heights) },
  pausedSamples: samples.filter((s) => s.paused).length,
  fps: { min: Math.min(...samples.map((s) => s.fps)), last: end.fps },
  worstFrameMs: Math.max(...samples.map((s) => s.worstMs)),
  drawCalls: Math.max(...samples.map((s) => s.draws)),
  trianglesM: Math.max(...samples.map((s) => s.tris)) / 1e6,
  end: { stats: end.stats, colliders: end.colliders },
  problems,
};
console.log(devText);
console.log(JSON.stringify(report, null, 2));
await browser.close();
if (problems.some((p) => p.startsWith('pageerror') || p.startsWith('error'))) process.exitCode = 1;
