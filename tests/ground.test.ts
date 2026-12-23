/**
 * Ground contact on real terrain: every car drives fast over a 3×3 block of base-level Hengill
 * tiles (rough moss and lava, slopes, tile edges) and must never sink into the surface.
 * The browser counterpart, which also checks the drawn surface, is scripts/ground-test.mjs.
 * Run with: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import RAPIER from '@dimforge/rapier3d-compat';
import { cars, config, type CarId } from '../src/config.ts';
import { decodeTile, sampleGrid, toRapierHeights } from '../src/terrain/heightGrid.ts';
import type { TerrainManifest } from '../src/terrain/manifest.ts';
import { VehiclePhysics, type DriveInput } from '../src/vehicle/VehiclePhysics.ts';

await RAPIER.init();
const dir = new URL('../public/terrain/hengill/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as TerrainManifest;
const { tileCells: T, apron: A } = manifest.tiling;
const cell = manifest.grid.resolution;
const size = T * cell;
// Tiles x 7..9, y 7..9 around the region centre; scene origin at the north-west corner of (7, 7).
const X0 = 7;
const Y0 = 7;
const tiles = new Map<string, Float32Array>();
for (let ty = Y0; ty < Y0 + 3; ty++) {
  for (let tx = X0; tx < X0 + 3; tx++) {
    const buf = gunzipSync(readFileSync(new URL(`0/${tx}_${ty}.bin`, dir)));
    const e = manifest.encoding;
    const { heights } = decodeTile(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), T + 1 + 2 * A, {
      scale: e.scale,
      offset: e.offset,
      noData: e.noData,
      fallback: manifest.fallbackElevation,
    });
    tiles.set(`${tx - X0},${ty - Y0}`, heights);
  }
}

/** Terrain height at scene (x, z), from the same grids as the colliders. */
function ground(x: number, z: number): number {
  const tx = Math.min(2, Math.max(0, Math.floor(x / size)));
  const tz = Math.min(2, Math.max(0, Math.floor(z / size)));
  return sampleGrid(tiles.get(`${tx},${tz}`)!, T, A, (x - tx * size) / cell, (z - tz * size) / cell);
}

function world(): RAPIER.World {
  const w = new RAPIER.World({ x: 0, y: config.physics.gravity, z: 0 });
  w.timestep = config.physics.timestep;
  for (const [key, h] of tiles) {
    const [tx, tz] = key.split(',').map(Number);
    w.createCollider(
      RAPIER.ColliderDesc.heightfield(T, T, toRapierHeights(h, T, A), { x: size, y: 1, z: size })
        .setTranslation(tx * size + size / 2, 0, tz * size + size / 2)
        .setFriction(0.9),
    );
  }
  return w;
}

for (const id of Object.keys(cars) as CarId[]) {
  test(`${id} stays on top of real terrain at speed, across tile edges`, () => {
    const w = world();
    const car = new VehiclePhysics(RAPIER, w);
    car.fitCar(cars[id]);
    const dt = config.physics.timestep;
    const p = { x: 0, y: 0, z: 0 };
    let worstWheel = Infinity;
    let worstChassis = Infinity;
    let steps = 0;
    // Three runs from different starts, crossing the inner tile edges in different directions.
    const runs: [number, number, number][] = [
      [size * 0.9, size * 1.5, Math.PI / 2], // east, across the tile edge at x = size
      [size * 1.5, size * 2.1, 0], // north, across the tile edge at z = 2 size
      [size * 1.2, size * 1.2, 2.4], // south-east, rough ground
    ];
    for (const [x, z, heading] of runs) {
      car.placeAt(x, ground(x, z) + config.vehicle.spawnHeightAboveGround, z, heading);
      for (let t = 0; t < 25; t += dt) {
        const input: DriveInput = { throttle: 1, brake: 0, steer: Math.sin(t * 0.7) * 0.35, handbrake: false };
        car.update(input, dt);
        w.step();
        steps++;
        const b = car.body.translation();
        if (b.x < 30 || b.z < 30 || b.x > 3 * size - 30 || b.z > 3 * size - 30) break; // left the block
        worstChassis = Math.min(worstChassis, b.y - ground(b.x, b.z));
        for (let i = 0; i < car.wheelCount; i++) {
          if (car.wheelContact(i, p)) worstWheel = Math.min(worstWheel, p.y - ground(p.x, p.z));
        }
      }
    }
    console.log(`  ${id}: ${steps} steps, lowest wheel contact ${worstWheel.toFixed(3)} m, lowest chassis centre ${worstChassis.toFixed(2)} m above the terrain`);
    assert.ok(steps > 1000, 'drove');
    assert.ok(worstWheel > -0.03, `a wheel contact went ${worstWheel} m below the terrain`);
    assert.ok(worstChassis > 0.25, `the chassis centre came within ${worstChassis} m of the terrain`);
  });
}
