/**
 * Driving test of how road lines are combined along a highway, with the dev server running:
 *   node scripts/highway-drive.mjs [--url http://localhost:5173/] [--region sw]
 *        [--from lat,lon] [--to lat,lon] [--via "lat,lon;lat,lon"] [--offline] [--max-km 60] [--speed 25]
 *
 * 1. Route: the shortest path over the major roads (register and OSM, one-way carriageways,
 *    ramps and roundabouts only along their direction) between two points, by default from
 *    Reykjavík (Höfðabakki) over Hellisheiði to Ingólfsfjall, west of Selfoss.
 * 2. Offline, every 2 m along it: the width of road surface across the route (the union of the
 *    carriageways of every road running about parallel to it, at their driven half widths, as the
 *    game draws them). Flags a GAP (the route point on no road), a WAIST (the width dips by more
 *    than 2.5 m and recovers within 200 m) and a STEP (the width jumps by more than 3 m within 8 m).
 * 3. In the browser: the car drives the route at up to `speed` m/s (slower in bends) with a
 *    steering controller, keeping right on two-way roads (by the drawn surfaces' real widths where
 *    the region has them). Logs stretches where a wheel is off the road surface while the car is
 *    on the route line, vertical jolts (the physics surface steps), stops and impacts, and takes a
 *    chase-view screenshot at every flagged place.
 *
 * Writes test-results/highway/report.json and the screenshots there; prints a summary.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import proj4 from 'proj4';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const region = opt('region', 'sw');
const offline = args.includes('--offline');
const maxKm = Number(opt('max-km', '200'));
const topSpeed = Number(opt('speed', '25'));
const [fromLat, fromLon] = opt('from', '64.1196,-21.8126').split(',').map(Number);
const [toLat, toLon] = opt('to', '63.9560,-21.0560').split(',').map(Number);
const out = 'test-results/highway';
mkdirSync(out, { recursive: true });

// ---------------------------------------------------------------- roads

const base = `public/terrain/${region}`;
const manifest = JSON.parse(readFileSync(`${base}/manifest.json`, 'utf8'));
const classes = manifest.roads.classes;
const half = (c) => (classes[c]?.width ?? 6) / 2;
const proj = proj4('EPSG:4326', manifest.crs.proj4);
const toGrid = (lat, lon) => {
  const [e, n] = proj.forward([lon, lat]);
  return [e - manifest.grid.originX, manifest.grid.originY - n];
};
const toLatLon = (x, z) => {
  const [lon, lat] = proj.inverse([x + manifest.grid.originX, manifest.grid.originY - z]);
  return `${lat.toFixed(5)},${lon.toFixed(5)}`;
};
const decode = (path) => {
  const buf = readFileSync(path);
  return JSON.parse((buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString('utf8'));
};
// Classes the route may use, with a cost factor (prefer the highway), and the directed ones.
const COST = { motorway: 1, trunk_wide: 1, trunk: 1, paved: 1.4, oneway_1: 1, oneway_2: 1, oneway_3: 1, ramp: 1.3, roundabout: 1, roundabout_2: 1, street_main: 2.5 };
const DIRECTED = /^(oneway_|roundabout|ramp)/;
const roads = [];
{
  const seen = new Set();
  for (const f of readdirSync(`${base}/roads`)) {
    const raw = decode(`${base}/roads/${f}`);
    for (const r of raw.roads) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const pts = [];
      let x = 0, z = 0;
      for (let i = 0; i + 1 < r.p.length; i += 2) {
        x += r.p[i] / 10;
        z += r.p[i + 1] / 10;
        const last = pts.at(-1);
        if (last && last[0] === x && last[1] === z) continue;
        // Densify to 10 m: route nodes and nearest points.
        if (last) {
          const n = Math.ceil(Math.hypot(x - last[0], z - last[1]) / 10);
          for (let k = 1; k < n; k++) pts.push([last[0] + ((x - last[0]) * k) / n, last[1] + ((z - last[1]) * k) / n]);
        }
        pts.push([x, z]);
      }
      if (pts.length < 2) continue;
      const name = classes[r.c]?.name ?? String(r.c);
      roads.push({ id: r.id, cls: r.c, cname: name, name: r.n >= 0 ? raw.names[r.n] : '', pts, directed: DIRECTED.test(name), cost: COST[name] });
    }
  }
}
const CELL = 40;
const hkey = (cx, cz) => cx * 100000 + cz;
const segHash = new Map();
roads.forEach((r, ri) => {
  for (let k = 0; k + 1 < r.pts.length; k++) {
    const [ax, az] = r.pts[k], [bx, bz] = r.pts[k + 1];
    for (let cz = Math.floor(Math.min(az, bz) / CELL); cz <= Math.floor(Math.max(az, bz) / CELL); cz++) {
      for (let cx = Math.floor(Math.min(ax, bx) / CELL); cx <= Math.floor(Math.max(ax, bx) / CELL); cx++) {
        const kk = hkey(cx, cz);
        if (!segHash.has(kk)) segHash.set(kk, []);
        segHash.get(kk).push(ri, k);
      }
    }
  }
});
/** Segments near (x, z): [road index, segment index] pairs, each once. */
const segsNear = (x, z, radius) => {
  const res = [], seen = new Set();
  for (let cz = Math.floor((z - radius) / CELL); cz <= Math.floor((z + radius) / CELL); cz++) {
    for (let cx = Math.floor((x - radius) / CELL); cx <= Math.floor((x + radius) / CELL); cx++) {
      const list = segHash.get(hkey(cx, cz));
      if (!list) continue;
      for (let i = 0; i < list.length; i += 2) {
        const s = list[i] * 1e5 + list[i + 1];
        if (!seen.has(s)) { seen.add(s); res.push(list[i], list[i + 1]); }
      }
    }
  }
  return res;
};
const nearestOn = (r, k, x, z) => {
  const [ax, az] = r.pts[k], [bx, bz] = r.pts[k + 1];
  const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
  return [Math.hypot(x - ax - dx * t, z - az - dz * t), t];
};

// ---------------------------------------------------------------- route

const nodeOf = [];
const nodeBase = roads.map((r, ri) => {
  const b = nodeOf.length;
  for (let k = 0; k < r.pts.length; k++) nodeOf.push([ri, k]);
  return b;
});
const edges = Array.from({ length: nodeOf.length }, () => []);
const link = (a, b, w) => edges[a].push(b, w);
roads.forEach((r, ri) => {
  if (!r.cost) return;
  for (let k = 0; k + 1 < r.pts.length; k++) {
    const w = Math.hypot(r.pts[k + 1][0] - r.pts[k][0], r.pts[k + 1][1] - r.pts[k][1]) * r.cost;
    link(nodeBase[ri] + k, nodeBase[ri] + k + 1, w);
    if (!r.directed) link(nodeBase[ri] + k + 1, nodeBase[ri] + k, w);
  }
});
// Each road end joins the nearest point of every other route road it lies on (or a few metres off).
roads.forEach((r, ri) => {
  if (!r.cost) return;
  for (const e of [0, r.pts.length - 1]) {
    const [x, z] = r.pts[e];
    const best = new Map();
    const near = segsNear(x, z, 12);
    for (let i = 0; i < near.length; i += 2) {
      const qi = near[i], k = near[i + 1], q = roads[qi];
      if (qi === ri || !q.cost) continue;
      const [d, t] = nearestOn(q, k, x, z);
      if (d > half(q.cls) + 2) continue;
      if (!best.has(qi) || d < best.get(qi)[0]) best.set(qi, [d, t < 0.5 ? k : k + 1]);
    }
    for (const [qi, [d, k]] of best) {
      const a = nodeBase[ri] + e, b = nodeBase[qi] + k, w = d + 1;
      if (!r.directed || e === r.pts.length - 1) link(a, b, w);
      if (!r.directed || e === 0) link(b, a, w);
    }
  }
});
const nearestNode = (x, z) => {
  for (let radius = 60; radius <= 2000; radius *= 2) {
    let best = Infinity, node = -1;
    const near = segsNear(x, z, radius);
    for (let i = 0; i < near.length; i += 2) {
      const r = roads[near[i]];
      if (!r.cost || r.cname === 'street_main') continue;
      for (const k of [near[i + 1], near[i + 1] + 1]) {
        const d = Math.hypot(r.pts[k][0] - x, r.pts[k][1] - z);
        if (d < best) { best = d; node = nodeBase[near[i]] + k; }
      }
    }
    if (node >= 0) return [node, best];
  }
  return [-1, Infinity];
};
/** Shortest path (Dijkstra, binary heap) from node src to the nearest of the nodes `dsts`: the
 *  nodes, or null. */
const shortest = (src, dsts) => {
  const targets = new Set(dsts);
  let dst = -1;
  const dist = new Float64Array(nodeOf.length).fill(Infinity), prev = new Int32Array(nodeOf.length).fill(-1);
  const heap = [];
  const push = (d, n) => {
    heap.push([d, n]);
    for (let i = heap.length - 1; i > 0;) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      for (let i = 0; ;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  dist[src] = 0;
  push(0, src);
  while (heap.length) {
    const [d, n] = pop();
    if (d > dist[n]) continue;
    if (targets.has(n)) { dst = n; break; }
    const es = edges[n];
    for (let i = 0; i < es.length; i += 2) {
      const nd = d + es[i + 1];
      if (nd < dist[es[i]]) { dist[es[i]] = nd; prev[es[i]] = n; push(nd, es[i]); }
    }
  }
  if (dst < 0) return null;
  const chain = [];
  for (let n = dst; n >= 0; n = prev[n]) chain.push(n);
  return chain.reverse();
};
// Start, waypoints (--via "lat,lon;lat,lon") and end; each leg is a shortest path.
const stops = [[fromLat, fromLon], ...opt('via', '').split(';').filter(Boolean).map((v) => v.split(',').map(Number)), [toLat, toLon]];
const chain = [];
let prevNode = -1;
for (const [lat, lon] of stops) {
  const [gx, gz] = toGrid(lat, lon);
  const [nearest, d] = nearestNode(gx, gz);
  if (nearest < 0) throw new Error(`no route road within 2 km of ${lat},${lon}`);
  if (d > 50) console.log(`  ${lat},${lon} is ${d.toFixed(0)} m from the nearest route road`);
  // Every route node within 40 m of the nearest (either carriageway, either direction).
  const [nr, nk] = nodeOf[nearest], [cx, cz] = roads[nr].pts[nk];
  const cands = [];
  const near = segsNear(cx, cz, 40);
  for (let i = 0; i < near.length; i += 2) {
    const r = roads[near[i]];
    if (!r.cost) continue;
    for (const k of [near[i + 1], near[i + 1] + 1]) if (Math.hypot(r.pts[k][0] - cx, r.pts[k][1] - cz) <= 40) cands.push(nodeBase[near[i]] + k);
  }
  let node = nearest;
  if (prevNode >= 0) {
    const leg = shortest(prevNode, cands);
    if (!leg) throw new Error(`no route to ${lat},${lon}`);
    node = leg.at(-1);
    const [ra, ka] = nodeOf[prevNode], [rb, kb] = nodeOf[node];
    let len = 0;
    for (let k = 1; k < leg.length; k++) {
      const [r1, k1] = nodeOf[leg[k - 1]], [r2, k2] = nodeOf[leg[k]];
      len += Math.hypot(roads[r2].pts[k2][0] - roads[r1].pts[k1][0], roads[r2].pts[k2][1] - roads[r1].pts[k1][1]);
    }
    const crow = Math.hypot(roads[rb].pts[kb][0] - roads[ra].pts[ka][0], roads[rb].pts[kb][1] - roads[ra].pts[ka][1]);
    console.log(`  leg to ${lat},${lon}: ${(len / 1000).toFixed(1)} km (${(crow / 1000).toFixed(1)} km as the crow flies)`);
    chain.push(...(chain.length ? leg.slice(1) : leg));
  }
  prevNode = node;
}
// Route points every 2 m, with the road each lies on.
const route = [];
for (let i = 0; i + 1 < chain.length; i++) {
  const [ra, ka] = nodeOf[chain[i]], [rb, kb] = nodeOf[chain[i + 1]];
  const a = roads[ra].pts[ka], b = roads[rb].pts[kb];
  const n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
  for (let k = 0; k < n; k++) route.push({ x: a[0] + ((b[0] - a[0]) * k) / n, z: a[1] + ((b[1] - a[1]) * k) / n, road: ra === rb ? ra : rb });
}
for (let i = 0; i < route.length; i++) route[i].s = i ? route[i - 1].s + Math.hypot(route[i].x - route[i - 1].x, route[i].z - route[i - 1].z) : 0;
while (route.length && route.at(-1).s > maxKm * 1000) route.pop();
const total = route.at(-1).s;
const names = [...new Set(route.map((p) => roads[p.road].name || roads[p.road].cname))];
console.log(`route: ${(total / 1000).toFixed(1)} km, ${route.length} points, along ${names.slice(0, 12).join(', ')}`);
// Tangents (±6 m, smoothing the joins).
for (let i = 0; i < route.length; i++) {
  const a = route[Math.max(0, i - 3)], b = route[Math.min(route.length - 1, i + 3)];
  const l = Math.hypot(b.x - a.x, b.z - a.z) || 1;
  route[i].tx = (b.x - a.x) / l;
  route[i].tz = (b.z - a.z) / l;
}

// ---------------------------------------------------------------- offline: road width across the route

const findings = [];
const widths = new Float64Array(route.length);
const uncovered = new Uint8Array(route.length);
for (let i = 0; i < route.length; i++) {
  const p = route[i];
  const nx = -p.tz, nz = p.tx; // right of the direction of travel (x east, z south)
  const near = segsNear(p.x, p.z, 30);
  const cand = [];
  for (let j = 0; j < near.length; j += 2) {
    const r = roads[near[j]], k = near[j + 1];
    const [ax, az] = r.pts[k], [bx, bz] = r.pts[k + 1];
    const l = Math.hypot(bx - ax, bz - az) || 1;
    if (Math.abs(((bx - ax) * p.tx + (bz - az) * p.tz) / l) < Math.cos(Math.PI / 6)) continue; // crossing roads
    cand.push(near[j], k);
  }
  const covered = (u) => {
    const x = p.x + nx * u, z = p.z + nz * u;
    for (let j = 0; j < cand.length; j += 2) if (nearestOn(roads[cand[j]], cand[j + 1], x, z)[0] <= half(roads[cand[j]].cls)) return true;
    return false;
  };
  if (!covered(0)) { uncovered[i] = 1; widths[i] = 0; continue; }
  let L = 0, R = 0;
  while (L > -30 && covered(L - 0.25)) L -= 0.25;
  while (R < 30 && covered(R + 0.25)) R += 0.25;
  widths[i] = R - L;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
const roadsAt = (i) => {
  const p = route[i], near = segsNear(p.x, p.z, 20), seen = new Set(), res = [];
  for (let j = 0; j < near.length; j += 2) {
    const r = roads[near[j]];
    if (seen.has(r.id) || nearestOn(r, near[j + 1], p.x, p.z)[0] > half(r.cls) + 8) continue;
    seen.add(r.id);
    res.push(`${r.id} ${r.cname}${r.name ? ` ${r.name}` : ''}`);
  }
  return res;
};
const flag = (kind, i, detail) => {
  const p = route[i], last = findings.findLast((f) => f.kind === kind);
  if (last && p.s - last.s < 60) return; // one per place
  findings.push({ kind, s: Math.round(p.s), x: Math.round(p.x), z: Math.round(p.z), latlon: toLatLon(p.x, p.z), detail, roads: roadsAt(i) });
};
for (let i = 0; i < route.length; i++) {
  if (uncovered[i]) { flag('GAP', i, 'route point on no road'); continue; }
  const w = widths[i];
  const back = [], ahead = [];
  for (let j = i - 1; j >= 0 && route[i].s - route[j].s < 60; j--) if (!uncovered[j]) back.push(widths[j]);
  for (let j = i + 1; j < route.length && route[j].s - route[i].s < 60; j++) if (!uncovered[j]) ahead.push(widths[j]);
  if (back.length > 10 && ahead.length > 10) {
    const wb = median(back), wa = median(ahead);
    // A waist: narrower than both sides by 2.5 m (the sides' widths about equal: not a lane ending).
    if (w < Math.min(wb, wa) - 2.5) flag('WAIST', i, `width ${w.toFixed(1)} m between ${wb.toFixed(1)} and ${wa.toFixed(1)} m`);
  }
  const a = i >= 4 ? widths[i - 4] : NaN, b = i + 4 < route.length ? widths[i + 4] : NaN;
  if (!uncovered[i - 4] && !uncovered[i + 4] && Math.abs(b - a) > 3) flag('STEP', i, `width ${a.toFixed(1)} → ${b.toFixed(1)} m within 16 m`);
}
console.log(`offline: ${findings.length} findings (${['GAP', 'WAIST', 'STEP'].map((k) => `${findings.filter((f) => f.kind === k).length} ${k}`).join(', ')})`);
for (const f of findings) console.log(`  ${f.kind.padEnd(5)} ${(f.s / 1000).toFixed(2).padStart(6)} km  ${f.x},${f.z}  ${f.latlon}  ${f.detail}  [${f.roads.slice(0, 4).join('; ')}]`);
const report = { region, from: [fromLat, fromLon], to: [toLat, toLon], km: Number((total / 1000).toFixed(2)), roads: names, findings, drive: null };
writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 1));
if (offline) process.exit(0);

// ---------------------------------------------------------------- the drive

const { chromium } = await import('playwright-core');
const url = new URL(opt('url', 'http://localhost:5173/'));
for (const [k, v] of [['menu', '0'], ['region', region], ['mute', '1'], ['quality', 'high'], ['resume', '0'], ['time', '13'], ['weather', 'clear'], ['season', 'summer']]) {
  if (!url.searchParams.has(k)) url.searchParams.set(k, v);
}
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => m.type() === 'error' && pageErrors.push(m.text()));
await page.goto(url.href);
await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 120000 });
// The drawn road surfaces (src/terrain/surfaces.ts), where the region has them: the driven half
// width right of the line is the real one there, not the class's.
const { parseSurfaceTile, SurfaceIndex, surfaceKey, SURFACE_OUTER } = await import('../src/terrain/surfaces.ts');
let surf = null;
if (manifest.surfaces) {
  const sm = manifest.surfaces, file = { tiles: new Map() };
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const p of route) { x0 = Math.min(x0, p.x); z0 = Math.min(z0, p.z); x1 = Math.max(x1, p.x); z1 = Math.max(z1, p.z); }
  for (const [tx, tz] of sm.tiles) {
    if ((tx + 1) * sm.baseSize < x0 - 50 || tx * sm.baseSize > x1 + 50 || (tz + 1) * sm.baseSize < z0 - 50 || tz * sm.baseSize > z1 + 50) continue;
    const raw = JSON.parse(gunzipSync(readFileSync(`${base}/${sm.path.replace('{x}', tx).replace('{y}', tz)}`)).toString('utf8'));
    file.tiles.set(surfaceKey(tx, tz), parseSurfaceTile(tx, tz, raw));
  }
  surf = new SurfaceIndex(file, sm.baseSize);
}
/** How far the drawn paved or gravel surface reaches right (side 1) or left (-1) of route point p
 *  (m), NaN where none is drawn under it. */
const edge = (p, max, side) => {
  if (!surf) return NaN;
  for (let u = 0; u <= max; u += 0.25) {
    if (!(surf.at(p.x - p.tz * u * side, p.z + p.tx * u * side) && surf.surface !== SURFACE_OUTER)) return u === 0 ? NaN : u - 0.125;
  }
  return max;
};
// The path to follow: keep right on two-way roads (half the class's half width, nearer the line
// where the drawn surface is narrower), the middle of the carriageway on one-way ones (the road
// line may lie off it); smoothed over about 30 m so that the car does not weave.
const offs = route.map((p) => {
  const r = roads[p.road], max = half(r.cls) + 4;
  const right = edge(p, max, 1);
  if (r.directed) {
    const left = edge(p, max, -1);
    return Number.isFinite(right) && Number.isFinite(left) && right < max && left < max ? (right - left) / 2 : 0;
  }
  // (Not further left than the class's lane: a 2+1 road's barrier stands near its line.)
  return Number.isFinite(right) && right > 1.5 ? Math.min(half(r.cls) / 2, right - 1.2) : half(r.cls) / 2;
});
const path = route.map((p, i) => {
  let sum = 0, n = 0;
  for (let k = Math.max(0, i - 7); k <= Math.min(route.length - 1, i + 7); k++) { sum += offs[k]; n++; }
  const off = sum / n;
  return [Number((p.x - p.tz * off).toFixed(2)), Number((p.z + p.tx * off).toFixed(2)), Number(p.s.toFixed(1))];
});
/** Installs the driving controller in the page, starting at path index `from`. */
const install = (from) => page.evaluate(([P, top, from]) => {
  const a = window.app;
  document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '#place { display: none !important; }' }));
  const ctl = { throttle: 0, brake: 1, steer: 0 };
  a.__drive ??= a.input.drive;
  a.input.drive = function (o) { o.throttle = ctl.throttle; o.brake = ctl.brake; o.steer = ctl.steer; o.handbrake = false; return o; };
  // Grid metres; the scene origin moves with the car (read a.roads.offsetX/Z each time).
  const L = P;
  const st = (a.__hw = { idx: from, s: P[from][2], dev: 0, speed: 0, offRoad: [], jolts: [], stops: [], done: false, health0: a.health.health, log: [] });
  const body = a.vehicle.body;
  let vyPrev = 0, offFrom = -1, offAt = null, offDev = 0, slow = 0, tPrev = performance.now(), grace = 0;
  const place = (i) => {
    grace = 1.5; // seconds of driving before the checks resume (the car settles)
    const q = L[Math.min(L.length - 1, i + 3)];
    a.placeVehicle(L[i][0] - a.roads.offsetX, L[i][1] - a.roads.offsetZ, Math.atan2(q[0] - L[i][0], -(q[1] - L[i][1])));
    st.launch = true; // set the speed once the placement has happened (it waits for the tiles)
  };
  place(from);
  st.timer = setInterval(() => {
    const now = performance.now(), dt = (now - tPrev) / 1000;
    tPrev = now;
    if (st.done || a.paused || a.pendingPlace.active) { ctl.throttle = 0; ctl.brake = 1; return; }
    if (st.launch) {
      st.launch = false;
      const h = a.vehicle.heading;
      body.setLinvel({ x: Math.sin(h) * 12, y: 0, z: -Math.cos(h) * 12 }, true);
    }
    grace = Math.max(0, grace - dt);
    const ox = a.roads.offsetX, oz = a.roads.offsetZ, b = body.translation();
    const p = { x: b.x + ox, y: b.y, z: b.z + oz }; // grid metres
    let best = Infinity;
    for (let k = Math.max(0, st.idx - 5); k < Math.min(L.length, st.idx + 40); k++) {
      const d = Math.hypot(L[k][0] - p.x, L[k][1] - p.z);
      if (d < best) { best = d; st.idx = k; }
    }
    st.dev = best;
    st.s = L[st.idx][2];
    if (st.idx >= L.length - 3) { st.done = true; ctl.throttle = 0; ctl.brake = 1; return; }
    const speed = (st.speed = a.vehicle.forwardSpeed);
    // Lookahead grows with speed; the speed limit from the sharpest bend in the next 120 m.
    const look = Math.max(8, speed * 0.8);
    let t = st.idx;
    while (t + 1 < L.length && L[t][2] - st.s < look) t++;
    let want = Math.atan2(L[t][0] - p.x, -(L[t][1] - p.z));
    let err = Math.atan2(Math.sin(want - a.vehicle.heading), Math.cos(want - a.vehicle.heading));
    ctl.steer = Math.max(-1, Math.min(1, -err * 2.5 * Math.min(1, 12 / Math.max(12, speed))));
    let limit = top;
    for (let k = st.idx; k + 20 < L.length && L[k][2] - st.s < 120; k += 5) {
      const A = L[k], B = L[k + 10], C = L[k + 20];
      const h1 = Math.atan2(B[0] - A[0], -(B[1] - A[1])), h2 = Math.atan2(C[0] - B[0], -(C[1] - B[1]));
      const turn = Math.abs(Math.atan2(Math.sin(h2 - h1), Math.cos(h2 - h1)));
      const R = (C[2] - A[2]) / 2 / Math.max(1e-3, turn);
      limit = Math.min(limit, Math.sqrt(3.5 * R) + Math.max(0, (L[k][2] - st.s) * 0.12));
    }
    ctl.throttle = speed < limit - 1 ? 1 : 0;
    ctl.brake = speed > limit + 2 ? Math.min(1, (speed - limit) / 6) : 0;
    // A wheel off the road surface while the car is on the route line: a gap between road lines.
    const on = a.roadShare;
    if (on < 1 && best < 1.5 && !grace) {
      if (offFrom < 0) { offFrom = st.s; offAt = [Math.round(p.x), Math.round(p.z)]; offDev = 0; }
      offDev = Math.max(offDev, best);
    }
    else if (offFrom >= 0) {
      if (st.s - offFrom >= 2) st.offRoad.push({ s: Math.round(offFrom), to: Math.round(st.s), x: offAt[0], z: offAt[1], dev: Number(offDev.toFixed(1)) });
      offFrom = -1;
    }
    // A jolt: the vertical speed changes by over 1.5 m/s within a tick (a step in the surface).
    const vy = body.linvel().y;
    if (!grace && dt > 0 && dt < 0.2 && Math.abs(vy - vyPrev) > 1.5 && speed > 5) st.jolts.push({ s: Math.round(st.s), x: Math.round(p.x), z: Math.round(p.z), dvy: Number((vy - vyPrev).toFixed(1)), speed: Math.round(speed) });
    vyPrev = vy;
    // Stuck (or far off the route): note it, and go on 30 m further.
    slow = speed < 2 ? slow + dt : 0;
    if (!grace && (slow > 3 || best > 12)) {
      st.stops.push({ s: Math.round(st.s), x: Math.round(p.x), z: Math.round(p.z), why: slow > 3 ? 'stopped' : `left the route by ${best.toFixed(0)} m`, health: Number(a.health.health.toFixed(0)) });
      slow = 0;
      let k = st.idx;
      while (k + 1 < L.length && L[k][2] - st.s < 30) k++;
      st.idx = k;
      place(k);
      a.health.reset();
    }
  }, 50);
}, [path, topSpeed, from]);
await install(0);

// Screenshots: at each finding, 40 m before it, and every 2 km.
const shots = [];
const wantShot = findings.map((f) => ({ s: Math.max(0, f.s - 40), tag: `${f.kind.toLowerCase()}-${(f.s / 1000).toFixed(2)}km` }));
for (let s = 2000; s < total; s += 2000) wantShot.push({ s, tag: `view-${(s / 1000).toFixed(0)}km` });
wantShot.sort((a, b) => a.s - b.s);
const t0 = Date.now();
let lastS = -1, lastMove = Date.now(), lastPrint = 0, lastIdx = 0, reloads = 0;
// Events of earlier page lives (the dev server reloads the page when a source file changes).
const kept = { offRoad: [], jolts: [], stops: [] };
let live = { offRoad: [], jolts: [], stops: [] };
while (true) {
  await page.waitForTimeout(250);
  const st = await page.evaluate(() => {
    const h = window.app?.__hw;
    return h ? { s: h.s, idx: h.idx, speed: h.speed, dev: h.dev, done: h.done, offRoad: h.offRoad, jolts: h.jolts, stops: h.stops } : null;
  }).catch(() => null);
  if (!st) {
    // The page reloaded: keep what was found, wait for the game and go on from the last place.
    for (const k of Object.keys(kept)) kept[k].push(...live[k]);
    live = { offRoad: [], jolts: [], stops: [] };
    reloads++;
    console.log(`  the page reloaded at ${(lastS / 1000).toFixed(2)} km: resuming`);
    await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 120000 });
    await install(lastIdx);
    lastMove = Date.now();
    continue;
  }
  live = { offRoad: st.offRoad, jolts: st.jolts, stops: st.stops };
  lastIdx = st.idx;
  while (wantShot.length && st.s >= wantShot[0].s) {
    const w = wantShot.shift();
    if (st.s - w.s > 200) continue; // passed while teleporting
    const file = `${out}/${w.tag}.png`;
    await page.screenshot({ path: file });
    shots.push(file);
  }
  if (st.s > lastS + 1) { lastS = st.s; lastMove = Date.now(); }
  if (Date.now() - lastPrint > 30000) {
    lastPrint = Date.now();
    console.log(`  ${(st.s / 1000).toFixed(1)} / ${(total / 1000).toFixed(1)} km, ${(st.speed * 3.6).toFixed(0)} km/h, ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  }
  if (st.done || Date.now() - lastMove > 60000) break;
}
const end = await page.evaluate(() => {
  const h = window.app.__hw;
  clearInterval(h.timer);
  return { offRoad: h.offRoad, jolts: h.jolts, stops: h.stops, reached: Math.round(h.s), done: h.done };
});
const drive = { offRoad: [...kept.offRoad, ...end.offRoad], jolts: [...kept.jolts, ...end.jolts], stops: [...kept.stops, ...end.stops], reached: end.reached, done: end.done, reloads };
drive.minutes = Number(((Date.now() - t0) / 60000).toFixed(1));
drive.screenshots = shots;
drive.pageErrors = pageErrors;
await browser.close();
report.drive = drive;
writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 1));
console.log(`drive: ${(drive.reached / 1000).toFixed(1)} of ${(total / 1000).toFixed(1)} km in ${drive.minutes} min${drive.done ? '' : ' (did not finish)'}`);
console.log(`  off the road surface on the route line: ${drive.offRoad.length}${drive.offRoad.map((o) => `\n    ${(o.s / 1000).toFixed(2)}–${(o.to / 1000).toFixed(2)} km from ${o.x},${o.z} (off the line ≤ ${o.dev} m) ${toLatLon(o.x, o.z)}`).join('')}`);
console.log(`  jolts: ${drive.jolts.length}${drive.jolts.map((j) => `\n    ${(j.s / 1000).toFixed(2)} km at ${j.x},${j.z} ${toLatLon(j.x, j.z)}: Δvy ${j.dvy} m/s at ${j.speed} m/s`).join('')}`);
console.log(`  stops: ${drive.stops.length}${drive.stops.map((j) => `\n    ${(j.s / 1000).toFixed(2)} km at ${j.x},${j.z} ${toLatLon(j.x, j.z)}: ${j.why} (health ${j.health})`).join('')}`);
console.log(`  page errors: ${JSON.stringify(pageErrors)}`);
console.log(`report: ${out}/report.json, ${shots.length} screenshots`);
