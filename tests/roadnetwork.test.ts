/** Road queries and driving surfaces on the generated Hengill data. Run with: npm test */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { config } from '../src/config.ts';
import { decodeTile } from '../src/terrain/heightGrid.ts';
import { TileIndex, tileKey, type RootManifest, type TerrainManifest } from '../src/terrain/manifest.ts';
import { RoadNetwork } from '../src/terrain/RoadNetwork.ts';
import { parseRoadFile, type RoadFile } from '../src/terrain/roads.ts';
import { SurfaceModel } from '../src/vehicle/Surfaces.ts';

const dir = new URL('../public/terrain/hengill/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as TerrainManifest;
const index = new TileIndex(manifest, dir.href);
index.addRoot(JSON.parse(readFileSync(new URL('roots/0_0.json', dir), 'utf8')) as RootManifest);
const readRoadFile = async (url: string): Promise<RoadFile> => parseRoadFile(JSON.parse(gunzipSync(readFileSync(new URL(url))).toString('utf8')));

// Offsets 0: scene coordinates equal grid coordinates in these tests.
async function network(): Promise<RoadNetwork> {
  const net = new RoadNetwork(index, 0, 0, readRoadFile);
  net.update(10000, 10000);
  await net.idle();
  return net;
}

/** Brute-force distance from (x, z) to the nearest road centreline. */
function nearestRoad(file: RoadFile, x: number, z: number): number {
  let best = Infinity;
  for (const r of file.roads) {
    for (let k = 0; k + 1 < r.xs.length; k++) {
      const dx = r.xs[k + 1] - r.xs[k];
      const dz = r.zs[k + 1] - r.zs[k];
      const len2 = dx * dx + dz * dz;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - r.xs[k]) * dx + (z - r.zs[k]) * dz) / len2)) : 0;
      best = Math.min(best, Math.hypot(x - r.xs[k] - dx * t, z - r.zs[k] - dz * t));
    }
  }
  return best;
}

test('road query: on Hringvegur, beside it, and away from roads', async () => {
  const net = await network();
  const file = await readRoadFile(index.roadFileUrl(index.get(index.rootLevel, 0, 0)!)!);
  assert.equal(net.roadCount, new Set(file.roads.map((r) => r.id)).size);
  net.addFile(file); // the same roads again (as from a neighbouring root tile): ignored
  assert.equal(net.roadCount, new Set(file.roads.map((r) => r.id)).size);

  const ring = file.names.indexOf('Hringvegur');
  const roads = file.roads.filter((r) => r.name === ring);
  assert.ok(roads.length > 0, 'Hringvegur in the Hengill road file');
  let checked = 0;
  let away = 0;
  for (const r of roads) {
    for (let k = 0; k + 1 < r.xs.length; k += 7) {
      const mx = (r.xs[k] + r.xs[k + 1]) / 2;
      const mz = (r.zs[k] + r.zs[k + 1]) / 2;
      // Skip junctions, where another road's surface may cover the point.
      if (nearestOther(file, r.id, mx, mz) < 25) continue;
      assert.ok(net.onRoad(mx, mz, 0.4), `on the road at ${mx}, ${mz}`);
      assert.equal(net.roadName, 'Hringvegur');
      assert.equal(net.roadId, r.id);
      assert.ok(net.distance < 0.01, `distance ${net.distance}`);
      checked++;

      // 50 m to the side, if that is away from every road.
      const len = Math.hypot(r.xs[k + 1] - r.xs[k], r.zs[k + 1] - r.zs[k]);
      const ox = mx - ((r.zs[k + 1] - r.zs[k]) / len) * 50;
      const oz = mz + ((r.xs[k + 1] - r.xs[k]) / len) * 50;
      if (nearestRoad(file, ox, oz) < 49) continue;
      assert.equal(net.query(ox, oz, 30), false);
      assert.equal(net.onRoad(ox, oz, 0.4), false);
      assert.equal(net.roadName, '');
      away++;
    }
  }
  assert.ok(checked > 10 && away > 5, `${checked} points on the road, ${away} away`);

  // Just inside and just outside the driven half width.
  const r = roads[0];
  const half = net.halfWidths[r.cls];
  const len = Math.hypot(r.xs[1] - r.xs[0], r.zs[1] - r.zs[0]);
  const nx = -(r.zs[1] - r.zs[0]) / len;
  const nz = (r.xs[1] - r.xs[0]) / len;
  const mx = (r.xs[0] + r.xs[1]) / 2;
  const mz = (r.zs[0] + r.zs[1]) / 2;
  if (nearestOther(file, r.id, mx, mz) > 30) {
    assert.ok(net.onRoad(mx + nx * (half - 0.2), mz + nz * (half - 0.2), 0));
    assert.ok(Math.abs(net.distance - (half - 0.2)) < 0.01);
    assert.equal(net.onRoad(mx + nx * (half + 1), mz + nz * (half + 1), 0.4), false);
  }
});

function nearestOther(file: RoadFile, id: number, x: number, z: number): number {
  return nearestRoad({ names: file.names, roads: file.roads.filter((r) => r.id !== id), bridges: [], walls: [] }, x, z);
}

test('surfaces: road surface on the road, land cover beside it', async () => {
  const net = await network();
  const { tileCells: T, apron: A } = manifest.tiling;
  const n = T + 1 + 2 * A;
  const tiles = new Map<string, Uint8Array | null>();
  const materials = (key: string) => {
    if (!tiles.has(key)) {
      const [, x, y] = key.split('/');
      const buf = gunzipSync(readFileSync(new URL(`0/${x}_${y}.bin`, dir)));
      const e = manifest.encoding;
      const p = { scale: e.scale, offset: e.offset, noData: e.noData, fallback: manifest.fallbackElevation };
      tiles.set(key, decodeTile(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), n, p).materials);
    }
    return tiles.get(key);
  };
  const s = new SurfaceModel(index, 0, 0, net, materials);
  const file = await readRoadFile(index.roadFileUrl(index.get(index.rootLevel, 0, 0)!)!);
  const ring = file.roads.find((r) => r.name === file.names.indexOf('Hringvegur'))!;
  const k = ring.xs.length >> 1;
  const x = ring.xs[k];
  const z = ring.zs[k];
  const surface = s.sample(x, z);
  assert.ok(s.onRoad);
  assert.equal(s.roadName, 'Hringvegur');
  assert.equal(s.keys[surface], manifest.roads!.classes[ring.cls].surface);
  assert.equal(s.grip[surface], config.surfaces.table[s.keys[surface]].grip);

  // Off-road: the nearest level-0 land-cover sample decides.
  const res = manifest.grid.resolution;
  let found = 0;
  for (let i = 0; i < 400 && found < 20; i++) {
    const px = 500 + ((i * 7919) % 19000);
    const pz = 500 + ((i * 104729) % 19000);
    if (nearestRoad(file, px, pz) < 20) continue;
    const surf = s.sample(px, pz);
    assert.equal(s.onRoad, false);
    const tx = Math.floor(px / res / T);
    const ty = Math.floor(pz / res / T);
    const id = materials(tileKey(0, tx, ty))![(Math.round(pz / res - ty * T) + A) * n + Math.round(px / res - tx * T) + A];
    assert.equal(s.material, id);
    const name = manifest.landcover!.materials[id];
    assert.equal(s.keys[surf], config.surfaces.table[name] ? name : 'default');
    found++;
  }
  assert.ok(found >= 20);
});

test('road files far away are dropped, and the index is rebuilt when they come back', async () => {
  const net = await network();
  const roads = net.roadCount;
  assert.ok(roads > 0 && net.filesHeld === 1);
  const size = manifest.grid.resolution * manifest.tiling.tileCells * 2 ** index.rootLevel;
  // Just inside the keep margin: kept. Beyond it: dropped.
  net.update(size + config.surfaces.roadLoadRadius + config.overlays.keep - 10, 10000);
  assert.equal(net.roadCount, roads);
  net.update(size + config.surfaces.roadLoadRadius + config.overlays.keep + 10, 10000);
  assert.equal(net.filesHeld, 0);
  assert.equal(net.roadCount, 0);
  assert.equal(net.onRoad(10000, 10000, 0), false);
  net.update(10000, 10000);
  await net.idle();
  assert.equal(net.roadCount, roads);
});
