/**
 * Streaming and rendering performance check: teleports the vehicle across the region, drives
 * at full throttle at each spot and reports frame-time percentiles, main-thread CPU time,
 * GPU time (WebGL timer queries), triangles and draw calls.
 *
 *   npm run dev, then:  npm run perf [-- --url http://localhost:5173/?region=reykjanes --width 1920 --height 1080]
 *
 * Note: headless browsers are vsync-capped at ~60 FPS, so look at GPU/CPU ms for headroom.
 */
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
// Skip the start menu and fix the quality preset (Auto would change it while measuring),
// unless the URL sets them.
const url = (() => {
  const u = new URL(opt('url', 'http://localhost:5173/'));
  if (!u.searchParams.has('menu')) u.searchParams.set('menu', '0');
  if (!u.searchParams.has('quality')) u.searchParams.set('quality', 'high');
  if (!u.searchParams.has('time')) u.searchParams.set('time', '16'); // repeatable light (the default follows the real clock)
  return u.href;
})();
const width = Number(opt('width', 1280));
const height = Number(opt('height', 720));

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
const page = await browser.newPage({ viewport: { width, height } });
const problems = [];
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && problems.push(m.text()));
page.on('pageerror', (e) => problems.push(e.message));

await page.goto(url);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 60000 });
await page.waitForTimeout(1500);
const gpu = await page.evaluate(() => (window.app.devLines(), window.app.gpu));
console.log(`GPU: ${gpu}  viewport ${width}x${height}`);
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

// Spots as fractions of the region extent (works for any region).
const spots = [[0.8, 0.8, 0], [0.15, 0.85, 1.5], [0.2, 0.15, 3], [0.85, 0.2, 4.5], [0.5, 0.5, 0.8]];
for (const [fx, fz, heading] of spots) {
  const t0 = Date.now();
  await page.evaluate(([fx, fz, heading]) => {
    const a = window.app;
    const [minX, minY, maxX, maxY] = a.terrain.index.manifest.grid.bounds;
    a.placeVehicle(a.geo.localX(minX + (maxX - minX) * fx), a.geo.localZ(maxY - (maxY - minY) * fz), heading);
  }, [fx, fz, heading]);
  await page.waitForTimeout(100);
  await page.waitForFunction(() => !window.app.paused && window.app.terrain.stats().queued === 0 && window.app.terrain.stats().loading === 0, null, { timeout: 30000, polling: 50 });
  const settled = Date.now() - t0;
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(5000);
  await page.keyboard.up('KeyW');
  const r = await page.evaluate(() => {
    const a = window.app;
    const ft = window.__ft.splice(0).sort((x, y) => x - y);
    const p = a.vehiclePos;
    return {
      p50: ft[Math.floor(ft.length * 0.5)],
      p99: ft[Math.floor(ft.length * 0.99)],
      max: ft[ft.length - 1],
      cpu: a.perf.cpuAverageMs,
      gpu: a.env.gpuTimer.ms,
      tris: a.perf.triangles / 1e6,
      draws: a.perf.drawCalls,
      tiles: a.terrain.stats().displayed,
      above: p.y - a.terrain.sampler.heightAt(p.x, p.z),
      kmh: a.vehicle.forwardSpeed * 3.6,
    };
  });
  const f = (v, d = 1) => (v === null || v === undefined ? 'n/a' : v.toFixed(d));
  console.log(
    `spot ${fx},${fz}: ready ${settled} ms | frame p50 ${f(r.p50)} p99 ${f(r.p99)} max ${f(r.max)} ms | CPU ${f(r.cpu, 2)} GPU ${f(r.gpu, 2)} ms | ${f(r.tris, 2)} M tris, ${r.draws} draws, ${r.tiles} tiles | chassis ${f(r.above, 2)} m above ground at ${f(r.kmh, 0)} km/h`,
  );
}
console.log(problems.length ? `problems:\n  ${problems.join('\n  ')}` : 'no console errors or warnings');
await browser.close();
