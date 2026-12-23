import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Box3, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { cars } from '../src/config.ts';
import { VehicleView } from '../src/vehicle/VehicleView.ts';

for (const id of ['polo', 'suzuki'] as const) {
  test(`${id} tyres fit the physics axles and calipers steer without spinning`, async () => {
    const bytes = readFileSync(new URL(`../public/models/${id}.glb`, import.meta.url));
    const { scene } = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(Uint8Array.from(bytes).buffer, '');
    const view = new VehicleView();
    view.fitModel(scene, id);
    view.root.updateMatrixWorld(true);
    const v = cars[id];
    for (const id of ['FL', 'FR', 'BL', 'BR']) {
      const pivot = view.root.getObjectByName(id)!;
      const tyre = pivot.getObjectByName(`wheel${id}`)!;
      const brake = pivot.getObjectByName(`brake${id}`)!;
      assert.equal(brake.parent, pivot);
      assert.equal(tyre.parent!.parent, pivot);
      const bounds = new Box3().setFromObject(tyre, true);
      const size = bounds.getSize(new Vector3());
      assert.ok(Math.abs(size.y - 2 * v.wheelRadius) < 1e-5);
      assert.ok(Math.abs(size.x - v.wheelWidth) < 1e-5);
      assert.ok(bounds.getCenter(new Vector3()).distanceTo(pivot.position) < 1e-5);
      assert.equal(pivot.position.x, id[1] === 'L' ? v.wheelX : -v.wheelX);
      assert.equal(pivot.position.z, id[0] === 'F' ? v.wheelFrontZ : v.wheelRearZ);
    }
  });
}
