/**
 * Browser check for the rocks (src/render/GroundScatter.ts), with the dev server running:
 *   node scripts/rocks-check.mjs [--url http://localhost:5173/] [--car polo]
 *
 * 1. Collision matches the visuals: for every rock collider near the car, a vertical ray against
 *    the physics world and one against the drawn rocks hit the same height.
 * 2. Roads stay clear: no scattered rock or tree crown near a main road overlaps its driven width.
 * 3. Rocks are solid: driving straight at a big boulder does not pass through it.
 * Exits with code 1 if a check fails. Screenshots: test-results/rocks-*.png.
 */
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const url = new URL(opt('url', 'http://localhost:5173/'));
for (const [k, v] of [['menu', '0'], ['region', 'hengill'], ['mute', '1'], ['quality', 'high']]) url.searchParams.set(k, v);
const car = opt('car', 'polo');
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await context.addInitScript((id) => localStorage.setItem('hringurinn.settings.v1', JSON.stringify({ car: id })), car);
const page = await context.newPage();
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
const failures = [];
const settle = async () => {
  await page.waitForTimeout(200);
  await page.waitForFunction(() => !window.app.paused && !window.app.pendingPlace.active && window.app.terrain.stats().queued === 0, null, { timeout: 60000, polling: 50 });
  await page.waitForTimeout(2500);
};
const place = (fx, fz, heading) =>
  page.evaluate(([fx, fz, heading]) => {
    const a = window.app;
    const [minX, minY, maxX, maxY] = a.terrain.index.manifest.grid.bounds;
    a.placeVehicle(a.geo.localX(minX + (maxX - minX) * fx), a.geo.localZ(maxY - (maxY - minY) * fz), heading);
  }, [fx, fz, heading]);

// 1. Collider tops against drawn tops, in the lava field (many rocks).
await place(0.178, 0.805, 2.2);
await settle();
const match = await page.evaluate(async () => {
  const THREE = await import('/node_modules/three/build/three.module.js');
  const a = window.app;
  const rocks = a.scatter;
  const world = a.physics.world;
  const R = a.physics.R;
  const ray = new THREE.Raycaster();
  const diffs = [];
  for (const m of rocks.group.children) m.boundingSphere = null; // instances changed since the last raycast
  for (const col of rocks.colliders.values()) {
    const t = col.translation();
    const hit = world.castRay(new R.Ray({ x: t.x, y: t.y + 20, z: t.z }, { x: 0, y: -1, z: 0 }), 40, true);
    if (!hit) continue;
    const physicsY = t.y + 20 - hit.timeOfImpact;
    ray.set(new THREE.Vector3(t.x, t.y + 20, t.z), new THREE.Vector3(0, -1, 0));
    const vis = ray.intersectObjects(rocks.group.children, false)[0];
    if (!vis) continue;
    diffs.push(physicsY - vis.point.y);
  }
  diffs.sort((x, y) => Math.abs(x) - Math.abs(y));
  return { n: diffs.length, colliders: rocks.colliderCount, p95: Math.abs(diffs[Math.floor(diffs.length * 0.95)] ?? 0), max: Math.abs(diffs.at(-1) ?? 0) };
});
console.log(`collider vs drawn rock tops: ${match.n} rocks of ${match.colliders} colliders, |diff| p95 ${match.p95.toFixed(3)} m, max ${match.max.toFixed(3)} m`);
if (match.n < 10) failures.push(`too few rocks to compare (${match.n})`);
if (match.p95 > 0.03) failures.push(`collider tops differ from drawn tops (p95 ${match.p95.toFixed(3)} m)`);
await page.screenshot({ path: 'test-results/rocks-lava.png' });

// 2. Roads stay clear: on the longest trunk road near the spawn, every rock keeps off the driven width.
const roads = await page.evaluate(async () => {
  const a = window.app;
  const R = a.roads;
  R.update(a.currPos.x, a.currPos.z, 20000);
  await R.idle();
  let best = -1;
  let bestLen = 0;
  for (let s = 0; s < R.segRoad.length; s++) {
    const len = Math.hypot(R.bx[s] - R.ax[s], R.bz[s] - R.az[s]);
    if (len > bestLen) {
      bestLen = len;
      best = s;
    }
  }
  a.placeVehicle(R.ax[best] - R.offsetX, R.az[best] - R.offsetZ, Math.atan2(R.bx[best] - R.ax[best], -(R.bz[best] - R.az[best])));
});
await settle();
const clear = await page.evaluate(() => {
  const a = window.app;
  const g = a.terrain.index.manifest.grid;
  let checked = 0;
  let onRoad = 0;
  for (const c of a.scatter.chunks.values()) {
    if (!c) continue;
    for (let i = 0; i < c.count; i++) {
      const o = i * 11;
      const x = a.geo.localX(g.originX + c.data[o]);
      const z = a.geo.localZ(g.originY - c.data[o + 1]);
      checked++;
      // Rocks: their half extent; trees (kind ≥ 3): the crown radius, ~0.3 of the instance width.
      const r = c.data[o + 9] >= 3 ? 0.3 * c.data[o + 4] : Math.max(c.data[o + 4], c.data[o + 6]);
      if (a.roads.onRoad(x, z, r)) onRoad++;
    }
  }
  return { checked, onRoad };
});
console.log(`roads clear: ${clear.onRoad} of ${clear.checked} rocks overlap a road`);
if (clear.onRoad > 0) failures.push(`${clear.onRoad} rocks overlap a road`);
await page.screenshot({ path: 'test-results/rocks-road.png' });

// 3. Solid: drive at the biggest rock near the lava spot from 20 m away.
await place(0.178, 0.805, 2.2);
await settle();
const target = await page.evaluate(() => {
  const a = window.app;
  const g = a.terrain.index.manifest.grid;
  const gx = a.geo.projectedX(a.currPos.x) - g.originX;
  const gz = g.originY - a.geo.projectedY(a.currPos.z);
  let best = null;
  for (const c of a.scatter.chunks.values()) {
    if (!c) continue;
    for (let i = 0; i < c.count; i++) {
      const o = i * 11;
      const prot = 2 * c.data[o + 5] * (1 - 0.3);
      const d = Math.hypot(c.data[o] - gx, c.data[o + 1] - gz);
      if (prot > 0.7 && d < 150 && (!best || prot > best.prot)) best = { gx: c.data[o], gz: c.data[o + 1], prot, r: Math.max(c.data[o + 4], c.data[o + 6]) };
    }
  }
  if (!best) return null;
  // Start 20 m south-west of it, heading at it; placeVehicle moves to a clear spot if needed.
  const tx = a.geo.localX(g.originX + best.gx);
  const tz = a.geo.localZ(g.originY - best.gz);
  const heading = Math.atan2(1, -1); // towards north-east (+x, -z)
  a.placeVehicle(tx - 14, tz + 14, heading);
  return { ...best, tx, tz };
});
if (!target) failures.push('no big rock found for the collision check');
else {
  await settle();
  // Aim exactly at the rock from wherever the car was placed, then drive.
  await page.evaluate(({ tx, tz }) => {
    const a = window.app;
    a.placeVehicle(a.currPos.x, a.currPos.z, Math.atan2(tx - a.currPos.x, -(tz - a.currPos.z)));
  }, target);
  await settle();
  await page.keyboard.down('KeyW');
  let closest = Infinity;
  for (let t = 0; t < 40; t++) {
    await page.waitForTimeout(150);
    const d = await page.evaluate(({ tx, tz }) => Math.hypot(window.app.currPos.x - tx, window.app.currPos.z - tz), target);
    closest = Math.min(closest, d);
  }
  await page.keyboard.up('KeyW');
  await page.screenshot({ path: 'test-results/rocks-solid.png' });
  console.log(`solid: boulder ${target.prot.toFixed(2)} m high, radius ${target.r.toFixed(2)} m; closest approach of the car centre ${closest.toFixed(2)} m`);
  if (closest < target.r * 0.8) failures.push(`the car drove through a boulder (centre came within ${closest.toFixed(2)} m)`);
}

if (problems.length) failures.push(...problems.map((p) => `console: ${p}`));
await browser.close();
if (failures.length) {
  console.log(`FAILED:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('rocks OK');
