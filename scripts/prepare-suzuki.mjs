import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptEncoder } from 'meshoptimizer';
import { Color, Matrix4 } from 'three';
import { addPart, writeCar } from './car-parts.mjs';

await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
const doc = await io.read(process.argv[2]);
const groups = new Map();
const root = doc.getRoot();
const materials = root.listMaterials();
for (const node of root.listNodes()) {
  if (!node.getMesh()) continue;
  const name = node.getParentNode().getParentNode().getName();
  if (/^(Steering|arrow|z_(?!chrome)|misc1|engineblock)/.test(name)) continue;
  for (const prim of node.getMesh().listPrimitives()) {
    const id = materials.indexOf(prim.getMaterial());
    if ([1, 2, 12, 13, 14, 16].includes(id)) continue;
    const colour = new Color(0x24262a);
    let group = 'trim';
    if (id === 10) group = 'paint';
    else if (id === 26) group = 'windows';
    else if (id === 28 || id === 19) group = 'lenses';
    else if (id === 6 || id === 5) colour.setHex(0xbac0c4);
    else if ([8, 17, 21].includes(id)) colour.setHex(0xc51c20);
    else if ([18, 23, 30, 31, 32].includes(id)) colour.setHex(0xe1e9f0);
    else if ([24, 25, 33, 34].includes(id)) colour.setHex(0xf39427);
    else if (id === 0) colour.setHex(0x515458);
    if (name.startsWith('Brakes')) group = 'brake' + (name.includes('Front') ? 'F' : 'B') + (name.includes('Left') ? 'L' : 'R');
    if (name === 'WheelMesh') {
      // Only the front right wheel is supplied. Rotate the opposite side and align with the brake discs.
      for (const key of ['FL', 'FR', 'BL', 'BR']) {
        const copy = prim.clone();
        for (const semantic of ['POSITION', 'NORMAL']) copy.setAttribute(semantic, prim.getAttribute(semantic).clone());
        const left = key.endsWith('L');
        const transform = new Matrix4().makeTranslation(left ? 0.01 : 0, 0, key.startsWith('F') ? 1.69 : -1.23)
          .multiply(new Matrix4().makeRotationY(left ? Math.PI : 0))
          .multiply(new Matrix4().makeTranslation(0, 0, -1.69))
          .multiply(new Matrix4().fromArray(node.getWorldMatrix()));
        addPart(doc, groups, copy, transform.toArray(), 'wheel' + key, colour);
      }
    } else addPart(doc, groups, prim, node.getWorldMatrix(), group, colour);
  }
}
await writeCar(io, doc, groups, 'suzuki', 0.32);
