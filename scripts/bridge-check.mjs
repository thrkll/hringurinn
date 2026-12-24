/**
 * Browser check for bridges (src/terrain/bridges.ts, src/physics/BridgeColliders.ts), with the
 * dev server running:
 *   node scripts/bridge-check.mjs [--url http://localhost:5173/] [--region sw]
 *        [--bridges "Ölfusá,Þjórsá,Stóra-Laxá,Kringlumýrarbraut"]
 *
 * For each named bridge (the longest of that name in the region's road files; an exact name
 * first) it drives the car across from 70 m before the span: mid-span the car must ride on the
 * deck (not fall to the carved ground or the river) and must not drown, and it must come off the
 * far end. Screenshots: test-results/bridge-<name>-{deck,side}.png. Exits with code 1 if a
 * check fails.
 */
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const region = opt('region', 'sw');
const url = new URL(opt('url', 'http://localhost:5173/'));
for (const [k, v] of [['menu', '0'], ['region', region], ['mute', '1'], ['quality', 'high']]) if (!url.searchParams.has(k)) url.searchParams.set(k, v);
const wanted = opt('bridges', 'Ölfusá,Þjórsá,Stóra-Laxá,Kringlumýrarbraut').split(',');

// The bridges in the road files: name, deck centreline (grid metres) and length.
const dir = `public/terrain/${region}/roads`;
const all = [];
for (const f of readdirSync(dir)) {
  const raw = JSON.parse(gunzipSync(readFileSync(`${dir}/${f}`)).toString('utf8'));
  for (const b of raw.bridges ?? []) {
    const pts = [];
    let x = 0, z = 0, y = 0;
    for (let i = 0; i + 2 < b.p.length; i += 3) pts.push([(x += b.p[i]) / 10, (z += b.p[i + 1]) / 10, (y += b.p[i + 2]) / 100]);
    let length = 0;
    for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    all.push({ name: b.n >= 0 ? raw.names[b.n] : '', kind: b.k, pts, length });
  }
}
const pick = (name) => {
  const exact = all.filter((b) => b.name === name), some = all.filter((b) => b.name.includes(name));
  return (exact.length ? exact : some).sort((a, b) => b.length - a.length)[0] ?? null;
};

mkdirSync('test-results', { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
const settle = async (ms = 2500) => {
  await page.waitForTimeout(200);
  await page.waitForFunction(() => !window.app.paused && !window.app.pendingPlace.active && window.app.terrain.stats().queued === 0, null, { timeout: 90000, polling: 50 });
  await page.waitForTimeout(ms);
};
const failures = [];

for (const name of wanted) {
  const b = pick(name);
  if (!b) {
    failures.push(`${name}: no such bridge in ${region}`);
    continue;
  }
  const slug = name.normalize('NFD').replace(/[^\w]+/g, '').toLowerCase();
  const [a0, a1] = [b.pts[0], b.pts.at(-1)];
  // Start 70 m before the span along its chord, heading across (compass heading: forward = (sin h, −cos h)).
  await page.evaluate(([a0, a1]) => {
    const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ;
    const dx = a1[0] - a0[0], dz = a1[1] - a0[1], l = Math.hypot(dx, dz);
    const h = Math.atan2(dx / l, -dz / l);
    a.__chaseUpdate ??= a.chase.update;
    a.chase.update = a.__chaseUpdate;
    a.placeVehicle(a0[0] - (dx / l) * 70 - ox, a0[1] - (dz / l) * 70 - oz, h);
  }, [a0, a1]);
  await settle();
  // Drive across at 12 m/s, sampling the car against the deck.
  const run = await page.evaluate(async ([a0, a1, length]) => {
    const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ;
    const dx = (a1[0] - a0[0]) / length, dz = (a1[1] - a0[1]) / length;
    const out = { mid: [], drowned: false, end: -Infinity };
    const t0 = performance.now();
    while (performance.now() - t0 < (length + 140) / 12 * 1000 + 4000) {
      const body = a.vehicle.body, v = body.linvel(), p = body.translation();
      body.setLinvel({ x: dx * 12, y: v.y, z: dz * 12 }, true);
      const along = (p.x + ox - a0[0]) * dx + (p.z + oz - a0[1]) * dz;
      out.end = along;
      if (a.drowned >= 0) out.drowned = true;
      if (along > 0.25 * length && along < 0.75 * length) {
        const deck = a.roads.deckAt(p.x, p.z, 1.5);
        out.mid.push([p.y, deck, a.terrain.sampler.heightAt(p.x, p.z)]);
      }
      if (along > length + 50) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return out;
  }, [a0, a1, b.length]);
  const lows = run.mid.filter(([y, deck]) => !(y > deck - 0.2 && y < deck + 2));
  const gap = run.mid.length ? Math.min(...run.mid.map(([, deck, g]) => deck - g)) : NaN;
  console.log(`${name} (${b.name}, kind ${b.kind}, ${b.length.toFixed(0)} m): ${run.mid.length} mid-span samples, ${lows.length} off the deck, deck − ground ≥ ${gap.toFixed(1)} m, ${run.drowned ? 'DROWNED' : 'dry'}, reached ${run.end.toFixed(0)} m`);
  if (!run.mid.length || lows.length) failures.push(`${name}: car not on the deck mid-span (${lows.length} of ${run.mid.length} samples)`);
  if (run.drowned) failures.push(`${name}: car drowned on the bridge`);
  if (run.end < b.length + 10) failures.push(`${name}: did not cross (stopped at ${run.end.toFixed(0)} of ${b.length.toFixed(0)} m)`);

  // Shots: on the deck from the chase camera, and the bridge from the side.
  await page.evaluate(([a0, a1]) => {
    const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ;
    const dx = a1[0] - a0[0], dz = a1[1] - a0[1], l = Math.hypot(dx, dz);
    a.placeVehicle((a0[0] + a1[0]) / 2 - (dx / l) * 25 - ox, (a0[1] + a1[1]) / 2 - (dz / l) * 25 - oz, Math.atan2(dx / l, -dz / l));
  }, [a0, a1]);
  await settle();
  await page.screenshot({ path: `test-results/bridge-${slug}-deck.png` });
  await page.evaluate(([a0, a1, length]) => {
    const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ;
    const dx = (a1[0] - a0[0]) / length, dz = (a1[1] - a0[1]) / length;
    const mx = (a0[0] + a1[0]) / 2 - ox, mz = (a0[1] + a1[1]) / 2 - oz, my = (a0[2] + a1[2]) / 2;
    const back = Math.max(40, length * 0.55), side = Math.max(35, length * 0.45);
    const cx = mx - dx * back * 0.6 + dz * side, cz = mz - dz * back * 0.6 - dx * side;
    a.chase.update = () => {};
    const cam = a.env.camera;
    cam.position.set(cx, Math.max((a.terrain.sampler.heightAt(cx, cz) ?? my) + 2, my + 1), cz); // above the river too
    cam.lookAt(mx, my - 3, mz);
  }, [a0, a1, b.length]);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `test-results/bridge-${slug}-side.png` });
  await page.evaluate(() => { window.app.chase.update = window.app.__chaseUpdate; });
}

await browser.close();
console.log(`problems: ${JSON.stringify(problems)}`);
if (failures.length || problems.length) {
  for (const f of failures) console.log(`FAIL ${f}`);
  process.exit(1);
}
console.log('bridge check passed');
