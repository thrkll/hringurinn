/**
 * Browser drive test of grade-separated junctions, with the dev server running:
 *   node scripts/interchange-check.mjs [--url http://localhost:5173/] [--region sw]
 *        [--box "x0,z0,x1,z1"] [--sites 999] [--at "x,z;x,z"] [--radius 45] [--speed 12]
 *
 * Reads the region's road files offline and finds every bridge structure that a road passes
 * under (an overpass, an interchange on a bridge, a deck over an underpass) or that has several
 * decks (pipeline/demtiles/bridges.py structures()), within --box (grid metres, x east, z south;
 * default the whole region), plus any --at sites. At each site the car drives every road passing
 * within --radius of the site (paved classes; one-way roads and ramps in their direction of
 * travel), from 70 m before its nearest point to 70 m after, carried on across short lines that
 * run on from one another (OSM splits a road at every junction), with the steering controller of
 * road-check.mjs at --speed m/s. It records:
 *   - an abrupt stop with the throttle on (a railing, parapet or other collider in the lane);
 *   - the chassis sinking below the expected surface (the route's own deck, else the terrain) or
 *     flying more than 2.5 m above it (a missing deck, a deck at the wrong height, a step);
 *   - a vertical jolt (the vertical speed changing by more than 4 m/s within 0.15 s);
 *   - lost health (an impact).
 * Each incident gets a chase-view screenshot from 15 m before it (test-results/ic-<site>-<n>.png).
 * Everything goes to test-results/interchange-check.json. Exit code 1 if any drive had an incident.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const region = opt('region', 'sw');
const url = new URL(opt('url', 'http://localhost:5173/'));
for (const [k, v] of [['menu', '0'], ['region', region], ['mute', '1'], ['quality', 'high'], ['resume', '0'], ['time', '13'], ['weather', 'clear'], ['season', 'summer']]) {
  if (!url.searchParams.has(k)) url.searchParams.set(k, v);
}
const box = opt('box', '') ? opt('box', '').split(',').map(Number) : null;
const maxSites = Number(opt('sites', '999'));
const radius = Number(opt('radius', '45'));
const speed = Number(opt('speed', '12'));
const atSites = (opt('at', '') || '').split(';').filter(Boolean).map((s) => s.split(',').map(Number));
mkdirSync('test-results', { recursive: true });

// ---------------------------------------------------------------- offline data

const base = `public/terrain/${region}`;
const manifest = JSON.parse(readFileSync(`${base}/manifest.json`, 'utf8'));
const classes = manifest.roads.classes;
const drivable = new Set(classes.map((c, i) => (c.surface === 'paved' && !/service/.test(c.name) ? i : -1)).filter((i) => i >= 0));
const directed = new Set(classes.map((c, i) => (/^oneway|^ramp|^roundabout/.test(c.name) ? i : -1)).filter((i) => i >= 0));
const roads = new Map(); // id → { id, cls, name, xs, zs, cum }
const decks = []; // { road, group, xs, zs, ys }
for (const f of readdirSync(`${base}/roads`)) {
  const raw = JSON.parse(gunzipSync(readFileSync(`${base}/roads/${f}`)).toString('utf8'));
  for (const r of raw.roads) {
    if (roads.has(r.id)) continue;
    const xs = [], zs = [];
    let x = 0, z = 0;
    for (let i = 0; i < r.p.length; i += 2) {
      x += r.p[i];
      z += r.p[i + 1];
      if (!i || r.p[i] || r.p[i + 1]) { xs.push(x / 10); zs.push(z / 10); }
    }
    if (xs.length < 2) continue;
    const cum = [0];
    for (let k = 1; k < xs.length; k++) cum.push(cum[k - 1] + Math.hypot(xs[k] - xs[k - 1], zs[k] - zs[k - 1]));
    roads.set(r.id, { id: r.id, cls: r.c, name: r.n >= 0 ? raw.names[r.n] : '', xs, zs, cum });
  }
  for (const b of raw.bridges ?? []) {
    const xs = [], zs = [], ys = [];
    let x = 0, z = 0, y = 0;
    for (let i = 0; i + 2 < b.p.length; i += 3) {
      x += b.p[i]; z += b.p[i + 1]; y += b.p[i + 2];
      xs.push(x / 10); zs.push(z / 10); ys.push(y / 100);
    }
    const key = `${b.r}:${xs[0]}:${zs[0]}`;
    if (decks.some((d) => d.key === key)) continue;
    decks.push({ key, road: b.r, group: b.g ?? -1 - decks.length, xs, zs, ys });
  }
}
const allRoads = [...roads.values()];
const cell = 64;
const hash = new Map();
for (const r of allRoads) {
  for (let k = 0; k + 1 < r.xs.length; k++) {
    const c0 = Math.floor(Math.min(r.xs[k], r.xs[k + 1]) / cell), c1 = Math.floor(Math.max(r.xs[k], r.xs[k + 1]) / cell);
    const d0 = Math.floor(Math.min(r.zs[k], r.zs[k + 1]) / cell), d1 = Math.floor(Math.max(r.zs[k], r.zs[k + 1]) / cell);
    for (let cx = c0; cx <= c1; cx++) for (let cz = d0; cz <= d1; cz++) {
      const key = `${cx},${cz}`;
      if (!hash.has(key)) hash.set(key, new Set());
      hash.get(key).add(r.id);
    }
  }
}
const near = (x, z, R) => {
  const out = new Set();
  for (let cx = Math.floor((x - R) / cell); cx <= Math.floor((x + R) / cell); cx++) {
    for (let cz = Math.floor((z - R) / cell); cz <= Math.floor((z + R) / cell); cz++) for (const id of hash.get(`${cx},${cz}`) ?? []) out.add(id);
  }
  return [...out].map((id) => roads.get(id));
};
/** Nearest point of road r to (x, z): distance and arc length. */
const project = (r, x, z) => {
  let best = Infinity, bs = 0;
  for (let k = 0; k + 1 < r.xs.length; k++) {
    const ax = r.xs[k], az = r.zs[k], dx = r.xs[k + 1] - ax, dz = r.zs[k + 1] - az, l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
    const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
    if (d < best) { best = d; bs = r.cum[k] + Math.sqrt(l2) * t; }
  }
  return [best, bs];
};
const pointAt = (r, s) => {
  s = Math.min(r.cum.at(-1), Math.max(0, s));
  let k = 0;
  while (k + 2 < r.cum.length && r.cum[k + 1] < s) k++;
  const len = r.cum[k + 1] - r.cum[k] || 1, t = (s - r.cum[k]) / len;
  return [r.xs[k] + (r.xs[k + 1] - r.xs[k]) * t, r.zs[k] + (r.zs[k + 1] - r.zs[k]) * t];
};
const crosses = (ax, az, bx, bz, cx, cz, dx, dz) => {
  const rx = bx - ax, rz = bz - az, sx = dx - cx, sz = dz - cz, den = rx * sz - rz * sx;
  if (Math.abs(den) < 1e-9) return false;
  const t = ((cx - ax) * sz - (cz - az) * sx) / den, u = ((cx - ax) * rz - (cz - az) * rx) / den;
  return t > 0 && t < 1 && u > 0 && u < 1;
};

// Sites: structures (decks by group) that a road passes under, or with several decks.
const groups = new Map();
for (const d of decks) {
  if (!groups.has(d.group)) groups.set(d.group, []);
  groups.get(d.group).push(d);
}
const sites = [];
for (const [g, list] of groups) {
  let sx = 0, sz = 0, n = 0;
  for (const d of list) for (let k = 0; k < d.xs.length; k++) { sx += d.xs[k]; sz += d.zs[k]; n++; }
  const x = sx / n, z = sz / n;
  if (box && (x < box[0] || x > box[2] || z < box[1] || z > box[3])) continue;
  const own = new Set(list.map((d) => d.road));
  let under = null;
  for (const d of list) {
    for (let k = 0; k + 1 < d.xs.length && !under; k++) {
      for (const r of near(d.xs[k], d.zs[k], 20)) {
        if (own.has(r.id) || !drivable.has(r.cls)) continue;
        for (let j = 0; j + 1 < r.xs.length; j++) {
          if (crosses(d.xs[k], d.zs[k], d.xs[k + 1], d.zs[k + 1], r.xs[j], r.zs[j], r.xs[j + 1], r.zs[j + 1])) { under = r; break; }
        }
        if (under) break;
      }
    }
  }
  if (!under && list.length < 2) continue;
  sites.push({ x, z, group: g, decks: list.length, under: under ? `${under.name || classes[under.cls].name}` : null, over: [...new Set(list.map((d) => roads.get(d.road)?.name || classes[roads.get(d.road)?.cls]?.name))].slice(0, 4) });
}
for (const [x, z] of atSites) sites.push({ x, z, group: null, decks: 0, under: null, over: [] });
sites.sort((a, b) => a.x - b.x);
const chosen = sites.slice(0, maxSites);

/** The route along road r through (x, z): 2 m points from 70 m before its nearest point to 70 m
 *  after, carried on across lines meeting end to start (any end for two-way roads). */
function route(r, x, z, L = 70) {
  const [, s0] = project(r, x, z);
  const pts = []; // [x, z, roadId]
  const sample = (rr, a, b, rev) => {
    const n = Math.max(1, Math.ceil(Math.abs(b - a) / 2));
    for (let i = 0; i <= n; i++) {
      const s = a + ((b - a) * i) / n;
      const [px, pz] = pointAt(rr, rev ? rr.cum.at(-1) - s : s);
      if (pts.length && Math.hypot(px - pts.at(-1)[0], pz - pts.at(-1)[1]) < 0.5) continue;
      pts.push([px, pz, rr.id]);
    }
  };
  // Lines running on from (ex, ez) in direction (dx, dz): [road, reversed].
  const onward = (ex, ez, dx, dz, from) => {
    let best = null, bestCos = Math.cos(Math.PI / 3);
    for (const q of near(ex, ez, 2)) {
      if (q.id === from.id || !drivable.has(q.cls)) continue;
      for (const rev of directed.has(q.cls) ? [false] : [false, true]) {
        const k0 = rev ? q.xs.length - 1 : 0, k1 = rev ? q.xs.length - 2 : 1;
        if (Math.hypot(q.xs[k0] - ex, q.zs[k0] - ez) > 1) continue;
        const tx = q.xs[k1] - q.xs[k0], tz = q.zs[k1] - q.zs[k0], l = Math.hypot(tx, tz) || 1;
        const c = (tx * dx + tz * dz) / l;
        if (c > bestCos) { bestCos = c; best = [q, rev]; }
      }
    }
    return best;
  };
  // Backwards from s0.
  const back = [];
  let cur = r, rev = false, need = L, s = s0;
  while (need > 0 && back.length < 6) {
    const avail = s;
    const take = Math.min(avail, need);
    back.push([cur, s - take, s, rev]);
    need -= take;
    if (need <= 0) break;
    // The start of this piece (in driving direction): find a line ending here.
    const [ex, ez] = pointAt(cur, rev ? cur.cum.at(-1) : 0);
    const [ix, iz] = pointAt(cur, rev ? cur.cum.at(-1) - 2 : 2);
    let best = null, bestCos = Math.cos(Math.PI / 3);
    for (const q of near(ex, ez, 2)) {
      if (q.id === cur.id || !drivable.has(q.cls)) continue;
      for (const qr of directed.has(q.cls) ? [false] : [false, true]) {
        const k0 = qr ? 0 : q.xs.length - 1, k1 = qr ? 1 : q.xs.length - 2; // its end in driving direction
        if (Math.hypot(q.xs[k0] - ex, q.zs[k0] - ez) > 1) continue;
        const tx = q.xs[k0] - q.xs[k1], tz = q.zs[k0] - q.zs[k1], l = Math.hypot(tx, tz) || 1;
        const c = (tx * (ix - ex) + tz * (iz - ez)) / (l * 2);
        if (c > bestCos) { bestCos = c; best = [q, qr]; }
      }
    }
    if (!best) break;
    [cur, rev] = best;
    s = cur.cum.at(-1);
  }
  for (let i = back.length - 1; i >= 0; i--) {
    const [rr, a, b, rv] = back[i];
    sample(rr, a, b, rv);
  }
  // Forwards from s0.
  cur = r; rev = false; need = L; s = s0;
  for (let hop = 0; need > 0 && hop < 6; hop++) {
    const len = cur.cum.at(-1);
    const take = Math.min(len - s, need);
    sample(cur, s, s + take, rev);
    need -= take;
    if (need <= 0) break;
    const [ex, ez] = pointAt(cur, rev ? 0 : len);
    const [ix, iz] = pointAt(cur, rev ? 2 : len - 2);
    const nx = onward(ex, ez, (ex - ix) / 2, (ez - iz) / 2, cur);
    if (!nx) break;
    [cur, rev] = nx;
    s = 0;
  }
  return pts;
}

console.log(`${sites.length} sites${box ? ' in the box' : ''}; driving ${chosen.length}`);

// ---------------------------------------------------------------- browser

const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => m.type() === 'error' && pageErrors.push(m.text()));
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 120000 });
await page.evaluate(() => {
  const a = window.app;
  document.body.classList.add('hud-off');
  a.minimap?.setVisible(false);
  a.__chaseUpdate = a.chase.update;
  a.__drive = a.input.drive;
  a.__ctl = { on: false, throttle: 0, brake: 0, steer: 0 };
  a.input.drive = function (out) {
    const c = a.__ctl;
    if (!c.on) return a.__drive.call(this, out);
    out.throttle = c.throttle;
    out.brake = c.brake;
    out.steer = c.steer;
    out.handbrake = !!c.handbrake;
    return out;
  };
});
const settle = async (ms = 1200) => {
  await page.waitForTimeout(200);
  await page.waitForFunction(() => !window.app.paused && !window.app.pendingPlace.active && window.app.terrain.stats().queued === 0 && window.app.terrain.stats().loading === 0, null, { timeout: 90000, polling: 50 }).catch(() => {});
  await page.waitForTimeout(ms);
};
const place = (p, q) => page.evaluate(([p, q]) => {
  const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ;
  a.chase.update = a.__chaseUpdate;
  Object.assign(a.__ctl, { on: true, throttle: 0, brake: 1, steer: 0, handbrake: true });
  a.placeVehicle(p[0] - ox, p[1] - oz, Math.atan2(q[0] - p[0], -(q[1] - p[1])), p[2] ?? -1); // on the route's own level
  a.chase.reset();
}, [p, q]);

const results = [];
let incidents = 0;
for (let si = 0; si < chosen.length; si++) {
  const site = chosen[si];
  const res = { site: si + 1, x: Math.round(site.x), z: Math.round(site.z), decks: site.decks, over: site.over, under: site.under, drives: [] };
  results.push(res);
  const list = near(site.x, site.z, radius).filter((r) => drivable.has(r.cls) && project(r, site.x, site.z)[0] < radius);
  // One route per road, longest roads first; skip roads whose route another route already covers.
  const routes = [];
  for (const r of list.sort((a, b) => b.cum.at(-1) - a.cum.at(-1))) {
    let pts = route(r, site.x, site.z);
    // Start where no other road's deck is overhead (the car would be placed on the deck).
    const under = ([x, z, id]) => decks.some((d) => d.road !== id && d.xs.some((dx, k) => Math.hypot(dx - x, d.zs[k] - z) < 7));
    let first = 0;
    while (first < pts.length * 0.3 && under(pts[first])) first++;
    pts = pts.slice(first);
    if (pts.length < 20) continue;
    const ids = new Set(pts.map((p) => p[2]));
    if (routes.some((o) => [...ids].every((id) => o.ids.has(id)))) continue;
    routes.push({ road: r, pts, ids });
  }
  console.log(`#${si + 1} ${res.x},${res.z} ${site.over.join('/')}${site.under ? ` over ${site.under}` : ''} (${site.decks} decks): ${routes.length} routes`);
  for (const rt of routes) {
    await place(rt.pts[0], rt.pts[1]);
    await settle(800);
    const d = await page.evaluate(async ([pts, speed]) => {
      const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ, ctl = a.__ctl, body = a.vehicle.body;
      const P = pts.map(([x, z, id]) => [x - ox, z - oz, id]);
      const cum = [0];
      for (let k = 1; k < P.length; k++) cum.push(cum[k - 1] + Math.hypot(P[k][0] - P[k - 1][0], P[k][1] - P[k - 1][1]));
      const total = cum.at(-1);
      const h0 = a.vehicle.heading, v0 = body.linvel();
      body.setLinvel({ x: Math.sin(h0) * speed, y: v0.y, z: -Math.cos(h0) * speed }, true);
      const health0 = a.health.health;
      Object.assign(ctl, { on: true, throttle: 1, brake: 0, steer: 0, handbrake: false });
      const out = { length: Math.round(total), along: 0, maxDev: 0, incidents: [], minClear: Infinity, maxClear: -Infinity };
      let idx = 0, went = false, prevT = performance.now(), prevVy = 0, sinkFor = 0, flyFor = 0, stoppedFor = 0, surfY = NaN;
      const hist = [];
      const note = (kind, p, extra) => {
        if (out.incidents.some((i) => i.kind === kind && Math.abs(i.along - cum[idx]) < 15)) return;
        out.incidents.push({ kind, x: Math.round(p.x + ox), z: Math.round(p.z + oz), along: Math.round(cum[idx]), ...extra });
      };
      const t0 = performance.now();
      while (performance.now() - t0 < 30000) {
        await new Promise((r) => setTimeout(r, 40));
        const now = performance.now(), dt = (now - prevT) / 1000;
        prevT = now;
        if (a.paused || dt <= 0) continue;
        const p = body.translation(), v = body.linvel();
        let best = Infinity;
        for (let k = Math.max(0, idx - 3); k < Math.min(P.length, idx + 15); k++) {
          const dd = Math.hypot(P[k][0] - p.x, P[k][1] - p.z);
          if (dd < best) { best = dd; idx = k; }
        }
        out.maxDev = Math.max(out.maxDev, best);
        out.along = cum[idx];
        if (cum[idx] > total - 4) break;
        let t = idx;
        while (t + 1 < P.length && cum[t] - cum[idx] < 9) t++;
        let err = Math.atan2(P[t][0] - p.x, -(P[t][1] - p.z)) - a.vehicle.heading;
        err = Math.atan2(Math.sin(err), Math.cos(err));
        const fwd = a.vehicle.forwardSpeed;
        ctl.steer = Math.max(-1, Math.min(1, -err * 2.5));
        ctl.throttle = fwd < speed - 0.5 ? 1 : 0;
        ctl.brake = fwd > speed + 2 ? 0.4 : 0;
        if (fwd > speed * 0.6) went = true;
        // The surface the car should be on: its route's deck here (nearest the last surface), else the terrain.
        const deck = a.roads.deckAt(p.x, p.z, 0.5, Number.isNaN(surfY) ? p.y : surfY, P[idx][2]);
        const ground = a.terrain.sampler.heightAt(p.x, p.z);
        surfY = Number.isNaN(deck) ? ground : deck;
        if (surfY != null && Number.isFinite(surfY) && best < 3) {
          const clear = p.y - surfY;
          out.minClear = Math.min(out.minClear, clear);
          out.maxClear = Math.max(out.maxClear, clear);
          sinkFor = clear < 0.05 ? sinkFor + dt : 0;
          flyFor = clear > 2.5 ? flyFor + dt : 0;
          if (sinkFor > 0.25) note('sank below the surface', p, { clear: Number(clear.toFixed(2)), deck: !Number.isNaN(deck) });
          if (flyFor > 0.4) note('airborne', p, { clear: Number(clear.toFixed(2)), deck: !Number.isNaN(deck) });
        }
        if (went && Math.abs(v.y - prevVy) > 4 && dt < 0.15) note('vertical jolt', p, { dvy: Number((v.y - prevVy).toFixed(1)) });
        prevVy = v.y;
        hist.push([now, fwd]);
        while (hist.length > 2 && now - hist[1][0] > 1000) hist.shift();
        if (went && fwd < 2 && hist[0][1] > 5) note('stopped abruptly', p, { from: Number(hist[0][1].toFixed(1)) });
        stoppedFor = went && fwd < 1 ? stoppedFor + dt : 0;
        if (stoppedFor > 2) break;
      }
      Object.assign(ctl, { on: true, throttle: 0, brake: 1, steer: 0, handbrake: true });
      const lost = health0 - a.health.health;
      if (lost > 0.5) out.incidents.push({ kind: 'impact', health: Number(lost.toFixed(1)), along: Math.round(out.along) });
      a.health.reset();
      out.along = Math.round(out.along);
      out.maxDev = Number(out.maxDev.toFixed(1));
      out.minClear = Number(out.minClear.toFixed(2));
      out.maxClear = Number(out.maxClear.toFixed(2));
      return out;
    }, [rt.pts, speed]);
    const name = rt.road.name || classes[rt.road.cls].name;
    const drive = { road: name, roadId: rt.road.id, class: classes[rt.road.cls].name, ...d };
    if (d.along < d.length - 20 && !d.incidents.length) d.incidents.push({ kind: `did not get through (${d.along}/${d.length} m, off the route by ${d.maxDev} m)`, along: d.along });
    res.drives.push(drive);
    for (const [n, inc] of d.incidents.entries()) {
      incidents++;
      // A chase view from 15 m before the incident.
      const k = Math.max(0, Math.min(rt.pts.length - 2, Math.round((inc.along - 15) / 2)));
      await place(rt.pts[k], rt.pts[k + 1]);
      await settle(600);
      inc.shot = `test-results/ic-${String(si + 1).padStart(2, '0')}-${res.drives.length}-${n + 1}.png`;
      await page.screenshot({ path: inc.shot });
    }
    console.log(`   ${name.padEnd(24)} ${String(d.along).padStart(4)}/${d.length} m  clear ${d.minClear}..${d.maxClear}  dev ${d.maxDev}${d.incidents.length ? '  <- ' + d.incidents.map((i) => `${i.kind}${i.x ? ` at ${i.x},${i.z}` : ''}`).join('; ') : ''}`);
  }
}
await browser.close();
writeFileSync('test-results/interchange-check.json', JSON.stringify({ region, url: url.href, box, sites: results, pageErrors }, null, 1));
const drives = results.reduce((n, r) => n + r.drives.length, 0);
console.log(`\n${incidents} incident(s) in ${drives} drives at ${results.length} sites; details in test-results/interchange-check.json`);
if (pageErrors.length) console.log(`page errors: ${pageErrors.slice(0, 5).join(' | ')}`);
process.exit(incidents ? 1 : 0);
