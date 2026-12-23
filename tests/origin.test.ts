/** Floating origin (GeoReference.shiftOrigin) and lazily loaded root manifests. Run with: npm test */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { GeoReference } from '../src/geo/GeoReference.ts';
import { decodeTile } from '../src/terrain/heightGrid.ts';
import { HeightSampler } from '../src/terrain/HeightSampler.ts';
import { TileIndex, type RootManifest, type TerrainManifest } from '../src/terrain/manifest.ts';

const dir = new URL('../public/terrain/hengill/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as TerrainManifest;
const root = JSON.parse(readFileSync(new URL('roots/0_0.json', dir), 'utf8')) as RootManifest;
const n = manifest.tiling.tileCells + 1 + 2 * manifest.tiling.apron;

function lookup(key: string): Float32Array | undefined {
  const [level, x, y] = key.split('/');
  try {
    const buf = gunzipSync(readFileSync(new URL(`${level}/${x}_${y}.bin`, dir)));
    const e = manifest.encoding;
    return decodeTile(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), n, { scale: e.scale, offset: e.offset, noData: e.noData, fallback: manifest.fallbackElevation }).heights;
  } catch {
    return undefined;
  }
}

test('root manifests load lazily; unknown ground is not treated as sea', () => {
  const index = new TileIndex(manifest, dir.href);
  const [minX, minY, maxX, maxY] = manifest.grid.bounds;
  const px = (minX + maxX) / 2;
  const py = (minY + maxY) / 2;
  assert.equal(index.roots.length, manifest.roots.length);
  assert.equal(index.groundAt(px, py), 'unknown');
  assert.equal(index.baseTileAt(px, py), undefined);
  index.addRoot(root);
  assert.equal(index.groundAt(px, py), 'tile');
  assert.ok(index.baseTileAt(px, py));
  assert.equal(index.groundAt(maxX + 100, py), 'outside');
});

test('heights and positions are unchanged across an origin shift', () => {
  const index = new TileIndex(manifest, dir.href);
  index.addRoot(root);
  const geo = new GeoReference(manifest);
  const sampler = new HeightSampler(index, geo, lookup);
  const shifts: [number, number][] = [];
  geo.onShift((dx, dz) => shifts.push([dx, dz]));
  // A point 4.6 km east and 3.2 km north of the origin, in scene coordinates.
  let x = 4600.37;
  let z = -3200.81;
  const [lon, lat] = geo.toLonLat(x, z);
  const h = sampler.heightAt(x, z);
  assert.ok(h !== null);
  assert.equal(geo.recentre(x, z, 4000, 1000), true);
  assert.deepEqual(shifts, [[5000, -3000]]);
  x -= 5000;
  z += 3000;
  assert.equal(sampler.heightAt(x, z), h);
  const [lon2, lat2] = geo.toLonLat(x, z);
  assert.ok(Math.abs(lon2 - lon) < 1e-12 && Math.abs(lat2 - lat) < 1e-12);
  // Within the threshold nothing moves.
  assert.equal(geo.recentre(x, z, 4000, 1000), false);
  assert.equal(shifts.length, 1);
});
