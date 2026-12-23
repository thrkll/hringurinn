/**
 * Browser check for the buildings (src/render/Buildings.ts), with the dev server running:
 *   node scripts/buildings-check.mjs [--url http://localhost:5173/] [--car polo]
 *
 * 1. Buildings are drawn in Hveragerði and have colliders near the car.
 * 2. Collision matches the visuals: vertical rays at points inside footprints hit the physics
 *    world and the drawn roofs at the same height.
 * 3. Buildings are solid: driving at a wall does not pass through it.
 * 4. No rock or tree stands inside a building.
 * Exits with code 1 if a check fails. Screenshots: test-results/buildings-*.png.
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
  await page.waitForTimeout(3000);
};

// 1. Hveragerði.
await page.evaluate(() => { const a = window.app; const [x, z] = a.geo.fromLonLat(-21.1905, 63.9972); a.placeVehicle(x, z, 0.4); });
await settle();
const stats = await page.evaluate(() => ({ drawn: window.app.buildings.drawn, colliders: window.app.buildings.colliderCount }));
console.log(`Hveragerði: ${stats.drawn} buildings drawn, ${stats.colliders} cell colliders`);
if (stats.drawn < 500 || stats.colliders < 1) failures.push('buildings not drawn or no colliders in Hveragerði');
await page.screenshot({ path: 'test-results/buildings-hveragerdi.png' });

// 2. Collider against drawn roofs.
const match = await page.evaluate(async () => {
  const THREE = await import('/node_modules/three/build/three.module.js');
  const a = window.app, b = a.buildings, set = b.set, g = a.terrain.index.manifest.grid;
  const world = a.physics.world, R = a.physics.R;
  const ray = new THREE.Raycaster();
  const diffs = [];
  let missing = 0;
  const p = a.currPos;
  for (let i = 0; i < set.count && diffs.length < 200; i++) {
    const s = set.start[i], e = set.start[i + 1];
    let cx = 0, cz = 0;
    for (let k = s; k < e; k++) { cx += set.xs[k]; cz += set.zs[k]; }
    cx /= e - s; cz /= e - s;
    // A quarter of the way to the first corner: off a gable's ridge (a ray exactly along a shared
    // triangle edge can slip through in Rapier's ray test, which says nothing about collisions).
    cx += (set.xs[s] - cx) * 0.25; cz += (set.zs[s] - cz) * 0.25;
    if (!set.contains(cx, cz, 0)) continue; // outside a concave footprint
    const x = a.geo.localX(g.originX + cx), z = a.geo.localZ(g.originY - cz);
    if (Math.hypot(x - p.x, z - p.z) > 120) continue; // well inside the collider radius
    const hit = world.castRay(new R.Ray({ x, y: 1000, z }, { x: 0, y: -1, z: 0 }), 2000, true);
    ray.set(new THREE.Vector3(x, 1000, z), new THREE.Vector3(0, -1, 0));
    const vis = ray.intersectObjects(b.group.children, false)[0];
    if (!vis) continue;
    if (!hit || hit.collider.shape.type !== R.ShapeType.TriMesh) { missing++; continue; }
    diffs.push(Math.abs(1000 - hit.timeOfImpact - vis.point.y));
  }
  diffs.sort((u, v) => u - v);
  return { n: diffs.length, missing, p95: diffs[Math.floor(diffs.length * 0.95)] ?? NaN, max: diffs.at(-1) ?? NaN };
});
console.log(`collider vs drawn roofs: ${match.n} buildings within 120 m, ${match.missing} without a collider, |diff| p95 ${match.p95?.toFixed(3)} m, max ${match.max?.toFixed(3)} m`);
if (match.n < 10 || match.missing > 0 || !(match.max < 0.02)) failures.push(`roof collision does not match (${JSON.stringify(match)})`);

// 3. Drive at a large building from 18 m away, where nothing else is in between.
const target = await page.evaluate(() => {
  const a = window.app, set = a.buildings.set, g = a.terrain.index.manifest.grid, p = a.currPos;
  for (let i = 0; i < set.count; i++) {
    const b = i * 4, w = set.box[b + 2] - set.box[b], d = set.box[b + 3] - set.box[b + 1];
    if (w < 12 || d < 12 || set.height[i] < 4) continue;
    const cx = (set.box[b] + set.box[b + 2]) / 2, cz = (set.box[b + 1] + set.box[b + 3]) / 2;
    if (!set.contains(cx, cz, 0)) continue;
    const x = a.geo.localX(g.originX + cx), z = a.geo.localZ(g.originY - cz);
    if (Math.hypot(x - p.x, z - p.z) > 220) continue;
    // Approach from the south: the strip from the wall to 18 m out must be free of other buildings.
    const startZ = set.box[b + 3] + 18;
    let free = true;
    for (let s = set.box[b + 3] + 1; s <= startZ + 3 && free; s += 1) for (const dx of [-1.5, 0, 1.5]) if (set.contains(cx + dx, s, 0.5)) free = false;
    if (!free) continue;
    a.placeVehicle(x, a.geo.localZ(g.originY - startZ), 0);
    return { i, cx, cz };
  }
  return null;
});
if (!target) failures.push('no suitable building to drive at');
else {
  await settle();
  await page.keyboard.down('KeyW');
  let inside = false;
  for (let k = 0; k < 30; k++) {
    await page.waitForTimeout(150);
    inside ||= await page.evaluate(() => {
      const a = window.app, g = a.terrain.index.manifest.grid, p = a.currPos;
      return a.buildings.set.contains(p.x - a.geo.localX(g.originX), a.geo.localZ(g.originY) - p.z, 0);
    });
  }
  await page.keyboard.up('KeyW');
  const end = await page.evaluate(() => ({ kmh: window.app.vehicle.forwardSpeed * 3.6 }));
  console.log(`solid: drove at building ${target.i}; car centre inside a footprint: ${inside}; speed at the end ${end.kmh.toFixed(1)} km/h`);
  await page.screenshot({ path: 'test-results/buildings-wall.png' });
  if (inside) failures.push('the car drove into a building');
}

// 4. No rock or tree inside a building.
const intruders = await page.evaluate(() => {
  const a = window.app, set = a.buildings.set;
  let n = 0, total = 0;
  for (const chunk of a.scatter.chunks.values()) {
    for (let i = 0; i < chunk.count; i++) {
      total++;
      if (set.contains(chunk.data[i * 11], chunk.data[i * 11 + 1], 0)) n++;
    }
  }
  return { n, total };
});
console.log(`scatter: ${intruders.n} of ${intruders.total} rocks and trees inside buildings`);
if (intruders.n > 0) failures.push(`${intruders.n} rocks or trees inside buildings`);

if (problems.length) failures.push(...problems.map((p) => `console: ${p}`));
await browser.close();
if (failures.length) {
  console.log('FAILED:\n  ' + failures.join('\n  '));
  process.exit(1);
}
console.log('buildings OK');
