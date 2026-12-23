/**
 * Turns an original car model (.glb, e.g. a Sketchfab download) into the small game model in
 * public/models/<id>.glb, following a recipe in scripts/cars/<id>.mjs:
 *
 *   node scripts/prepare-car.mjs <id>          (reads the recipe's `input`, keeps the original)
 *
 * Output layout (what src/vehicle/VehicleView.ts expects): one node per group in the chassis
 * frame (+x left, +y up, +z forward, metres): paint, windows, lenses, tailLenses, trim (vertex
 * colours), tex_<material> (textured parts, WebP), wheelFL/FR/BL/BR (rotating), optionally
 * brakeFL/… (steered but not rotating). Wheels are identified by node names, cloned from one
 * source wheel, or cut out of merged geometry by cylinders (see the recipes).
 *
 * A recipe exports: { id, input, frame: Matrix4, include(path) → bool,
 *   classify({ matIndex, matName, path, prim }) → null | { group, colour?, texture? },
 *   wheels?: { centres: { FL: [x,y,z], … }, radius, width } (cut wheels out of named groups),
 *   cloneWheel?: { from: RegExp(path), centres }, simplify?: ratio, textureSize?: px }
 */
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { compactPrimitive, joinPrimitives, meshopt, prune, simplify, textureCompress, transformPrimitive, weld } from '@gltf-transform/functions';
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';
import { Color, LatheGeometry, Matrix4, Vector2, Vector3 } from 'three';

const id = process.argv[2];
const listOnly = process.argv.includes('--list');
const listing = new Map();
const recipe = (await import(`./cars/${id}.mjs`)).default;
await MeshoptEncoder.ready;
await MeshoptSimplifier.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder });
const doc = await io.read(recipe.input);
const root = doc.getRoot();
const buffer = root.listBuffers()[0];
const materials = root.listMaterials();
const groups = new Map(); // group name → primitives
const add = (group, prim) => (groups.has(group) ? groups.get(group) : groups.set(group, []).get(group)).push(prim);

function setColour(prim, colour) {
  const rgb = new Uint8Array(prim.getAttribute('POSITION').getCount() * 3);
  const c = new Color(colour);
  const v = [c.r, c.g, c.b].map((x) => Math.round(x * 255));
  for (let i = 0; i < rgb.length; i += 3) rgb.set(v, i);
  prim.setAttribute('COLOR_0', doc.createAccessor().setType('VEC3').setNormalized(true).setArray(rgb).setBuffer(buffer));
}

/** Prepares a primitive for a group: textured groups keep UV0 and the material, others get colours. */
function finish(prim, c) {
  for (const key of prim.listSemantics()) if (key.startsWith('TEXCOORD') && !(c.texture && key === 'TEXCOORD_0')) prim.setAttribute(key, null);
  for (const key of prim.listSemantics()) if (key.startsWith('COLOR') || key.startsWith('TANGENT') || key.startsWith('JOINTS') || key.startsWith('WEIGHTS')) prim.setAttribute(key, null);
  if (!c.texture) {
    prim.setMaterial(null);
    if (c.colour !== undefined) setColour(prim, c.colour);
  }
  return prim;
}

/** Splits a primitive (already in the car frame) by a per-triangle predicate. */
function splitPrimitive(prim, pick) {
  const pos = prim.getAttribute('POSITION');
  const idx = prim.getIndices();
  const n = idx ? idx.getCount() : pos.getCount();
  const get = (i) => (idx ? idx.getScalar(i) : i);
  const out = new Map();
  const a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0];
  for (let t = 0; t < n; t += 3) {
    pos.getElement(get(t), a);
    pos.getElement(get(t + 1), b);
    pos.getElement(get(t + 2), c);
    // All three corners must agree, so long triangles that only touch a wheel stay on the body.
    const ka = pick(a[0], a[1], a[2]);
    const key = ka === pick(b[0], b[1], b[2]) && ka === pick(c[0], c[1], c[2]) ? ka : 'body';
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(get(t), get(t + 1), get(t + 2));
  }
  const result = [];
  for (const [key, list] of out) {
    const p = prim.clone();
    for (const s of prim.listSemantics()) p.setAttribute(s, prim.getAttribute(s).clone());
    p.setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint32Array(list)).setBuffer(buffer));
    compactPrimitive(p);
    result.push([key, p]);
  }
  return result;
}

const wheelKeys = ['FL', 'FR', 'BL', 'BR'];
const wheelOf = (x, y, z) => {
  const w = recipe.wheels;
  if (!w) return null;
  for (const k of wheelKeys) {
    const [cx, cy, cz] = w.centres[k];
    if (Math.hypot(y - cy, z - cz) <= w.radius && Math.abs(x - cx) <= w.width / 2) return k;
  }
  return null;
};

let source = 0, kept = 0;
for (const node of root.listNodes()) {
  const mesh = node.getMesh();
  if (!mesh) continue;
  const names = [];
  for (let n = node; n; n = n.getParentNode()) names.unshift(n.getName());
  const path = names.join('/');
  for (const prim of mesh.listPrimitives()) source += (prim.getIndices()?.getCount() ?? 0) / 3;
  if (!recipe.include(path)) continue;
  const matrix = recipe.frame.clone().multiply(new Matrix4().fromArray(node.getWorldMatrix())).toArray();
  for (const prim0 of mesh.listPrimitives()) {
    if (prim0.getMode() !== 4) continue; // triangles only (some models carry line primitives)
    const mat = prim0.getMaterial();
    const matIndex = materials.indexOf(mat);
    if (listOnly) {
      const k = mat?.getName() ?? '(none)';
      const e = listing.get(k) ?? { tris: 0, paths: new Set() };
      e.tris += (prim0.getIndices()?.getCount() ?? 0) / 3;
      e.paths.add(names.slice(-2).join('/').replace(/-material$/, ''));
      listing.set(k, e);
      continue;
    }
    const c = recipe.classify({ matIndex, matName: mat?.getName() ?? '', path, prim: prim0 });
    if (!c) continue;
    if (recipe.cloneWheel && recipe.cloneWheel.from.test(path)) {
      // One source wheel copied to each corner (mirrored on the right side).
      for (const k of wheelKeys) {
        const copy = prim0.clone();
        for (const s of prim0.listSemantics()) copy.setAttribute(s, prim0.getAttribute(s).clone());
        transformPrimitive(copy, matrix);
        const { min, max } = bounds(copy);
        const centre = new Vector3().addVectors(new Vector3(...min), new Vector3(...max)).multiplyScalar(0.5);
        const [tx, ty, tz] = recipe.cloneWheel.centres[k];
        const mirror = (k.endsWith('R') ? -1 : 1) * (recipe.cloneWheel.sourceSide ?? 1) < 0;
        const m = new Matrix4().makeTranslation(tx, ty, tz)
          .multiply(new Matrix4().makeRotationY(mirror ? Math.PI : 0))
          .multiply(new Matrix4().makeTranslation(-centre.x, -centre.y, -centre.z));
        transformPrimitive(copy, m.toArray());
        add(`wheel${k}`, finish(copy, c));
        kept += (copy.getIndices()?.getCount() ?? 0) / 3;
      }
      continue;
    }
    const prim = prim0.clone();
    for (const s of prim0.listSemantics()) prim.setAttribute(s, prim0.getAttribute(s).clone());
    transformPrimitive(prim, matrix);
    kept += (prim.getIndices()?.getCount() ?? 0) / 3;
    if (c.group.startsWith('wheel') && c.group.length === 5) {
      // Cut the wheels out of merged geometry: triangles inside a wheel cylinder go to that wheel.
      for (const [k, part] of splitPrimitive(prim, (x, y, z) => wheelOf(x, y, z) ?? 'body')) {
        add(k === 'body' ? (c.bodyGroup ?? 'trim') : `wheel${k}`, finish(part, k === 'body' && c.bodyColour !== undefined ? { ...c, colour: c.bodyColour } : c));
      }
    } else add(c.group, finish(prim, c));
  }
}

if (listOnly) {
  for (const [k, e] of [...listing].sort((x, y) => y[1].tris - x[1].tris)) console.log(String(Math.round(e.tris)).padStart(7), k.padEnd(30), [...e.paths].slice(0, 6).join('  '));
  process.exit(0);
}

// Generated tyres (for models that only supply rims): a lathe profile around each wheel centre.
if (recipe.tyres) {
  const t = recipe.tyres;
  const pts = t.profile.map(([r, x]) => new Vector2(r, x));
  const centres = recipe.cloneWheel?.centres ?? recipe.wheels.centres;
  for (const k of wheelKeys) {
    const g = new LatheGeometry(pts, t.segments ?? 28);
    g.rotateZ(Math.PI / 2); // lathe axis (y) → axle (x)
    g.translate(...centres[k]);
    g.computeVertexNormals();
    const prim = doc.createPrimitive()
      .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(g.attributes.position.array)).setBuffer(buffer))
      .setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(new Float32Array(g.attributes.normal.array)).setBuffer(buffer))
      .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint32Array(g.index.array)).setBuffer(buffer));
    setColour(prim, t.colour);
    add(`wheel${k}`, prim);
  }
}

function bounds(prim) {
  const pos = prim.getAttribute('POSITION');
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], v = [0, 0, 0];
  for (let i = 0; i < pos.getCount(); i++) {
    pos.getElement(i, v);
    for (let j = 0; j < 3; j++) {
      min[j] = Math.min(min[j], v[j]);
      max[j] = Math.max(max[j], v[j]);
    }
  }
  return { min, max };
}

// Rebuild the scene: one node per group (textured groups split by material).
const scene = root.listScenes()[0];
for (const n of scene.listChildren()) scene.removeChild(n);
for (const n of root.listNodes()) n.dispose();
const report = [];
for (const [name, prims] of groups) {
  const byMat = new Map();
  for (const p of prims) {
    const key = p.getMaterial() ? materials.indexOf(p.getMaterial()) : -1;
    if (!byMat.has(key)) byMat.set(key, []);
    byMat.get(key).push(p);
  }
  for (const [key, list] of byMat) {
    // Primitives must share attributes to be joined: drop extras so all match.
    const common = list.map((p) => new Set(p.listSemantics())).reduce((s, t) => new Set([...s].filter((x) => t.has(x))));
    for (const p of list) for (const s of p.listSemantics()) if (!common.has(s)) p.setAttribute(s, null);
    for (const p of list) {
      // Same index and attribute component types everywhere, as joinPrimitives requires.
      const idx = p.getIndices();
      if (idx && !(idx.getArray() instanceof Uint32Array)) idx.setArray(new Uint32Array(idx.getArray()));
      for (const s of p.listSemantics()) {
        const acc = p.getAttribute(s);
        if (!(acc.getArray() instanceof Float32Array)) {
          const f = new Float32Array(acc.getCount() * acc.getElementSize());
          const e = [];
          for (let i = 0; i < acc.getCount(); i++) f.set(acc.getElement(i, e), i * acc.getElementSize());
          acc.setArray(f).setNormalized(false);
        }
      }
    }
    const joined = list.length > 1 ? joinPrimitives(list) : list[0];
    const nodeName = key >= 0 && !name.startsWith('wheel') && !name.startsWith('brake') ? `tex_${materials[key].getName().replace(/\W+/g, '_')}` : name;
    scene.addChild(doc.createNode(nodeName).setMesh(doc.createMesh(nodeName).addPrimitive(joined)));
  }
}
await doc.transform(prune(), weld());
if (recipe.simplify && recipe.simplify < 1) await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: recipe.simplify, error: recipe.simplifyError ?? 0.002, lockBorder: false }));
if (root.listTextures().length) {
  const size = recipe.textureSize ?? 512;
  await doc.transform(textureCompress({ encoder: sharp, targetFormat: 'webp', quality: 80, resize: [size, size] }));
}
let tris = 0;
for (const node of scene.listChildren()) {
  const p = node.getMesh().listPrimitives()[0];
  const t = (p.getIndices()?.getCount() ?? 0) / 3;
  tris += t;
  const { min, max } = bounds(p);
  report.push(`  ${node.getName().padEnd(22)} ${String(Math.round(t)).padStart(6)} tris  centre ${min.map((v, i) => ((v + max[i]) / 2).toFixed(3)).join(', ')}  size ${max.map((v, i) => (v - min[i]).toFixed(3)).join(', ')}`);
}
await doc.transform(meshopt({ encoder: MeshoptEncoder, level: 'high' }));
const out = `public/models/${recipe.id}.glb`;
await io.write(out, doc);
const { statSync } = await import('node:fs');
console.log(`${recipe.input}: ${Math.round(source)} source triangles, ${Math.round(kept)} selected → ${Math.round(tris)} in ${out} (${(statSync(out).size / 1024).toFixed(0)} kB)`);
console.log(report.join('\n'));
