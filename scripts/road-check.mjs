/**
 * Browser check of road realism at sampled places, with the dev server running:
 *   node scripts/road-check.mjs [--url http://localhost:5173/] [--region sw] [--count 12] [--seed 1]
 *        [--kinds junction,ramp,roundabout,rail] [--at "x,z;x,z"] [--top 85]
 *
 * Reads the region's road and guard-rail files offline and finds candidate sites: junctions (3+
 * arms meet), ramps (a road joining another at under 35°: on/off-ramps, merges), roundabouts
 * (short curved pieces fitting one circle of radius 10–40 m) and rail sites (a surveyed rail that
 * crosses a road centreline, or a rail within 15 m of a junction or ramp). Picks `count` of them
 * with a seeded RNG (about two thirds in the densest town area), plus any --at sites (grid metres,
 * x east, z south, as in the road files).
 *
 * At each site: a near-vertical view from above (test-results/road-<i>-<kind>-top.png, about
 * 100 × 175 m, north up) and the game's chase view from an approach road
 * (road-<i>-<kind>-drive.png); the guard rails as the game placed them are checked against the
 * road centrelines; then the car drives the approach road through the site at about 10 m/s with
 * a simple steering controller. A car stopped abruptly with the throttle on (a rail or invisible
 * collider in the way), a health loss or rails crossing a carriageway mark the site suspicious.
 * Everything goes to test-results/road-check.json. Exit code 0 (1 only if the page fails to start).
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
const count = Number(opt('count', '12'));
const seed = Number(opt('seed', '1'));
const kinds = opt('kinds', 'junction,ramp,roundabout,rail').split(',').filter(Boolean);
const atSites = (opt('at', '') || '').split(';').filter(Boolean).map((s) => s.split(',').map(Number));
const topHeight = Number(opt('top', '85'));

// ---------------------------------------------------------------- offline data

const base = `public/terrain/${region}`;
const manifest = JSON.parse(readFileSync(`${base}/manifest.json`, 'utf8'));
const classes = manifest.roads.classes;
const clsName = (c) => classes[c]?.name ?? String(c);
const clsWidth = (c) => classes[c]?.width ?? 6;
const MINOR = new Set(['track', 'track_rough', 'street_service', 'gravel_narrow']);
const MAJOR = new Set(['motorway', 'trunk_wide', 'trunk', 'paved', 'street_main']);
const decodeFile = (path) => {
  const buf = readFileSync(path);
  return JSON.parse((buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString('utf8'));
};

/** Roads by id (a road is in the file of every root tile it touches), polylines in grid metres. */
const roads = [];
const bridgePts = [];
{
  const seen = new Set();
  for (const f of readdirSync(`${base}/roads`)) {
    const raw = decodeFile(`${base}/roads/${f}`);
    for (const r of raw.roads) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const xs = [], zs = [];
      let x = 0, z = 0;
      for (let i = 0; i + 1 < r.p.length; i += 2) {
        x += r.p[i];
        z += r.p[i + 1];
        if (xs.length && x / 10 === xs.at(-1) && z / 10 === zs.at(-1)) continue;
        xs.push(x / 10);
        zs.push(z / 10);
      }
      if (xs.length < 2) continue;
      const cum = [0];
      for (let k = 1; k < xs.length; k++) cum.push(cum[k - 1] + Math.hypot(xs[k] - xs[k - 1], zs[k] - zs[k - 1]));
      roads.push({ id: r.id, cls: r.c, name: r.n >= 0 ? raw.names[r.n] ?? '' : '', xs, zs, cum, len: cum.at(-1), ring: false });
    }
    for (const b of raw.bridges ?? []) {
      let bx = 0, bz = 0;
      for (let i = 0; i + 2 < b.p.length; i += 3) bridgePts.push([(bx += b.p[i]) / 10, (bz += b.p[i + 1]) / 10]);
    }
  }
}
const rails = [];
{
  const seen = new Set();
  let files = [];
  try { files = readdirSync(`${base}/rails`); } catch { /* no rails */ }
  for (const f of files) {
    const raw = decodeFile(`${base}/rails/${f}`);
    for (const r of raw.rails) {
      if (seen.has(r[0])) continue;
      seen.add(r[0]);
      const pts = [];
      for (let k = 3; k + 1 < r.length; k += 2) pts.push([r[k] / 10, r[k + 1] / 10]);
      if (pts.length >= 2) rails.push({ id: r[0], kind: raw.kinds[r[1]], median: r[2] === 1, pts });
    }
  }
}
const places = (() => {
  try { return decodeFile(`${base}/places.json`).places; } catch { return []; }
})();

// Spatial hashes: road segments, bridge points.
const CELL = 50;
const key = (cx, cz) => `${cx},${cz}`;
const segHash = new Map();
roads.forEach((r, ri) => {
  for (let k = 0; k + 1 < r.xs.length; k++) {
    const cx0 = Math.floor(Math.min(r.xs[k], r.xs[k + 1]) / CELL), cx1 = Math.floor(Math.max(r.xs[k], r.xs[k + 1]) / CELL);
    const cz0 = Math.floor(Math.min(r.zs[k], r.zs[k + 1]) / CELL), cz1 = Math.floor(Math.max(r.zs[k], r.zs[k + 1]) / CELL);
    for (let cz = cz0; cz <= cz1; cz++) for (let cx = cx0; cx <= cx1; cx++) {
      const kk = key(cx, cz);
      if (!segHash.has(kk)) segHash.set(kk, []);
      segHash.get(kk).push(ri, k);
    }
  }
});
const bridgeHash = new Map();
for (const p of bridgePts) {
  const kk = key(Math.floor(p[0] / CELL), Math.floor(p[1] / CELL));
  if (!bridgeHash.has(kk)) bridgeHash.set(kk, []);
  bridgeHash.get(kk).push(p);
}
const nearBridge = (x, z, r) => {
  for (let cz = Math.floor((z - r) / CELL); cz <= Math.floor((z + r) / CELL); cz++) for (let cx = Math.floor((x - r) / CELL); cx <= Math.floor((x + r) / CELL); cx++) {
    for (const p of bridgeHash.get(key(cx, cz)) ?? []) if (Math.hypot(p[0] - x, p[1] - z) < r) return true;
  }
  return false;
};
/** Segments (road index, segment index) near (x, z), each once. */
const segsNear = (x, z, r) => {
  const out = [], seen = new Set();
  for (let cz = Math.floor((z - r) / CELL); cz <= Math.floor((z + r) / CELL); cz++) for (let cx = Math.floor((x - r) / CELL); cx <= Math.floor((x + r) / CELL); cx++) {
    const l = segHash.get(key(cx, cz));
    if (!l) continue;
    for (let i = 0; i < l.length; i += 2) {
      const id = l[i] * 1e5 + l[i + 1];
      if (!seen.has(id)) { seen.add(id); out.push([l[i], l[i + 1]]); }
    }
  }
  return out;
};
/** Closest point of segment k of road r to (x, z): [distance, arc length]. */
const segDist = (r, k, x, z) => {
  const ax = r.xs[k], az = r.zs[k], dx = r.xs[k + 1] - ax, dz = r.zs[k + 1] - az, l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
  return [Math.hypot(x - ax - dx * t, z - az - dz * t), r.cum[k] + Math.sqrt(l2) * t];
};
const pointAt = (r, s) => {
  s = Math.min(r.len, Math.max(0, s));
  let k = 0;
  while (k + 2 < r.xs.length && r.cum[k + 1] < s) k++;
  const l = r.cum[k + 1] - r.cum[k], t = l > 0 ? (s - r.cum[k]) / l : 0;
  return [r.xs[k] + (r.xs[k + 1] - r.xs[k]) * t, r.zs[k] + (r.zs[k + 1] - r.zs[k]) * t];
};
/** Points every 2 m from arc length s in direction dir (±1) for up to len metres. */
const walk = (r, s, dir, len) => {
  const out = [];
  for (let d = 0; d <= len; d += 2) {
    const t = s + dir * d;
    if (t < -1e-6 || t > r.len + 1e-6) break;
    out.push(pointAt(r, t));
  }
  return out;
};
const armDir = (r, s, dir) => {
  const [ax, az] = pointAt(r, s), [bx, bz] = pointAt(r, s + dir * 12);
  const l = Math.hypot(bx - ax, bz - az) || 1;
  return [(bx - ax) / l, (bz - az) / l];
};
const angleBetween = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1]))) * 180 / Math.PI;
const segX = (ax, az, bx, bz, cx, cz, dx, dz) => {
  const rx = bx - ax, rz = bz - az, sx = dx - cx, sz = dz - cz, den = rx * sz - rz * sx;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((cx - ax) * sz - (cz - az) * sx) / den, u = ((cx - ax) * rz - (cz - az) * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [t, u] : null;
};

/** The arms at a place: every road within `radius` of (x, z), one arm per direction away from it. */
function armsAt(x, z, radius, skipRing = false) {
  const best = new Map();
  for (const [ri, k] of segsNear(x, z, radius)) {
    const r = roads[ri];
    if (skipRing && r.ring) continue;
    const [d, s] = segDist(r, k, x, z);
    if (d <= radius && (!best.has(ri) || d < best.get(ri)[0])) best.set(ri, [d, s]);
  }
  const arms = [];
  for (const [ri, [d, s]] of best) {
    const r = roads[ri];
    for (const dir of [1, -1]) {
      const avail = dir > 0 ? r.len - s : s;
      if (avail < 6) continue;
      arms.push({ ri, s, dir, avail, d, vec: armDir(r, s, dir) });
    }
  }
  return arms;
}

// ---------------------------------------------------------------- candidate sites

const junctions = [], ramps = [], roundabouts = [], railSites = [];
{
  // Events where roads touch: ends, ends on another road (T) and crossings away from bridges.
  const events = [];
  const usable = (r) => !['track', 'track_rough'].includes(clsName(r.cls));
  roads.forEach((r, ri) => {
    if (!usable(r)) return;
    for (const end of [0, 1]) {
      const x = end ? r.xs.at(-1) : r.xs[0], z = end ? r.zs.at(-1) : r.zs[0];
      events.push([x, z, ri]);
      for (const [rj, k] of segsNear(x, z, 10)) {
        if (rj === ri || !usable(roads[rj])) continue;
        const [d, s] = segDist(roads[rj], k, x, z);
        if (d < Math.max(3, clsWidth(roads[rj].cls) / 2) && s > 5 && s < roads[rj].len - 5) events.push([x, z, rj]);
      }
    }
    for (let k = 0; k + 1 < r.xs.length; k++) {
      for (const [rj, m] of segsNear((r.xs[k] + r.xs[k + 1]) / 2, (r.zs[k] + r.zs[k + 1]) / 2, Math.hypot(r.xs[k + 1] - r.xs[k], r.zs[k + 1] - r.zs[k]) / 2 + 1)) {
        if (rj <= ri || !usable(roads[rj])) continue;
        const o = roads[rj];
        const hit = segX(r.xs[k], r.zs[k], r.xs[k + 1], r.zs[k + 1], o.xs[m], o.zs[m], o.xs[m + 1], o.zs[m + 1]);
        if (!hit) continue;
        const x = r.xs[k] + (r.xs[k + 1] - r.xs[k]) * hit[0], z = r.zs[k] + (r.zs[k + 1] - r.zs[k]) * hit[0];
        if (nearBridge(x, z, 30)) continue; // an overpass, not a junction
        events.push([x, z, ri], [x, z, rj]);
      }
    }
  });
  // Single-linkage clusters within 10 m.
  const parent = events.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const eh = new Map();
  events.forEach((e, i) => {
    const kk = key(Math.floor(e[0] / 10), Math.floor(e[1] / 10));
    if (!eh.has(kk)) eh.set(kk, []);
    eh.get(kk).push(i);
  });
  events.forEach((e, i) => {
    const cx = Math.floor(e[0] / 10), cz = Math.floor(e[1] / 10);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      for (const j of eh.get(key(cx + dx, cz + dz)) ?? []) if (j < i && Math.hypot(events[j][0] - e[0], events[j][1] - e[1]) < 10) parent[find(i)] = find(j);
    }
  });
  const clusters = new Map();
  events.forEach((e, i) => {
    const c = find(i);
    if (!clusters.has(c)) clusters.set(c, []);
    clusters.get(c).push(e);
  });
  for (const evs of clusters.values()) {
    const ids = new Set(evs.map((e) => e[2]));
    if (ids.size < 2) continue;
    const x = evs.reduce((a, e) => a + e[0], 0) / evs.length, z = evs.reduce((a, e) => a + e[1], 0) / evs.length;
    const arms = armsAt(x, z, 12).filter((a) => ids.has(a.ri));
    if (arms.length < 3) continue;
    const rs = [...ids].map((i) => roads[i]);
    if (rs.every((r) => MINOR.has(clsName(r.cls)))) continue;
    const site = { x, z, arms: arms.length, roadIds: [...ids] };
    junctions.push(site);
    // A ramp: an arm ending here at under 35° to an arm of another road, one of them a major road.
    let ramp = null;
    for (const a of arms) {
      const ra = roads[a.ri];
      const endsHere = a.s < 15 || ra.len - a.s < 15;
      if (!endsHere) continue;
      for (const b of arms) {
        if (b.ri === a.ri) continue;
        const ang = angleBetween(a.vec, b.vec);
        if (ang < 35 && ang > 1 && (MAJOR.has(clsName(ra.cls)) || MAJOR.has(clsName(roads[b.ri].cls)))) {
          if (!ramp || ang < ramp.angle) ramp = { angle: ang, approach: a.ri };
        }
      }
    }
    if (ramp) ramps.push({ ...site, angle: ramp.angle, approach: ramp.approach });
  }

  // Roundabouts: short curved roads fitting one circle (Kåsa fit), grouped by centre.
  const fits = [];
  roads.forEach((r, ri) => {
    if (r.len > 260 || r.xs.length < 3 || !usable(r)) return;
    const closed = Math.hypot(r.xs[0] - r.xs.at(-1), r.zs[0] - r.zs.at(-1)) < 2;
    const pts = walk(r, 0, 1, r.len);
    if (pts.length < 4) return;
    const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length, mz = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
    for (const [px, pz] of pts) {
      const u = px - mx, v = pz - mz;
      suu += u * u; svv += v * v; suv += u * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
    }
    const det = suu * svv - suv * suv;
    if (Math.abs(det) < 1e-6) return;
    const b1 = (suuu + suvv) / 2, b2 = (svvv + svuu) / 2;
    const uc = (b1 * svv - b2 * suv) / det, vc = (b2 * suu - b1 * suv) / det;
    const cx = mx + uc, cz = mz + vc;
    const rad = pts.reduce((a, p) => a + Math.hypot(p[0] - cx, p[1] - cz), 0) / pts.length;
    if (rad < 10 || rad > 40) return;
    const res = Math.sqrt(pts.reduce((a, p) => a + (Math.hypot(p[0] - cx, p[1] - cz) - rad) ** 2, 0) / pts.length);
    if (res > Math.max(1.2, rad * 0.06)) return;
    const sweep = r.len / rad * 180 / Math.PI;
    if (sweep < 40) return;
    fits.push({ ri, cx, cz, rad, sweep: closed ? 360 : sweep });
  });
  const used = new Set();
  for (const f of fits) {
    if (used.has(f)) continue;
    const group = fits.filter((g) => !used.has(g) && Math.hypot(g.cx - f.cx, g.cz - f.cz) < 6 && Math.abs(g.rad - f.rad) < 4);
    const sweep = group.reduce((a, g) => a + g.sweep, 0);
    if (sweep < 270) continue;
    for (const g of group) { used.add(g); roads[g.ri].ring = true; }
    const cx = group.reduce((a, g) => a + g.cx, 0) / group.length, cz = group.reduce((a, g) => a + g.cz, 0) / group.length;
    const rad = group.reduce((a, g) => a + g.rad, 0) / group.length;
    roundabouts.push({ x: cx, z: cz, radius: rad, roadIds: group.map((g) => g.ri) });
  }

  // Rail sites: a surveyed (non-median) rail crossing a road centreline away from bridges, and
  // rails near junctions and ramps.
  const nodes = [...junctions, ...ramps];
  const nodeHash = new Map();
  for (const n of nodes) {
    const kk = key(Math.floor(n.x / CELL), Math.floor(n.z / CELL));
    if (!nodeHash.has(kk)) nodeHash.set(kk, []);
    nodeHash.get(kk).push(n);
  }
  for (const rl of rails) {
    let crossed = false, near = null;
    for (let i = 0; i + 1 < rl.pts.length; i++) {
      const [ax, az] = rl.pts[i], [bx, bz] = rl.pts[i + 1];
      if (!crossed && !rl.median) {
        for (const [ri, k] of segsNear((ax + bx) / 2, (az + bz) / 2, Math.hypot(bx - ax, bz - az) / 2 + 1)) {
          const r = roads[ri];
          if (['track', 'track_rough'].includes(clsName(r.cls))) continue;
          const hit = segX(ax, az, bx, bz, r.xs[k], r.zs[k], r.xs[k + 1], r.zs[k + 1]);
          if (!hit) continue;
          const x = ax + (bx - ax) * hit[0], z = az + (bz - az) * hit[0];
          if (nearBridge(x, z, 25)) continue;
          railSites.push({ x, z, rail: rl.id, why: `rail ${rl.id} (${rl.kind}) crosses ${clsName(r.cls)} ${r.name || r.id} centreline in the source data` });
          crossed = true;
          break;
        }
      }
      if (!near) {
        for (const n of nodeHash.get(key(Math.floor(ax / CELL), Math.floor(az / CELL))) ?? []) {
          if (Math.hypot(n.x - ax, n.z - az) < 15) { near = n; break; }
        }
      }
    }
    if (near) railSites.push({ x: near.x, z: near.z, rail: rl.id, why: `rail ${rl.id} (${rl.kind}${rl.median ? ', median' : ''}) within 15 m of a junction` });
  }
}

// Town area: the town place with the most junctions within 8 km.
const towns = places.filter((p) => p[0] === 0);
let capital = null;
{
  let best = -1;
  for (const t of towns) {
    const n = junctions.filter((j) => Math.hypot(j.x - t[2], j.z - t[3]) < 8000).length;
    if (n > best) { best = n; capital = t; }
  }
}
const urban = (s) => capital && Math.hypot(s.x - capital[2], s.z - capital[3]) < 9000;

// Seeded selection.
let rngState = seed >>> 0 || 1;
const rand = () => {
  rngState = (rngState + 0x6d2b79f5) >>> 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pools = { junction: junctions, ramp: ramps, roundabout: roundabouts, rail: railSites };
const sites = atSites.map(([x, z]) => ({ kind: 'at', x, z }));
for (let i = 0; i < count; i++) {
  const kind = kinds[i % kinds.length];
  let pool = (pools[kind] ?? []).filter((s) => sites.every((t) => Math.hypot(t.x - s.x, t.z - s.z) > 150));
  if (kind === 'rail' && rand() < 0.5) {
    const crossing = pool.filter((s) => s.why.includes('crosses'));
    if (crossing.length) pool = crossing;
  }
  const town = pool.filter(urban), country = pool.filter((s) => !urban(s));
  const from = town.length && (rand() < 0.65 || !country.length) ? town : country;
  if (!from.length) continue;
  sites.push({ kind, ...from[Math.floor(rand() * from.length)] });
}
console.log(`${region}: ${roads.length} roads, ${rails.length} rails; candidates: ${junctions.length} junctions, ${ramps.length} ramps, ${roundabouts.length} roundabouts, ${railSites.length} rail sites (${railSites.filter((s) => s.why.includes('crosses')).length} rails crossing a road centreline in the source data); town area ${capital?.[1] ?? 'none'}`);

/** The driving route through a site: an approach arm into it and the exit with the least turn (grid metres, right lane). */
function route(site) {
  const ring = site.kind === 'roundabout';
  const arms = armsAt(site.x, site.z, ring ? site.radius + 10 : 12, ring);
  if (!arms.length) return null;
  // Approach arms point away from the site; prefer major classes with room for a run-up.
  const score = (a) => Math.min(a.avail, 50) + (MINOR.has(clsName(roads[a.ri].cls)) ? -30 : 0) + (site.approach === a.ri ? 100 : 0) + rand() * 20;
  const approach = arms.slice().sort((a, b) => score(b) - score(a))[0];
  const ra = roads[approach.ri];
  const inPts = walk(ra, approach.s, approach.dir, 55).reverse();
  let outPts = [], outLane = 0;
  const laneOf = (r) => Math.min(3.5, clsWidth(r.cls) / 4);
  if (ring) {
    outLane = site.roadIds?.length ? laneOf(roads[site.roadIds[0]]) : 0;
    // Round the ring anticlockwise on the map (right-hand traffic): x east, z south.
    const [ex, ez] = inPts.at(-1);
    let th = Math.atan2(-(ez - site.z), ex - site.x);
    for (let d = 0; d < Math.PI * site.radius; d += 2) {
      th += 2 / site.radius;
      outPts.push([site.x + site.radius * Math.cos(th), site.z - site.radius * Math.sin(th)]);
    }
  } else {
    const travel = [-approach.vec[0], -approach.vec[1]];
    const exits = arms.filter((a) => !(a.ri === approach.ri && a.dir === approach.dir) && a.avail >= 15);
    exits.sort((a, b) => angleBetween(travel, a.vec) - angleBetween(travel, b.vec));
    const ex = exits[0];
    if (ex) {
      outPts = walk(roads[ex.ri], ex.s, ex.dir, 50);
      outLane = laneOf(roads[ex.ri]);
    }
  }
  // The right lane: offset a quarter of each road's width to the right of travel.
  const raw = [...inPts, ...outPts];
  const lanes = raw.map((_, i) => (i < inPts.length ? laneOf(ra) : outLane));
  const pts = raw.map((p, i) => {
    const a = raw[Math.max(0, i - 1)], b = raw[Math.min(raw.length - 1, i + 1)];
    const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz) || 1;
    // Heading h: forward (sin h, −cos h), right (cos h, sin h) = (−dz, dx) / l.
    return [p[0] - (dz / l) * lanes[i], p[1] + (dx / l) * lanes[i]];
  });
  return { pts, approachCount: inPts.length, road: ra };
}

const roadsNear = (x, z, r) => {
  const out = new Map();
  for (const [ri, k] of segsNear(x, z, r)) if (segDist(roads[ri], k, x, z)[0] < r) out.set(roads[ri].id, roads[ri]);
  return [...out.values()].map((rd) => ({ id: rd.id, name: rd.name, class: clsName(rd.cls) }));
};

// ---------------------------------------------------------------- browser

mkdirSync('test-results', { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
await page.goto(url.href);
const settle = async (ms = 2500) => {
  await page.waitForTimeout(200);
  try {
    await page.waitForFunction(() => !window.app.paused && !window.app.pendingPlace.active && window.app.terrain.stats().queued === 0, null, { timeout: 90000, polling: 50 });
  } catch {
    console.log('  (tiles did not settle within 90 s)');
  }
  await page.waitForTimeout(ms);
};
/** Waits for the game (again, after a dev-server reload) and installs the test hooks: the car is
 *  held (handbrake) unless a test drives it; no HUD or minimap in the shots. */
const ensureApp = async () => {
  await page.waitForFunction(() => window.app?.state === 'driving', null, { timeout: 120000 });
  await page.evaluate(() => {
  const a = window.app;
  if (a.__ctl) return;
  document.body.classList.add('hud-off');
  document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '#place { display: none !important; }' }));
  a.minimap?.setVisible(false);
  a.__chaseUpdate ??= a.chase.update;
  a.__drive ??= a.input.drive;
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
};
try {
  await ensureApp();
} catch (e) {
  console.log(`the game did not start: ${e.message}`);
  await browser.close();
  process.exit(1);
}

const results = [];
for (let i = 0; i < sites.length; i++) {
  const site = sites[i];
  const rt = route(site);
  const tag = `road-${String(i + 1).padStart(2, '0')}-${site.kind}`;
  const near = roadsNear(site.x, site.z, site.kind === 'roundabout' ? site.radius + 15 : 25);
  const res = { index: i + 1, kind: site.kind, x: Math.round(site.x), z: Math.round(site.z), why: site.why, angle: site.angle, radius: site.radius, roads: near, screenshots: {}, suspicious: [] };
  results.push(res);
  console.log(`#${i + 1} ${site.kind} at ${res.x},${res.z}: ${near.map((r) => `${r.name || '?'} (${r.class})`).slice(0, 5).join(', ')}`);
  if (!rt || rt.pts.length < 6) {
    res.suspicious.push('no approach road found');
    continue;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await ensureApp();
      res.suspicious = [];
      await checkSite(site, rt, tag, res);
      break;
    } catch (e) {
      // Usually the dev server reloaded the page (source edited meanwhile): wait and retry once.
      console.log(`  error (${e.message.split('\n')[0]})${attempt ? '' : ', retrying'}`);
      if (attempt) {
        res.suspicious.push(`check failed: ${e.message.split('\n')[0]}`);
        break;
      }
      await page.waitForTimeout(3000);
    }
  }
}

async function checkSite(site, rt, tag, res) {
  // The car 30 m before the site on the approach, held: the chase view, then the view from above.
  const k30 = Math.max(0, rt.approachCount - 1 - 15); // points are 2 m apart; the site is the last approach point
  const hold = rt.pts[k30], holdNext = rt.pts[k30 + 1];
  await page.evaluate(([p, q]) => {
    const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ;
    a.chase.update = a.__chaseUpdate;
    Object.assign(a.__ctl, { on: true, throttle: 0, brake: 1, steer: 0, handbrake: true });
    a.placeVehicle(p[0] - ox, p[1] - oz, Math.atan2(q[0] - p[0], -(q[1] - p[1])));
    a.chase.reset(); // the camera jumps behind the car instead of staying at the last top view
  }, [hold, holdNext]);
  await settle();
  await page.evaluate(() => window.app.chase.reset());
  await page.waitForTimeout(600);
  res.screenshots.drive = `test-results/${tag}-drive.png`;
  await page.screenshot({ path: res.screenshots.drive });
  const h = site.kind === 'roundabout' ? Math.max(topHeight, (site.radius + 45) * 2 / 1.155) : topHeight;
  await page.evaluate(([x, z, h]) => {
    const a = window.app, sx = x - a.roads.offsetX, sz = z - a.roads.offsetZ;
    const y = a.terrain.sampler.heightAt(sx, sz) ?? a.vehicle.body.translation().y;
    a.chase.update = () => {};
    const cam = a.env.camera;
    cam.position.set(sx, y + h, sz + h * 0.12); // north up, tilted 7° to the north
    cam.lookAt(sx, y, sz);
  }, [site.x, site.z, h]);
  await page.waitForTimeout(400);
  await settle(1200);
  res.screenshots.top = `test-results/${tag}-top.png`;
  await page.screenshot({ path: res.screenshots.top });

  // Guard rails as the game placed them, against the road centrelines and carriageways nearby.
  res.rails = await page.evaluate(([x, z, widths]) => {
    const a = window.app, placed = a.rails?.rails;
    if (!placed || !a.roads?.forEachSegment) return { available: false };
    const segs = [];
    a.roads.forEachSegment(x - a.roads.offsetX, z - a.roads.offsetZ, 90, (ax, az, bx, bz, cls) => segs.push([ax + x, az + z, bx + x, bz + z, cls]));
    const out = { available: true, near: 0, crossings: [], onCarriageway: [] };
    for (const r of placed.values()) {
      if (r.maxX < x - 80 || r.minX > x + 80 || r.maxZ < z - 80 || r.minZ > z + 80) continue;
      out.near++;
      if (r.median) continue;
      for (let i = 0; i < r.xs.length; i++) {
        const px = r.xs[i], pz = r.zs[i];
        if (Math.hypot(px - x, pz - z) > 80) continue;
        for (const [ax, az, bx, bz, cls] of segs) {
          const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
          const t = l2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (pz - az) * dz) / l2)) : 0;
          const d = Math.hypot(px - ax - dx * t, pz - az - dz * t);
          if (d < (widths[cls] ?? 6) / 2 - 0.5 && out.onCarriageway.length < 20) {
            if (!(a.roads.deckAt(px - a.roads.offsetX, pz - a.roads.offsetZ, 2) > -1e9)) out.onCarriageway.push([Math.round(px), Math.round(pz), Number(d.toFixed(1)), cls]);
            break;
          }
          if (i + 1 < r.xs.length) {
            const qx = r.xs[i + 1], qz = r.zs[i + 1];
            const rx = qx - px, rz = qz - pz, den = rx * dz - rz * dx;
            if (Math.abs(den) > 1e-9) {
              const tt = ((ax - px) * dz - (az - pz) * dx) / den, uu = ((ax - px) * rz - (az - pz) * rx) / den;
              if (tt >= 0 && tt <= 1 && uu >= 0 && uu <= 1 && out.crossings.length < 20) out.crossings.push([Math.round(px + rx * tt), Math.round(pz + rz * tt), r.id, cls]);
            }
          }
        }
      }
    }
    return out;
  }, [site.x, site.z, classes.map((c) => c.width)]);
  if (res.rails.crossings?.length) res.suspicious.push(`${res.rails.crossings.length} placed rail segment(s) cross a road centreline`);
  if (res.rails.onCarriageway?.length) res.suspicious.push(`${res.rails.onCarriageway.length} placed rail point(s) on a carriageway`);

  // Drive through: start on the approach (up to 50 m before the site) at 10 m/s, follow the route.
  const start = rt.pts[0], next = rt.pts[1];
  await page.evaluate(([p, q]) => {
    const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ;
    a.chase.update = a.__chaseUpdate;
    Object.assign(a.__ctl, { on: true, throttle: 0, brake: 1, steer: 0, handbrake: true });
    a.placeVehicle(p[0] - ox, p[1] - oz, Math.atan2(q[0] - p[0], -(q[1] - p[1])));
  }, [start, next]);
  await settle(1000);
  res.drive = await page.evaluate(async (pts) => {
    const a = window.app, ox = a.roads.offsetX, oz = a.roads.offsetZ, ctl = a.__ctl;
    const P = pts.map(([x, z]) => [x - ox, z - oz]);
    const cum = [0];
    for (let k = 1; k < P.length; k++) cum.push(cum[k - 1] + Math.hypot(P[k][0] - P[k - 1][0], P[k][1] - P[k - 1][1]));
    const total = cum.at(-1);
    const h0 = a.vehicle.heading;
    const body = a.vehicle.body, v0 = body.linvel();
    body.setLinvel({ x: Math.sin(h0) * 10, y: v0.y, z: -Math.cos(h0) * 10 }, true);
    const health0 = a.health.health;
    Object.assign(ctl, { on: true, throttle: 1, brake: 0, steer: 0, handbrake: false });
    const out = { length: Math.round(total), along: 0, maxDev: 0, minSpeedAfterGo: Infinity, stops: [], samples: 0, healthLost: 0, lastImpactKmh: 0 };
    let idx = 0, went = false, prevT = performance.now(), stoppedFor = 0;
    const hist = [];
    const t0 = performance.now();
    while (performance.now() - t0 < 14000) {
      await new Promise((r) => setTimeout(r, 50));
      const now = performance.now(), dt = (now - prevT) / 1000;
      prevT = now;
      if (a.paused) continue;
      const p = body.translation();
      // Nearest path point (forward window), deviation, lookahead target.
      let best = Infinity;
      for (let k = Math.max(0, idx - 3); k < Math.min(P.length, idx + 15); k++) {
        const d = Math.hypot(P[k][0] - p.x, P[k][1] - p.z);
        if (d < best) { best = d; idx = k; }
      }
      out.maxDev = Math.max(out.maxDev, best);
      out.along = cum[idx];
      if (cum[idx] > total - 4) break;
      let t = idx;
      while (t + 1 < P.length && cum[t] - cum[idx] < 8) t++;
      const want = Math.atan2(P[t][0] - p.x, -(P[t][1] - p.z));
      let err = want - a.vehicle.heading;
      err = Math.atan2(Math.sin(err), Math.cos(err));
      const speed = a.vehicle.forwardSpeed;
      ctl.steer = Math.max(-1, Math.min(1, -err * 2.5)); // steer +1 = left = heading decreasing
      ctl.throttle = speed < 9.5 ? 1 : 0;
      ctl.brake = speed > 12 ? 0.4 : 0;
      out.samples++;
      if (speed > 6) went = true;
      if (went) out.minSpeedAfterGo = Math.min(out.minSpeedAfterGo, speed);
      // An abrupt stop: under 2 m/s, from over 5 m/s a second earlier (throttle on all along).
      hist.push([now, speed]);
      while (hist.length > 2 && now - hist[1][0] > 1000) hist.shift();
      const before = hist[0][1];
      if (went && speed < 2 && before > 5) {
        if (!out.stops.length || now - out.stops.at(-1).t > 1500) {
          // The nearest placed guard rail, the likely obstacle.
          let rail = null;
          for (const r of a.rails?.rails?.values() ?? []) {
            for (let k = 0; k < r.xs.length; k++) {
              const d = Math.hypot(r.xs[k] - (p.x + ox), r.zs[k] - (p.z + oz));
              if (d < 5 && (!rail || d < rail.dist)) rail = { id: r.id, median: r.median, dist: Number(d.toFixed(1)) };
            }
          }
          out.stops.push({ t: Math.round(now), x: Math.round(p.x + ox), z: Math.round(p.z + oz), along: Math.round(cum[idx]), from: Number(before.toFixed(1)), rail });
        }
      }
      stoppedFor = went && speed < 1 ? stoppedFor + dt : 0;
      if (stoppedFor > 2) break;

    }
    Object.assign(ctl, { on: true, throttle: 0, brake: 1, steer: 0, handbrake: true });
    out.healthLost = Number((health0 - a.health.health).toFixed(1));
    out.lastImpactKmh = Number((a.health.lastImpactKmh ?? 0).toFixed?.(1) ?? 0);
    out.stopped = stoppedFor > 2;
    if (out.minSpeedAfterGo === Infinity) out.minSpeedAfterGo = null;
    else out.minSpeedAfterGo = Number(out.minSpeedAfterGo.toFixed(1));
    out.along = Math.round(out.along);
    out.maxDev = Number(out.maxDev.toFixed(1));
    for (const s of out.stops) delete s.t;
    a.health.reset();
    return out;
  }, rt.pts);
  const d = res.drive;
  if (d.error) res.suspicious.push(`drive failed: ${d.error}`);
  else {
    if (d.stops.length || d.stopped) res.suspicious.push(`car stopped abruptly ${d.stops.map((s) => `at ${s.x},${s.z} (${s.along} m along, from ${s.from} m/s${s.rail ? `, ${s.rail.median ? 'median ' : ''}rail ${s.rail.id} ${s.rail.dist} m away` : ''})`).join('; ') || `at ${d.along} m of ${d.length}`}`);
    if (d.healthLost > 0) res.suspicious.push(`impact: −${d.healthLost} health (${d.lastImpactKmh} km/h)`);
    if (d.maxDev > 8 && !d.stops.length) res.note = `controller left the route by ${d.maxDev} m (not a road fault by itself)`;
  }
  console.log(`  drive: ${d.error ?? `${d.along}/${d.length} m, min speed ${d.minSpeedAfterGo} m/s, max deviation ${d.maxDev} m, ${d.stops.length} stop(s), health −${d.healthLost}`}; rails: ${res.rails.available ? `${res.rails.near} near, ${res.rails.crossings.length} crossing, ${res.rails.onCarriageway.length} on carriageway` : 'n/a'}${res.suspicious.length ? `\n  SUSPICIOUS: ${res.suspicious.join(' | ')}` : ''}`);
}

await page.evaluate(() => {
  const a = window.app;
  if (a?.__ctl) { a.chase.update = a.__chaseUpdate; a.__ctl.on = false; }
}).catch(() => {});
await browser.close();

writeFileSync('test-results/road-check.json', JSON.stringify({ region, seed, count, url: url.href, townArea: capital?.[1] ?? null,
  candidates: { junctions: junctions.length, ramps: ramps.length, roundabouts: roundabouts.length, railSites: railSites.length, railCrossingsInSource: railSites.filter((s) => s.why.includes('crosses')).length },
  sites: results, pageErrors: problems }, null, 1));
console.log('\n  #  kind        grid x,z          drive            rails (near/cross/on)  roads');
for (const r of results) {
  const d = r.drive;
  const drive = !d ? '-' : d.error ? 'error' : `${d.stops.length || d.stopped ? 'STOP' : 'ok'} ${d.along}/${d.length}m`;
  const rl = r.rails?.available ? `${r.rails.near}/${r.rails.crossings.length}/${r.rails.onCarriageway.length}` : '-';
  console.log(`${String(r.index).padStart(3)}  ${r.kind.padEnd(10)}  ${`${r.x},${r.z}`.padEnd(16)}  ${drive.padEnd(15)}  ${rl.padEnd(21)}  ${r.roads.map((x) => x.name || x.class).slice(0, 3).join(', ')}${r.suspicious.length ? '  <- SUSPICIOUS' : ''}`);
}
console.log(`\n${results.filter((r) => r.suspicious.length).length} of ${results.length} sites suspicious; details in test-results/road-check.json`);
console.log(`page errors: ${JSON.stringify(problems)}`);
