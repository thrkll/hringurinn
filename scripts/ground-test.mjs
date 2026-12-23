/**
 * Ground contact test ("the car must never sink into the landscape"). For each car it drives
 * off-road, along a main road at speed, over rough ground and across a tile edge, and records
 * every frame each wheel's visible tyre bottom against the drawn surface (the displayed tile at
 * its level of detail, plus the road ribbon lift) and the physics contact point against the
 * base-level surface. Fails (exit code 1) if a visible wheel sinks into the drawn ground or the
 * drawn and physics surfaces disagree under the car.
 *   npm run dev, then: node scripts/ground-test.mjs [--url http://localhost:5173/] [--cars polo,volvo]
 */
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const carList = opt('cars', '').split(',').filter(Boolean);
const u = new URL(opt('url', 'http://localhost:5173/'));
for (const [k, v] of [['menu', '0'], ['quality', 'high'], ['mute', '1']]) if (!u.searchParams.has(k)) u.searchParams.set(k, v);

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11'] });
const failures = [];
const cars = carList.length ? carList : await (async () => {
  const pg = await browser.newPage();
  await pg.goto(u.href);
  await pg.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
  const ids = await pg.evaluate(() => window.app.carIds);
  await pg.close();
  return ids.length ? ids : ['polo'];
})();
for (const car of cars) {
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await context.addInitScript((id) => localStorage.setItem('hringurinn.settings.v1', JSON.stringify({ car: id })), car);
const page = await context.newPage();
page.on('pageerror', (e) => failures.push(`${car}: pageerror ${e.message}`));
await page.goto(u.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });

await page.evaluate(() => {
  const a = window.app;
  const T = a.terrain;
  const S = T.sampler;
  const drawn = Object.create(Object.getPrototypeOf(S));
  Object.assign(drawn, S);
  drawn.lookup = (k) => (T.displayed.has(k) ? T.heights(k) : undefined);
  const p = { x: 0, y: 0, z: 0 };
  window.__probe = { rows: [] };
  const tick = () => {
    requestAnimationFrame(tick);
    if (a.state !== 'driving' || a.paused) return;
    const v = a.vehicle;
    const c = v.controller;
    for (let i = 0; i < 4; i++) {
      const w = a.view.wheels[i];
      if (!w) continue;
      const r = c.wheelRadius(i);
      // Lowest point of the drawn tyre: a disc whose axis is the chassis x axis, so when the car
      // rolls (climbing a rock) it reaches r·sqrt(1 − axis_y²) below the centre, not r.
      const ay = a.view.root.matrixWorld.elements[1];
      const visBottom = w.matrixWorld.elements[13] - r * Math.sqrt(Math.max(0, 1 - ay * ay));
      const wx = w.matrixWorld.elements[12];
      const wz = w.matrixWorld.elements[14];
      const base = S.heightAt(wx, wz);
      const d = drawn.heightAt(wx, wz);
      const level = drawn.lastLevel;
      if (base === null || d === null) continue;
      const road = a.roads?.onRoad(wx, wz, 0) ?? false;
      const cell = 10 * 2 ** level;
      const lift = road ? T.roadLift(cell) : 0;
      const contact = v.wheelContact(i, p);
      window.__probe.rows.push({
        i,
        kmh: v.forwardSpeed * 3.6,
        level,
        road,
        contact,
        susp: c.wheelSuspensionLength(i),
        visVsDrawn: visBottom - (d + lift),
        visVsBase: visBottom - base,
        drawnVsBase: d - base,
        contactVsBase: contact ? p.y - base : null,
        chassisVsBase: a.currPos.y - S.heightAt(a.currPos.x, a.currPos.z),
      });
    }
  };
  requestAnimationFrame(tick);
});

async function leg(name, setup, seconds, keys = ['KeyW']) {
  await page.evaluate(setup);
  await page.waitForTimeout(200);
  await page.waitForFunction(() => !window.app.paused && window.app.terrain.stats().queued === 0, null, { timeout: 30000, polling: 50 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => (window.__probe.rows = []));
  for (const k of keys) await page.keyboard.down(k);
  await page.waitForTimeout(seconds * 1000);
  for (const k of keys) await page.keyboard.up(k);
  const rows = await page.evaluate(() => window.__probe.rows);
  const q = (arr, f) => {
    const s = arr.filter((x) => x !== null && Number.isFinite(x)).sort((x, y) => x - y);
    return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * f))] : NaN;
  };
  const col = (k, filter = () => true) => rows.filter(filter).map((r) => r[k]);
  const f = (x) => (Number.isFinite(x) ? x.toFixed(3) : 'n/a');
  const levels = {};
  for (const r of rows) levels[r.level] = (levels[r.level] ?? 0) + 1;
  const minVis = q(col('visVsDrawn'), 0);
  const p1Vis = q(col('visVsDrawn'), 0.01);
  const lod0 = rows.filter((r) => r.level === 0).map((r) => Math.abs(r.drawnVsBase));
  const drawnGap = q(lod0, 0.99);
  const chassis = q(col('chassisVsBase'), 0);
  if (!(rows.length > 100)) failures.push(`${car}/${name}: only ${rows.length} samples`);
  if (!(minVis >= -0.06)) failures.push(`${car}/${name}: a visible tyre sank ${(-minVis).toFixed(3)} m into the drawn ground`);
  if (!(p1Vis >= -0.02)) failures.push(`${car}/${name}: tyres 1st percentile ${p1Vis.toFixed(3)} m below the drawn ground`);
  if (!(drawnGap <= 0.02)) failures.push(`${car}/${name}: drawn and physics surfaces differ by ${drawnGap.toFixed(3)} m (p99)`);
  if (!(chassis >= 0.3)) failures.push(`${car}/${name}: chassis ${chassis.toFixed(2)} m above ground`);
  console.log(`\n[${car} · ${name}] ${rows.length} wheel samples, max ${Math.max(...col('kmh')).toFixed(0)} km/h, on road ${rows.filter((r) => r.road).length}, drawn levels ${JSON.stringify(levels)}`);
  console.log(`  visible tyre bottom − drawn surface: min ${f(q(col('visVsDrawn'), 0))} p1 ${f(q(col('visVsDrawn'), 0.01))} p50 ${f(q(col('visVsDrawn'), 0.5))}`);
  console.log(`  visible tyre bottom − physics surface: min ${f(q(col('visVsBase'), 0))} p50 ${f(q(col('visVsBase'), 0.5))}`);
  console.log(`  drawn − physics surface:             min ${f(q(col('drawnVsBase'), 0))} p1 ${f(q(col('drawnVsBase'), 0.01))} p99 ${f(q(col('drawnVsBase'), 0.99))} max ${f(q(col('drawnVsBase'), 1))}`);
  console.log(`  contact − physics surface:           min ${f(q(col('contactVsBase'), 0))} max ${f(q(col('contactVsBase'), 1))}`);
  console.log(`  suspension length:                   min ${f(q(col('susp'), 0))} p50 ${f(q(col('susp'), 0.5))}`);
  console.log(`  on road: visible − drawn p50 ${f(q(col('visVsDrawn', (r) => r.road), 0.5))}; off road p50 ${f(q(col('visVsDrawn', (r) => !r.road), 0.5))}`);
  console.log(`  chassis − ground:                    min ${f(q(col('chassisVsBase'), 0))} p50 ${f(q(col('chassisVsBase'), 0.5))}`);
  await page.screenshot({ path: `test-results/sink-${car}-${name}.png` });
}

// Off-road on moss at Hellisheiði (the region's first spawn point; the spawn is now on the road).
await leg('spawn-offroad', () => {
  const a = window.app;
  a.placeVehicle(a.geo.localX(2581755.65), a.geo.localZ(194684.34), (40 * Math.PI) / 180);
}, 10, ['KeyW']);
// A long straight on a main road: the longest trunk segment within 3 km of a fixed point on
// Hellisheiði (the region's first spawn point), so every run drives the same stretch.
await leg('trunk-road', async () => {
  const a = window.app;
  const R = a.roads;
  const px = a.geo.localX(2581755.65), pz = a.geo.localZ(194684.34);
  R.update(px, pz, 20000);
  await R.idle();
  let best = -1;
  let bestLen = 0;
  for (let s = 0; s < R.segRoad.length; s++) {
    const cls = R.classes[R.roadCls[R.segRoad[s]]]?.name;
    if (cls !== 'trunk' && cls !== 'trunk_wide') continue;
    if (Math.hypot(R.ax[s] - R.offsetX - px, R.az[s] - R.offsetZ - pz) > 3000) continue;
    const len = Math.hypot(R.bx[s] - R.ax[s], R.bz[s] - R.az[s]);
    if (len > bestLen) {
      bestLen = len;
      best = s;
    }
  }
  const x = R.ax[best] - R.offsetX;
  const z = R.az[best] - R.offsetZ;
  const heading = Math.atan2(R.bx[best] - R.ax[best], -(R.bz[best] - R.az[best]));
  a.placeVehicle(x, z, heading);
}, 14, ['KeyW']);
await leg('tile-edge', () => {
  // Straight across a base-level tile boundary (1280 m tiles), heading east.
  const a = window.app;
  const m = a.terrain.index.manifest;
  const span = m.tiling.tileCells * m.grid.resolution;
  const ex = m.grid.originX + span * 8;
  const ny = m.grid.originY - span * 8.5;
  a.placeVehicle(a.geo.localX(ex - 60), a.geo.localZ(ny), Math.PI / 2);
}, 8, ['KeyW']);
await leg('rough-centre', () => {
  const a = window.app;
  const [minX, minY, maxX, maxY] = a.terrain.index.manifest.grid.bounds;
  a.placeVehicle(a.geo.localX(minX + (maxX - minX) * 0.5), a.geo.localZ(maxY - (maxY - minY) * 0.5), 0.8);
}, 12, ['KeyW', 'KeyA']);
await context.close();
}
await browser.close();
console.log(failures.length ? `\nFAILED:\n  ${failures.join('\n  ')}` : '\nground contact OK for all cars');
if (failures.length) process.exitCode = 1;
