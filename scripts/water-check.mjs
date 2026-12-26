/**
 * Browser check for water and the map edge (src/vehicle/Water.ts, App.updateWater/updateEdge),
 * with the dev server running:
 *   node scripts/water-check.mjs [--url http://localhost:5173/] [--lon -21.2 --lat 64.13]
 *
 * Near the given point (default: south-west of Úlfljótsvatn) it finds a shallow crossing
 * (0.3–0.6 m: the water layer's surface over the carved bed) and deep water (≥ 2 m), then drives the Polo and the Pajero
 * into each from dry land: deep water must drown the Polo and put it back on a road, but not
 * the Pajero (it has a snorkel); the shallow crossing must drown the Polo (wades 25 cm) but not
 * the Pajero.
 * Then it drives at the map edge, which must stop the car inside the region.
 * Exits with code 1 if a check fails. Screenshots: test-results/water-*.png.
 */
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const url = new URL(opt('url', 'http://localhost:5173/'));
for (const [k, v] of [['menu', '0'], ['region', 'hengill'], ['mute', '1']]) url.searchParams.set(k, v);
const lon = Number(opt('lon', '-21.15'));
const lat = Number(opt('lat', '64.12'));
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
await page.evaluate(() => {
  // Sets the car moving along heading h (clockwise from north) at v m/s.
  window.launch = (h, v) => window.app.vehicle.body.setLinvel({ x: Math.sin(h) * v, y: 0, z: -Math.cos(h) * v }, true);
  window.__notes = [];
  const hud = window.app.hud, notice = hud.notice.bind(hud);
  hud.notice = (text, s) => { window.__notes.push(text); notice(text, s); };
});
const failures = [];
const settle = async (ms = 2500) => {
  await page.waitForTimeout(200);
  await page.waitForFunction(() => !window.app.paused && !window.app.pendingPlace.active && window.app.terrain.stats().queued === 0, null, { timeout: 60000, polling: 50 });
  await page.waitForTimeout(ms);
};

// Find the targets: load the area, then scan the depth model on a grid.
await page.evaluate(([lon, lat]) => { const a = window.app; const [x, z] = a.geo.fromLonLat(lon, lat); a.placeVehicle(x, z, 0); }, [lon, lat]);
await settle();
const targets = await page.evaluate(([lon, lat]) => {
  const a = window.app;
  const [cx, cz] = a.geo.fromLonLat(lon, lat);
  let shallow = null, deep = null;
  const near = (x, z) => Math.hypot(x - cx, z - cz);
  for (let dz = -700; dz <= 700; dz += 10) {
    for (let dx = -700; dx <= 700; dx += 10) {
      const x = cx + dx, z = cz + dz;
      const d = a.water.depthAt(x, z);
      if (d >= 0.3 && d <= 0.6 && (!shallow || near(x, z) < near(shallow.x, shallow.z))) shallow = { x, z, d };
      if (d >= 2 && (!deep || near(x, z) < near(deep.x, deep.z))) deep = { x, z, d };
    }
  }
  // A dry start 30 m beyond the shore, heading at the target, over open ground only (no trees,
  // lava or rock fields, no buildings): the shortest such approach of 32 directions.
  const names = a.terrain.index.manifest.landcover.materials;
  const blocked = new Set(['woodland', 'lava', 'rock', 'urban', 'geothermal'].map((n) => names.indexOf(n)));
  const g = a.terrain.index.manifest.grid;
  const open = (x, z) => {
    const m = a.surfaces.materialAt(x, z);
    return m >= 0 && !blocked.has(m) && !a.buildings.set?.contains(x - a.geo.localX(g.originX), a.geo.localZ(g.originY) - z, 3);
  };
  const start = (t) => {
    if (!t) return null;
    let best = null;
    for (let k = 0; k < 32; k++) {
      const ang = (k / 32) * 2 * Math.PI, cx = Math.cos(ang), sz = Math.sin(ang);
      let r = 5;
      while (r < 400 && a.water.depthAt(t.x + r * cx, t.z + r * sz) > 0) r += 5;
      if (r >= 400 || (best && r >= best.r)) continue;
      let ok = true;
      for (let q = r; q <= r + 35 && ok; q += 2.5) ok = open(t.x + q * cx, t.z + q * sz) && a.water.depthAt(t.x + q * cx, t.z + q * sz) === 0;
      if (ok) best = { r, ang };
    }
    if (!best) return null;
    const sx = t.x + (best.r + 30) * Math.cos(best.ang), sz = t.z + (best.r + 30) * Math.sin(best.ang);
    return { ...t, sx, sz, heading: Math.atan2(t.x - sx, -(t.z - sz)), shore: best.r };
  };
  return { shallow: start(shallow), deep: start(deep) };
}, [lon, lat]);
console.log('targets', JSON.stringify(targets, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v)));
if (!targets.deep) failures.push('no deep water found near the point');

async function drive(car, t, label) {
  await page.evaluate((id) => window.app.switchCar(id), car);
  await page.evaluate((t) => window.app.placeVehicle(t.sx, t.sz, t.heading), t);
  await settle(1500);
  await page.evaluate(() => { window.__notes.length = 0; });
  await page.evaluate((h) => launch(h, 7), t.heading); // rolling in at 25 km/h: hummocks and rocks stop low cars otherwise
  await page.keyboard.down('KeyW');
  let maxDepth = 0, drowned = false, shot = false, speedInWater = 0, lastSpeed = 0, wetTime = 0;
  const start = Date.now();
  while (Date.now() - start < 22000) {
    await page.waitForTimeout(150);
    const s = await page.evaluate(() => ({ d: window.app.waterDepth, dr: window.app.drowned, v: (() => { const l = window.app.vehicle.body.linvel(); return Math.hypot(l.x, l.z) * 3.6; })() }));
    maxDepth = Math.max(maxDepth, s.d);
    if (s.d > 0.1) { speedInWater = Math.max(speedInWater, s.v); lastSpeed = s.v; wetTime += 0.15; }
    if (s.dr >= 0 && !drowned) { drowned = true; await page.keyboard.up('KeyW'); }
    if (!shot && (s.dr >= 0 || s.d > 0.25)) { shot = true; await page.screenshot({ path: `test-results/water-${label}.png` }); }
    if (drowned && s.dr < 0) break; // respawned
  }
  await page.keyboard.up('KeyW');
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => ({ depth: window.app.water.depthAt(window.app.currPos.x, window.app.currPos.z), road: window.app.roadShare, notes: window.__notes.slice() }));
  console.log(`${label.padEnd(16)} max depth ${maxDepth.toFixed(2)} m, entry speed ${speedInWater.toFixed(0)} km/h, after ${wetTime.toFixed(0)} s in water ${lastSpeed.toFixed(0)} km/h, drowned ${drowned}, after: depth ${after.depth.toFixed(2)}, notices ${JSON.stringify(after.notes)}`);
  return { maxDepth, drowned, after };
}

if (targets.deep) {
  for (const car of ['polo', 'pajero']) {
    const r = await drive(car, targets.deep, `deep-${car}`);
    if (car === 'pajero') {
      if (r.drowned) failures.push(`the Pajero drowned in ${targets.deep.d.toFixed(1)} m of fresh water despite its snorkel`);
      // Beds slope down gently from the shore (pipeline/water/water.json), and water slows the car:
      // past its 0.7 m wading depth is enough to show the snorkel at work.
      if (r.maxDepth < 0.8) failures.push(`the Pajero only reached ${r.maxDepth.toFixed(2)} m of water`);
    } else if (!r.drowned) failures.push(`${car} did not drown in ${targets.deep.d.toFixed(1)} m of water`);
    else if (r.after.depth > 0) failures.push(`${car} was not put back on dry land`);
  }
}
if (targets.shallow) {
  const polo = await drive('polo', targets.shallow, 'shallow-polo');
  const pajero = await drive('pajero', targets.shallow, 'shallow-pajero');
  if (polo.maxDepth > 0.3 && !polo.drowned) failures.push('the Polo forded water deeper than 30 cm');
  if (pajero.drowned) failures.push('the Pajero drowned in shallow water');
} else console.log('no shallow crossing near the point (skipped)');

// The map edge: west at 90 km/h from 200 m inside the west edge, full throttle, in the Pajero
// (moss hummocks stop the low cars first), without rocks and trees in the way.
url.searchParams.set('rocks', '0');
url.searchParams.set('trees', '0');
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 90000 });
await page.evaluate(() => {
  window.launch = (h, v) => window.app.vehicle.body.setLinvel({ x: Math.sin(h) * v, y: 0, z: -Math.cos(h) * v }, true);
  window.__notes = [];
  const hud = window.app.hud, notice = hud.notice.bind(hud);
  hud.notice = (text, s) => { window.__notes.push(text); notice(text, s); };
});
await page.evaluate(() => window.app.switchCar('pajero'));
const edge = await page.evaluate(() => {
  const a = window.app, b = a.bounds;
  const x = a.geo.localX(b[0] + 200), z = a.geo.localZ((b[1] + b[3]) / 2);
  a.placeVehicle(x, z, -Math.PI / 2);
  return { west: b[0] };
});
await settle(1000);
await page.evaluate(() => launch(-Math.PI / 2, 25));
await page.keyboard.down('KeyW');
let minInside = Infinity;
for (let k = 0; k < 60; k++) {
  await page.waitForTimeout(200);
  const x = await page.evaluate(() => window.app.geo.projectedX(window.app.currPos.x));
  minInside = Math.min(minInside, x - edge.west);
}
await page.screenshot({ path: 'test-results/water-edge.png' });
await page.keyboard.up('KeyW');
const edgeNotes = await page.evaluate(() => window.__notes.filter((n) => /edge|Brún/.test(n)));
console.log(`map edge: closest ${minInside.toFixed(0)} m inside the west edge, notices ${JSON.stringify(edgeNotes)}`);
if (minInside < 20) failures.push('the car got within 20 m of the edge');
if (minInside > 180) failures.push('the car never went into the edge zone (blocked by terrain?)');
if (!edgeNotes.length) failures.push('no edge notice');

console.log('console:', problems.length ? problems : 'clean');
await browser.close();
if (failures.length || problems.length) {
  console.log('FAILED:', failures);
  process.exit(1);
}
console.log('OK');
