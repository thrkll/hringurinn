// Run from the repository root with the original Sketchfab GLB as the argument.
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { getBounds } from '@gltf-transform/functions';
import { addPart, writeCar } from './car-parts.mjs';
import { MeshoptEncoder } from 'meshoptimizer';
import { Color, Matrix4 } from 'three';

await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
const doc = await io.read(process.argv[2]);
const root = doc.getRoot();
const groups = new Map();

// Source coordinates are inches, forward is -X. Rotate so +Z is forward and +X is left.
const frame = new Matrix4().makeRotationY(Math.PI / 2).scale({ x: 0.0254, y: 0.0254, z: 0.0254 });
const materials = root.listMaterials();
for (const node of root.listNodes()) {
  const mesh = node.getMesh();
  if (!mesh) continue;
  const name = node.getParentNode().getParentNode().getName();
  // The opaque tinted glass hides the cabin.
  if (/^(interior_|Rear (Head|Belt)|Front Sea|Steering W|skp6854|sides_rear)/.test(name)) continue;
  const matrix = frame.clone().multiply(new Matrix4().fromArray(node.getWorldMatrix())).toArray();
  for (const prim of mesh.listPrimitives()) {
    const mat = prim.getMaterial();
    const id = materials.indexOf(mat);
    let group = 'trim';
    const colour = new Color().fromArray(mat.getBaseColorFactor());
    if (/^(wheel_sto|Group_)/.test(name)) {
      const { min, max } = getBounds(node);
      const axle = min[0] + max[0] < 0 ? 'F' : 'B';
      const side = min[2] + max[2] > 0 ? 'L' : 'R';
      // Odd-numbered groups are rotating discs, even groups are fixed calipers.
      group = (name.startsWith('Group_') && Number(name.slice(-1)) % 2 === 0 ? 'brake' : 'wheel') + axle + side;
      if (id === 39) colour.setHex(0x242528);
    } else if (id === 13) group = 'paint';
    else if (id === 37 && !/^(lights_|bump_glass|detail)/.test(name)) group = 'windows';
    else if (id === 35) group = 'tailLenses';
    else if (id === 40) colour.setHex(0xb30c19);
    else if ([25, 36, 37].includes(id)) group = 'lenses';
    else if ([0, 10, 11, 12, 14].includes(id)) colour.setHex(id === 12 ? 0x303237 : 0x17191c);

    addPart(doc, groups, prim, matrix, group, colour);
  }
}
await writeCar(io, doc, groups, 'polo');
