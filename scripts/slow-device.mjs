/**
 * A slow-device check with the production build served (npx vite preview --port 4173):
 *   node scripts/slow-device.mjs [--url http://localhost:4173/] [--cpu 4] [--net slow]
 * Throttles the CPU (Chrome DevTools: rate × slower) and optionally the network (~10 Mbit/s,
 * 60 ms), then measures load time, the quality Auto picks, frame times and CPU ms while driving
 * the Ring Road for 20 s. GPU throttling is not possible this way: see the GPU ms for headroom.
 */
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const url = new URL(opt('url', 'http://localhost:4173/'));
for (const [k, v] of [['menu', '0'], ['region', 'hengill'], ['mute', '1'], ['time', '16']]) url.searchParams.set(k, v);
const rate = Number(opt('cpu', '4'));
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
const cdp = await page.context().newCDPSession(page);
await cdp.send('Emulation.setCPUThrottlingRate', { rate });
if (opt('net', '') === 'slow') {
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 60, downloadThroughput: 10e6 / 8, uploadThroughput: 2e6 / 8 });
}
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
const t0 = Date.now();
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 180000 });
const load = (Date.now() - t0) / 1000;
await page.waitForTimeout(3000);
await page.evaluate(() => {
  window.__frames = [];
  let last = performance.now();
  const tick = (t) => { window.__frames.push(t - last); last = t; if (window.__frames.length < 100000) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
await page.keyboard.down('KeyW');
const cpu = [];
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(1000);
  cpu.push(await page.evaluate(() => window.app.perf.cpuAverageMs));
}
await page.keyboard.up('KeyW');
const r = await page.evaluate(() => {
  const f = window.__frames.slice(5).sort((a, b) => a - b);
  const q = (p) => f[Math.min(f.length - 1, Math.floor(p * f.length))];
  const a = window.app;
  return { frames: f.length, fps: 1000 / (f.reduce((s, x) => s + x, 0) / f.length), p50: q(0.5), p95: q(0.95), p99: q(0.99), max: f[f.length - 1],
    quality: a.settings.values.quality, level: a.settings.values.autoLevel, kmh: a.vehicle.forwardSpeed * 3.6, road: a.surfaces.roadName, paused: a.paused };
});
console.log(`CPU ×${rate}${opt('net', '') ? ' + slow network' : ''}: driving after ${load.toFixed(1)} s; ${r.fps.toFixed(1)} FPS, frame p50 ${r.p50.toFixed(1)} p95 ${r.p95.toFixed(1)} p99 ${r.p99.toFixed(1)} max ${r.max.toFixed(0)} ms; main-thread CPU ${(cpu.reduce((s, x) => s + x, 0) / cpu.length).toFixed(1)} ms per frame; auto level ${r.level}; ${r.kmh.toFixed(0)} km/h on ${r.road || 'off-road'}`);
console.log('console:', problems.length ? problems : 'clean');
await browser.close();
