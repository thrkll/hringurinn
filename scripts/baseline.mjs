/**
 * Fixed test route: the same drive and viewpoints every run, so performance and looks can be
 * compared before and after a change. Loads the game, measures load time and download size,
 * drives a fixed sequence (spawn + four fixed spots), and saves screenshots from fixed views.
 *
 *   npm run build && npx vite preview --port 4173   (production numbers), or npm run dev, then:
 *   node scripts/baseline.mjs [--url http://localhost:4173/] [--label before] [--car polo] [--headed]
 *
 * Writes test-results/route-<label>.json and test-results/route-<label>-*.png.
 * Headless browsers are vsync-capped at ~60 FPS: compare CPU and GPU ms for headroom.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const label = opt('label', 'run');
const car = opt('car', 'polo');
const url = (() => {
  const u = new URL(opt('url', 'http://localhost:4173/'));
  for (const [k, v] of [['menu', '0'], ['quality', opt('quality', 'high')], ['region', 'hengill'], ['mute', '1'], ['time', '16'], ['weather', 'clear']]) if (!u.searchParams.has(k)) u.searchParams.set(k, v);
  return u.href;
})();
const out = 'test-results';
mkdirSync(out, { recursive: true });

let browser;
for (const channel of ['msedge', 'chrome']) {
  try {
    browser = await chromium.launch({ channel, headless: !args.includes('--headed'), args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11'] });
    break;
  } catch {
    /* next */
  }
}
if (!browser) throw new Error('Neither Microsoft Edge nor Google Chrome could be launched');
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
// Choose the car before the page loads (the game reads it from saved settings).
await context.addInitScript((id) => {
  try {
    const key = 'hringurinn.settings.v1';
    const s = JSON.parse(localStorage.getItem(key) || '{}');
    s.car = id;
    localStorage.setItem(key, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}, car);
const page = await context.newPage();
const problems = [];
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && problems.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
let downloaded = 0;
let requests = 0;
page.on('requestfinished', async (r) => {
  try {
    const s = await r.sizes();
    downloaded += s.responseBodySize + s.responseHeadersSize;
    requests++;
  } catch {
    /* ignore */
  }
});
const cdp = await context.newCDPSession(page);
await cdp.send('Performance.enable');
const heapMB = async () => {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return metrics.find((m) => m.name === 'JSHeapUsedSize').value / 1048576;
};

const t0 = Date.now();
await page.goto(url);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
const loadSeconds = (Date.now() - t0) / 1000;
await page.waitForFunction(() => window.app.terrain.stats().queued === 0 && window.app.terrain.stats().loading === 0, null, { timeout: 60000, polling: 100 });
const settledSeconds = (Date.now() - t0) / 1000;
const initialDownloadMB = downloaded / 1048576;

await page.evaluate(() => {
  window.__ft = [];
  let last = performance.now();
  const f = (t) => {
    window.__ft.push(t - last);
    last = t;
    requestAnimationFrame(f);
  };
  requestAnimationFrame(f);
});

const sample = () =>
  page.evaluate(() => {
    const a = window.app;
    const ft = window.__ft.splice(0).sort((x, y) => x - y);
    const p = a.vehiclePos;
    const s = a.terrain.stats();
    return {
      frames: ft.length,
      p50: ft[Math.floor(ft.length * 0.5)],
      p95: ft[Math.floor(ft.length * 0.95)],
      p99: ft[Math.floor(ft.length * 0.99)],
      max: ft[ft.length - 1],
      fps: ft.length ? 1000 / (ft.reduce((x, y) => x + y, 0) / ft.length) : 0,
      cpu: a.perf.cpuAverageMs,
      gpu: a.env.gpuTimer.ms,
      tris: a.perf.triangles / 1e6,
      draws: a.perf.drawCalls,
      tiles: s.displayed,
      gpuMB: s.gpuBytes / 1048576,
      cacheMB: s.cachedBytes / 1048576,
      above: p.y - (a.terrain.sampler.heightAt(p.x, p.z) ?? NaN),
      kmh: a.vehicle.forwardSpeed * 3.6,
    };
  });

// Fixed route: spots as fractions of the region (x east, z south) and headings (radians).
// The first leg starts at the spawn point.
const legs = [
  { name: 'spawn', spot: null, seconds: 20, weave: true },
  { name: 'ne', spot: [0.8, 0.8, 0], seconds: 8 },
  { name: 'sw', spot: [0.15, 0.85, 1.5], seconds: 8 },
  { name: 'nw', spot: [0.2, 0.15, 3], seconds: 8 },
  { name: 'centre', spot: [0.5, 0.5, 0.8], seconds: 8 },
];
const results = [];
for (const [i, leg] of legs.entries()) {
  if (leg.spot) {
    await page.evaluate(([fx, fz, heading]) => {
      const a = window.app;
      const [minX, minY, maxX, maxY] = a.terrain.index.manifest.grid.bounds;
      a.placeVehicle(a.geo.localX(minX + (maxX - minX) * fx), a.geo.localZ(maxY - (maxY - minY) * fz), heading);
    }, leg.spot);
    await page.waitForTimeout(100);
    await page.waitForFunction(() => !window.app.paused && window.app.terrain.stats().queued === 0 && window.app.terrain.stats().loading === 0, null, { timeout: 30000, polling: 50 });
  }
  // Fixed viewpoint: the car settled, chase camera behind it.
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${out}/route-${label}-${i}-${leg.name}.png` });
  await page.evaluate(() => window.__ft.splice(0));
  await page.keyboard.down('KeyW');
  for (let t = 0; t < leg.seconds; t++) {
    const key = leg.weave ? (t % 6 < 2 ? 'KeyA' : t % 6 >= 4 ? 'KeyD' : null) : null;
    if (key) await page.keyboard.down(key);
    await page.waitForTimeout(1000);
    if (key) await page.keyboard.up(key);
  }
  await page.keyboard.up('KeyW');
  const r = await sample();
  r.leg = leg.name;
  r.heapMB = await heapMB();
  results.push(r);
}

const f = (v, d = 1) => (v === null || v === undefined || Number.isNaN(v) ? 'n/a' : v.toFixed(d));
const summary = {
  label,
  car,
  url,
  when: new Date().toISOString(),
  gpuName: await page.evaluate(() => (window.app.devLines(), window.app.gpu)),
  loadSeconds,
  settledSeconds,
  initialDownloadMB,
  totalDownloadMB: downloaded / 1048576,
  requests,
  avg: {
    fps: results.reduce((s, r) => s + r.fps, 0) / results.length,
    p50: results.reduce((s, r) => s + r.p50, 0) / results.length,
    p99: Math.max(...results.map((r) => r.p99)),
    cpu: results.reduce((s, r) => s + r.cpu, 0) / results.length,
    gpu: results.every((r) => r.gpu !== null) ? results.reduce((s, r) => s + r.gpu, 0) / results.length : null,
    drawsMax: Math.max(...results.map((r) => r.draws)),
    trisMaxM: Math.max(...results.map((r) => r.tris)),
    heapMBMax: Math.max(...results.map((r) => r.heapMB)),
    gpuMBMax: Math.max(...results.map((r) => r.gpuMB)),
  },
  legs: results,
  problems,
};
writeFileSync(`${out}/route-${label}.json`, JSON.stringify(summary, null, 2));
console.log(`route "${label}" (${car}) on ${summary.gpuName}`);
console.log(`load ${f(loadSeconds)} s to driving, ${f(settledSeconds)} s settled; download ${f(initialDownloadMB, 2)} MB initial, ${f(summary.totalDownloadMB, 2)} MB total (${requests} requests)`);
for (const r of results)
  console.log(`  ${r.leg.padEnd(7)} fps ${f(r.fps)} | frame p50 ${f(r.p50)} p95 ${f(r.p95)} p99 ${f(r.p99)} max ${f(r.max)} ms | CPU ${f(r.cpu, 2)} GPU ${f(r.gpu, 2)} ms | ${f(r.tris, 2)} M tris ${r.draws} draws ${r.tiles} tiles | heap ${f(r.heapMB, 0)} MB, terrain GPU ${f(r.gpuMB, 0)} MB | ${f(r.kmh, 0)} km/h, chassis ${f(r.above, 2)} m above ground`);
const a = summary.avg;
console.log(`  average fps ${f(a.fps)} | p50 ${f(a.p50)} ms, worst p99 ${f(a.p99)} ms | CPU ${f(a.cpu, 2)} GPU ${f(a.gpu, 2)} ms | max ${a.drawsMax} draws, ${f(a.trisMaxM, 2)} M tris | heap ≤ ${f(a.heapMBMax, 0)} MB`);
console.log(problems.length ? `problems:\n  ${problems.join('\n  ')}` : 'no console errors or warnings');
await browser.close();
