import { joinPrimitives, meshopt, prune, transformPrimitive, weld, simplify } from '@gltf-transform/functions';
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

export function addPart(doc, groups, prim, matrix, group, colour) {
  const root = doc.getRoot();
  for (const key of prim.listSemantics()) if (key.startsWith('TEXCOORD')) prim.setAttribute(key, null);
  prim.setMaterial(null);
  transformPrimitive(prim, matrix);
  if (group === 'trim' || group.startsWith('wheel') || group.startsWith('brake')) {
    const rgb = new Uint8Array(prim.getAttribute('POSITION').getCount() * 3);
    const value = colour.toArray().map(c => Math.round(c * 255));
    for (let i = 0; i < rgb.length; i += 3) rgb.set(value, i);
    prim.setAttribute('COLOR_0', doc.createAccessor().setType('VEC3').setNormalized(true).setArray(rgb).setBuffer(root.listBuffers()[0]));
  }
  if (!groups.has(group)) groups.set(group, []);
  groups.get(group).push(prim);
}

export async function writeCar(io, doc, groups, model, ratio = 1) {
  const scene = doc.getRoot().listScenes()[0];
  await MeshoptSimplifier.ready;
  for (const node of scene.listChildren()) scene.removeChild(node);
  for (const [name, parts] of groups) {
    const joined = joinPrimitives(parts);
    scene.addChild(doc.createNode(name).setMesh(doc.createMesh(name).addPrimitive(joined)));
  }
  await doc.transform(prune(), weld());
  if (ratio < 1) await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio, error: 0.001 }));
  await doc.transform(meshopt({ encoder: MeshoptEncoder, level: 'high' }));
  await io.write(`public/models/${model}.glb`, doc);
}
