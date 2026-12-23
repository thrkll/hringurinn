/**
 * Browser check for the live radio stations (src/audio/Radio.ts), with the dev server running:
 *   node scripts/radio-check.mjs [--url http://localhost:5173/] [--offline]
 * Tunes every station in turn (R) and checks that its audio starts and keeps playing
 * (currentTime advances). Needs internet access; stations that are down are reported, not hidden.
 * --offline blocks every stream and checks that each station gives one calm notice and no errors.
 */
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const url = new URL(opt('url', 'http://localhost:5173/'));
url.searchParams.set('menu', '0');
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11', '--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
const offline = args.includes('--offline');
const problems = [];
if (offline) await page.route(/akamaized\.net|icecast\.visir\.is/, (r) => r.abort());
const messages = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && problems.push(m.text()));
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
await page.keyboard.press('KeyN'); // a key press unlocks audio
await page.keyboard.press('KeyN');
await page.waitForFunction(() => window.app.audio.radio, null, { timeout: 10000 });
await page.evaluate(() => {
  window.__notes = [];
  const hud = window.app.hud, notice = hud.notice.bind(hud);
  hud.notice = (text, s) => { window.__notes.push(text); notice(text, s); };
});
const count = await page.evaluate(() => window.app.audio.radio.stationCount);
const results = [];
for (let i = 0; i < count; i++) {
  await page.evaluate((i) => { const r = window.app.audio.radio; while (r.station !== i) r.next(); }, i);
  const name = await page.evaluate(() => window.app.audio.radio.name(window.app.audio.radio.station));
  if (i === 0) { results.push([name, 'built-in']); continue; }
  if (offline) {
    await page.waitForTimeout(3000);
    const notes = await page.evaluate(() => window.__notes.splice(0).filter((t) => t.includes('not available')));
    results.push([name, notes.length === 1 ? 'one offline notice' : `NO NOTICE (${notes.length} notices)`]);
    continue;
  }
  let ok = false, t0 = null, t = 0;
  for (let k = 0; k < 30 && !ok; k++) {
    await page.waitForTimeout(500);
    t = await page.evaluate(() => window.app.audio.radio.element?.currentTime ?? 0);
    if (t0 === null && t > 0) t0 = t;
    ok = t0 !== null && t - t0 > 1.5;
  }
  results.push([name, ok ? `playing (${t.toFixed(1)} s)` : 'NOT PLAYING']);
}
await page.screenshot({ path: `test-results/radio-check${offline ? '-offline' : ''}.png` });
await page.evaluate(() => window.app.audio.radio.off());
for (const [n, r] of results) console.log(`${n.padEnd(16)} ${r}`);
console.log('console:', problems.length ? problems : 'clean');
await browser.close();
if (results.some(([, r]) => r === 'NOT PLAYING' || r.startsWith('NO NOTICE'))) process.exit(1);
