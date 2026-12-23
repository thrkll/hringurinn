/**
 * Low-poly tree shapes generated in code (no download): downy birch (Betula pubescens, the
 * native Icelandic tree, often multi-stemmed and shrubby) and a planted spruce. Unit height 1
 * with the base at the origin; instances scale them to their height. Vertex colours, flat
 * shading. Near shapes have a trunk and several crown lobes; far shapes are one lobe or cone.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { rand } from '../terrain/scatter.ts';

/** Trunk radius at the base, as a fraction of the tree's height (collider and drawing). */
export const TRUNK_RADIUS = [0.022, 0.028] as const;

function coloured(g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  const c = new THREE.Color(hex);
  const n = ng.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
  ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
  ng.deleteAttribute('uv');
  ng.computeVertexNormals();
  return ng;
}

/** A lumpy crown lobe: a deformed icosahedron. */
function lobe(r: number, x: number, y: number, z: number, seed: number, detail: number): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(r, detail);
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const k = 1 + (rand(Math.round(v.x * 999), Math.round(v.y * 999) + Math.round(v.z * 999), seed) - 0.5) * 0.35;
    pos.setXYZ(i, v.x * k + x, v.y * k * 0.85 + y, v.z * k + z);
  }
  return g;
}

export function treeGeometry(kind: 0 | 1, near: boolean): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  if (kind === 0) {
    // Birch: a short pale trunk (often hidden) under a low, broad, lumpy crown.
    const trunk = new THREE.CylinderGeometry(TRUNK_RADIUS[0] * 0.5, TRUNK_RADIUS[0], 0.42, near ? 5 : 3, 1, true).translate(0, 0.21, 0);
    parts.push(coloured(trunk, 0xa8a296));
    if (near) {
      parts.push(coloured(lobe(0.3, 0, 0.55, 0, 31, 0), 0x587330));
      parts.push(coloured(lobe(0.24, 0.16, 0.7, 0.06, 32, 0), 0x637d36));
      parts.push(coloured(lobe(0.23, -0.15, 0.62, -0.1, 33, 0), 0x4f692c));
      parts.push(coloured(lobe(0.18, 0.02, 0.86, -0.03, 34, 0), 0x6a853c));
    } else {
      parts.push(coloured(lobe(0.34, 0, 0.62, 0, 31, 0), 0x587330));
    }
  } else {
    // Spruce: a dark trunk and stacked cones.
    const trunk = new THREE.CylinderGeometry(TRUNK_RADIUS[1] * 0.4, TRUNK_RADIUS[1], 0.3, near ? 5 : 3, 1, true).translate(0, 0.15, 0);
    parts.push(coloured(trunk, 0x5a4636));
    if (near) {
      parts.push(coloured(new THREE.ConeGeometry(0.3, 0.45, 7).translate(0, 0.38, 0), 0x2d4a2b));
      parts.push(coloured(new THREE.ConeGeometry(0.24, 0.4, 7).translate(0, 0.6, 0), 0x31502e));
      parts.push(coloured(new THREE.ConeGeometry(0.16, 0.36, 7).translate(0, 0.82, 0), 0x355632));
    } else {
      parts.push(coloured(new THREE.ConeGeometry(0.27, 0.85, 5).translate(0, 0.55, 0), 0x2f4c2c));
    }
  }
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  return g;
}
