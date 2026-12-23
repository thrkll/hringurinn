/**
 * Christmas mode: a big fir tree lashed to the roof (config.christmas), far too large for the car,
 * trunk forward, tip trailing behind, tied down with rope bands and dusted with snow. One merged,
 * vertex-coloured geometry shared by every car: one draw call. Built in tree units (+z forward,
 * the trunk's cut end at z = 0, the lowest branches at y = 0) and scaled to each car by VehicleView.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { config } from '../config.ts';

let shared: THREE.BufferGeometry | null = null;

/** Paints every vertex of `g`: `pick` gets the vertex normal and returns a colour. */
function paint(g: THREE.BufferGeometry, pick: (n: THREE.Vector3) => THREE.Color): THREE.BufferGeometry {
  const n = g.getAttribute('normal');
  const colours = new Float32Array(n.count * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < n.count; i++) {
    const c = pick(v.fromBufferAttribute(n, i));
    colours.set([c.r, c.g, c.b], i * 3);
  }
  return g.setAttribute('color', new THREE.BufferAttribute(colours, 3));
}

/** The tree geometry (lazy, shared). */
export function christmasTreeGeometry(): THREE.BufferGeometry {
  if (shared) return shared;
  const t = config.christmas.tree;
  const parts: THREE.BufferGeometry[] = [];
  const snow = new THREE.Color(t.snow);
  const wood = new THREE.Color(t.bark), cut = new THREE.Color(t.cutWood);
  const squash = t.squash;
  /** Foliage radius at distance u behind the cut end (0 in front of the lowest branches). */
  const radius = (u: number) => (u < t.bareTrunk ? 0 : t.radius * (1 - 0.88 * (u - t.bareTrunk) / (t.length - t.bareTrunk)));
  /** Height of the trunk above the roof at u: the tree sags so each tier rests on the roof. */
  const axisY = (u: number) => 0.95 * squash * Math.max(radius(u), radius(t.bareTrunk));

  // Foliage: overlapping cones, apex towards the tip, with ragged rims (branch tips of random
  // length, bent back towards the trunk), squashed by the ropes and resting on the roof.
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const foliage = t.length - t.bareTrunk;
  for (let k = 0; k < t.tiers; k++) {
    const start = t.bareTrunk + (k / t.tiers) * foliage * 0.94;
    const height = Math.min((foliage / t.tiers) * 2.3, t.length - start);
    const r = radius(start);
    const cone = new THREE.ConeGeometry(r, height, t.branches, 2, false);
    // One random reach and droop per branch, the same for the side and the base cap.
    const reach = Array.from({ length: t.branches }, () => 0.72 + 0.5 * random());
    const droop = Array.from({ length: t.branches }, () => random());
    const pos = cone.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const d = Math.hypot(x, z);
      if (d < 1e-4) continue;
      const b = Math.round(((Math.atan2(z, x) / (2 * Math.PI)) * t.branches + t.branches) % t.branches) % t.branches;
      const rim = y < -height / 4; // the base ring (the middle ring moves less)
      const f = rim ? reach[b] : 0.85 + 0.25 * reach[b] - 0.1;
      pos.setXYZ(i, x * f, y - (rim ? droop[b] * 0.15 * height : 0), z * f);
    }
    cone.computeVertexNormals();
    cone.rotateX(-Math.PI / 2) // apex to -z
      .rotateZ(k * 0.9) // stagger the branches
      .translate(0, 0, -start - height / 2)
      .scale(1, squash, 1)
      .translate(0, axisY(start), 0);
    const green = new THREE.Color(t.green).lerp(new THREE.Color(t.greenDark), random());
    parts.push(paint(cone.toNonIndexed(), (n) => green.clone().lerp(snow, THREE.MathUtils.smoothstep(n.y, 0.55, 0.95) * t.snowAmount)));
  }

  // Trunk: a short, bare stub in front, the cut end showing light wood.
  const trunk = new THREE.CylinderGeometry(t.trunkRadius, t.trunkRadius * 1.25, t.bareTrunk + 0.6, 7)
    .rotateX(Math.PI / 2)
    .translate(0, axisY(0), -(t.bareTrunk + 0.6) / 2);
  parts.push(paint(trunk.toNonIndexed(), (n) => (Math.abs(n.z) > 0.9 ? cut : wood)));

  // Rope bands around the tree, pulled tight (the branches bulge between them).
  const rope = new THREE.Color(t.rope);
  for (const at of t.ropes) {
    const u = t.bareTrunk + at * foliage;
    const r = radius(u) * 0.86;
    const band = new THREE.TorusGeometry(1, t.ropeThickness / r, 4, 14)
      .scale(r, r * squash, 1)
      .translate(0, axisY(u), -u);
    parts.push(paint(band.toNonIndexed(), () => rope));
  }

  for (const p of parts) for (const name of Object.keys(p.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'color') p.deleteAttribute(name);
  shared = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return shared;
}
