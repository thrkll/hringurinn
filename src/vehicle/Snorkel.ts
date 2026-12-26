/**
 * A raised air intake (snorkel) fitted to a car's body: a black tube from the right front wing up
 * the A-pillar to a forward-facing ram head just above the roof, like the Safari snorkels on
 * Icelandic Pajeros. The path comes from the measured body (VehicleView), so it follows the model.
 * Root frame: +x left, +y up, +z forward; the snorkel goes on the right (−x, the passenger side).
 */
import * as THREE from 'three';

export interface SnorkelFit {
  /** Body vertices in the root frame (x, y, z triples). */
  points: Float32Array;
  /** Height and z of the windscreen's base on the middle line, and of the roof's front edge. */
  baseY: number;
  baseZ: number;
  roofY: number;
  roofZ: number;
}

/** Tube radius and its distance from the body surface (metres). */
const RADIUS = 0.045;
const OFFSET = RADIUS + 0.012;

/** The body's right-hand side at height y and z: the smallest x of the vertices near (y, z). */
function sideX(fit: SnorkelFit, y: number, z: number, fallback: number): number {
  const p = fit.points;
  let best = Infinity;
  for (let i = 0; i < p.length; i += 3) {
    if (Math.abs(p[i + 1] - y) < 0.07 && Math.abs(p[i + 2] - z) < 0.1 && p[i] < best) best = p[i];
  }
  return Number.isFinite(best) ? best : fallback;
}

export function buildSnorkel(fit: SnorkelFit, material: THREE.Material, grille: THREE.Material): THREE.Group {
  const group = new THREE.Group();
  group.name = 'snorkel';
  let halfWidth = 0;
  for (let i = 0; i < fit.points.length; i += 3) halfWidth = Math.max(halfWidth, -fit.points[i]);
  const { baseY, baseZ, roofY, roofZ } = fit;
  // The body's side where the pillar starts (at the wing's top edge, in front of the door mirror,
  // which sits higher up the pillar) and at the roof's front corner; the pillar runs straight
  // between them, so the mirror is never sampled.
  const xBase = sideX(fit, baseY + 0.02, baseZ + 0.05, -halfWidth) - OFFSET;
  const xTop = sideX(fit, roofY - 0.08, roofZ - 0.1, -halfWidth * 0.85) - OFFSET;
  // It comes out of the wing's side, ahead of the pillar.
  const lowY = baseY - 0.15, lowZ = baseZ + 0.25;
  const low = new THREE.Vector3(sideX(fit, lowY, lowZ, -halfWidth) - OFFSET, lowY, lowZ);
  const pts = [low, new THREE.Vector3(xBase, baseY + 0.03, baseZ + 0.03)];
  for (let k = 1; k <= 3; k++) {
    const t = k / 4;
    pts.push(new THREE.Vector3(xBase + (xTop - xBase) * t, baseY + (roofY - baseY) * t, baseZ + (roofZ - baseZ) * t));
  }
  const top = new THREE.Vector3(xTop, roofY + 0.05, roofZ - 0.02);
  pts.push(top);
  const tube = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 48, RADIUS, 10, false), material);
  tube.name = 'snorkelTube';
  group.add(tube);
  // The flange where it enters the wing.
  const flange = new THREE.Mesh(new THREE.CylinderGeometry(RADIUS * 1.7, RADIUS * 1.7, 0.012, 16).rotateZ(Math.PI / 2), material);
  flange.position.set(low.x + OFFSET - 0.008, low.y, low.z);
  group.add(flange);
  // The ram head on top, facing forward, with a dark grille.
  const head = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.07, 0.26, 18).rotateX(Math.PI / 2), material);
  head.position.set(top.x, top.y + 0.03, top.z + 0.05);
  group.add(head);
  const face = new THREE.Mesh(new THREE.CircleGeometry(0.064, 18), grille);
  face.position.set(top.x, top.y + 0.03, top.z + 0.181);
  group.add(face);
  const cap = new THREE.Mesh(new THREE.CircleGeometry(0.07, 18).rotateY(Math.PI), material);
  cap.position.set(top.x, top.y + 0.03, top.z - 0.08);
  group.add(cap);
  return group;
}
