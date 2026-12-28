/**
 * Surveyed road markings (pipeline/build_markings.py: Vegagerðin's register of surface markings).
 * Each road of a road file gets a marking profile from the marking lines lying along it: every
 * `MARK_STEP` metres the pattern and offset of its centre line and the pattern of its left and
 * right edge lines. The ribbons carry the profile in their `mark` attribute (roads.ts) and the
 * road shader draws those patterns instead of its own markings. Edge lines keep the shader's
 * position (the class width), since the ribbon has that width; centre lines take the surveyed
 * offset (2+1 roads). Roads with too little of them surveyed keep the shader's markings.
 * Pure: no Three.js or DOM (the tile worker and the Node tests use it).
 */
import { pointAt, type RoadLine } from './roads.ts';

/** Shader pattern codes (RoadMaterial.ts markLine): index = code; 0 = no line. "a|b": a on the left. */
export const MARK_PATTERNS = ['none', 'solid', '3/9', '9/3', '1/3', '2/2', '3/3', '1/1', '3/1', '5/5', 'double', 'solid|3/9', '3/9|solid'];
const SWAP: Record<number, number> = { 11: 12, 12: 11 };

/** Profile spacing (metres). */
export const MARK_STEP = 2;
/** Share of a road's samples that must find a line for its profile to be used. */
const MIN_SURVEYED = 0.4;
const CELL = 16;

export interface MarkingFile {
  /** Per segment: kind (0 centre, 1 edge, 2 lane), pattern code, x0, z0, x1, z1 (grid metres). */
  segs: Float64Array;
  hash: Map<number, number[]>;
}

export interface RawMarkingFile {
  kinds: string[];
  patterns: string[];
  lines: number[][];
}

const cellKey = (cx: number, cz: number) => (cx + 0x8000) * 0x10000 + (cz + 0x8000);

export function parseMarkingFile(raw: RawMarkingFile): MarkingFile {
  const kind = raw.kinds.map((k) => (k === 'centre' ? 0 : k === 'edge' ? 1 : 2));
  const code = raw.patterns.map((p) => Math.max(1, MARK_PATTERNS.indexOf(p)));
  const segs: number[] = [];
  const hash = new Map<number, number[]>();
  for (const line of raw.lines) {
    let x = line[2] / 10, z = line[3] / 10;
    for (let i = 4; i + 1 < line.length; i += 2) {
      const nx = x + line[i] / 10, nz = z + line[i + 1] / 10;
      const s = segs.length / 6;
      segs.push(kind[line[0]], code[line[1]], x, z, nx, nz);
      const cx0 = Math.floor(Math.min(x, nx) / CELL), cx1 = Math.floor(Math.max(x, nx) / CELL);
      const cz0 = Math.floor(Math.min(z, nz) / CELL), cz1 = Math.floor(Math.max(z, nz) / CELL);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const k = cellKey(cx, cz);
          let list = hash.get(k);
          if (!list) hash.set(k, (list = []));
          list.push(s);
        }
      }
      x = nx;
      z = nz;
    }
  }
  return { segs: new Float64Array(segs), hash };
}

/** Values per profile sample: centre pattern, centre offset (m, + left), left and right edge
 *  patterns (-1: none surveyed on that side anywhere on the road, so the shader's own edge line),
 *  left and right edge offsets (m from the centreline, positive), left and right lane-line
 *  patterns (drawn halfway between the centre line and that side's edge). */
export const MARK_VALUES = 8;

/**
 * Sets `road.marks` (MARK_VALUES per MARK_STEP metres) and `road.markBreaks` on every road with
 * enough surveyed lines along it. `drivenHalf` per class; classes with none are skipped.
 */
export function markRoads(roads: RoadLine[], file: MarkingFile, drivenHalf: number[]): void {
  const { segs, hash } = file;
  const seen = new Set<number>();
  const V = MARK_VALUES;
  for (const road of roads) {
    const hw = drivenHalf[road.cls] ?? 0;
    if (!(hw > 0) || road.length < MARK_STEP) continue;
    const reach = hw + 1.5;
    // Most roads (town streets) have no marking lines near: a coarse check of the cells first.
    let near = 0;
    const checks = Math.ceil(road.length / CELL);
    for (let c = 0; c <= checks && !near; c++) {
      const [px, pz] = pointAt(road, (c / checks) * road.length);
      const cx = Math.floor(px / CELL), cz = Math.floor(pz / CELL);
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (hash.has(cellKey(cx + dx, cz + dz))) near++;
    }
    if (near === 0) continue;
    const n = Math.ceil(road.length / MARK_STEP);
    const out = new Float32Array(n * V);
    const centreMax = Math.min(2.5, 0.5 * hw + 0.3);
    let found = 0, anyLeft = false, anyRight = false;
    for (let i = 0; i < n; i++) {
      const [px, pz, tx, tz] = pointAt(road, (i + 0.5) * (road.length / n));
      let cBest = Infinity, cCode = 0, cOff = 0;
      let lBest = Infinity, lCode = 0, lOff = 0, rBest = Infinity, rCode = 0, rOff = 0;
      const lanes: number[] = []; // offset, code
      seen.clear();
      const cx0 = Math.floor((px - reach) / CELL), cx1 = Math.floor((px + reach) / CELL);
      const cz0 = Math.floor((pz - reach) / CELL), cz1 = Math.floor((pz + reach) / CELL);
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const list = hash.get(cellKey(cx, cz));
          if (!list) continue;
          for (const sg of list) {
            if (seen.has(sg)) continue;
            seen.add(sg);
            const o = sg * 6;
            const kind = segs[o];
            const ax = segs[o + 2], az = segs[o + 3], dx = segs[o + 4] - ax, dz = segs[o + 5] - az;
            const len = Math.hypot(dx, dz);
            if (len < 1e-6) continue;
            const dot = (dx * tx + dz * tz) / len;
            if (Math.abs(dot) < 0.9) continue; // not along the road
            // The road's cross-section line through (px, pz) meets the segment within it?
            const t = ((px - ax) * dx + (pz - az) * dz) / (len * len);
            if (t * len < -0.2 || (t - 1) * len > 0.2) continue;
            const qx = ax + dx * t, qz = az + dz * t;
            const off = (qx - px) * tz - (qz - pz) * tx; // + left (left normal = (tz, -tx))
            const ao = Math.abs(off);
            if (ao > reach) continue;
            const code = dot < 0 ? (SWAP[segs[o + 1]] ?? segs[o + 1]) : segs[o + 1];
            if (kind === 0) {
              if (ao <= centreMax && ao < cBest) {
                cBest = ao;
                cCode = code;
                cOff = off;
              }
            } else if (kind === 1) {
              // The edge line nearest the class's edge (inner median edges are nearer the centre).
              if (ao < EDGE_MIN) continue;
              const e = Math.abs(ao - hw);
              if (off > 0 && e < lBest) {
                lBest = e;
                lCode = code;
                lOff = ao;
              } else if (off < 0 && e < rBest) {
                rBest = e;
                rCode = code;
                rOff = ao;
              }
            } else if (ao > 0.8) {
              lanes.push(off, code);
            }
          }
        }
      }
      // Lane lines between the centre line and the edge on their side.
      let lLane = 0, rLane = 0;
      for (let k = 0; k < lanes.length; k += 2) {
        const off = lanes[k];
        if (off > 0 && off < (lCode ? lOff : hw) - 0.8) lLane = lanes[k + 1];
        else if (off < 0 && -off < (rCode ? rOff : hw) - 0.8) rLane = lanes[k + 1];
      }
      if (cCode || lCode || rCode) found++;
      anyLeft ||= lCode > 0;
      anyRight ||= rCode > 0;
      const b = i * V;
      out[b] = cCode;
      out[b + 1] = cOff;
      out[b + 2] = lCode;
      out[b + 3] = rCode;
      out[b + 4] = lOff;
      out[b + 5] = rOff;
      out[b + 6] = lLane;
      out[b + 7] = rLane;
    }
    if (found < MIN_SURVEYED * n) continue;
    smooth(out, n, hw);
    for (let i = 0; i < n; i++) {
      if (!anyLeft) out[i * V + 2] = -1;
      if (!anyRight) out[i * V + 3] = -1;
    }
    road.marks = out;
    const breaks: number[] = [];
    for (let i = 1; i < n; i++) {
      const a = (i - 1) * V, b = i * V;
      for (const c of CODES) {
        if (out[a + c] !== out[b + c]) {
          breaks.push(i * (road.length / n));
          break;
        }
      }
    }
    road.markBreaks = breaks;
  }
}

/** The pattern values of a profile sample. */
const CODES = [0, 2, 3, 6, 7];
/** Edge lines nearer the centreline than this (m) do not count (median edges, islands). */
const EDGE_MIN = 1.5;
/** Offsets are averaged over this many samples either side (with the same pattern). Centre
 *  offsets under OFFSET_MIN metres are faded out: survey noise and the rounded bends would make
 *  the line wander; real offsets (2+1 roads) are larger. */
const OFFSET_SAMPLES = 12;
const OFFSET_MIN = 0.6;
/** Only roads at least this wide (driven half width, m) take a centre offset: the ribbon is
 *  symmetric about our centreline, so on a two-lane road an offset line looks off the middle. */
const OFFSET_HALF_WIDTH = 5;

/** Fills one-sample gaps in each pattern and smooths the offsets (see OFFSET_SAMPLES); edge
 *  offsets stay on the ribbon, and are the class's edge line where there is no surveyed edge. */
function smooth(m: Float32Array, n: number, hw: number): void {
  const V = MARK_VALUES;
  for (const c of CODES) {
    for (let i = 1; i + 1 < n; i++) {
      const a = m[(i - 1) * V + c], b = m[(i + 1) * V + c];
      if (a === b && m[i * V + c] !== a) {
        m[i * V + c] = a;
        const o = c === 0 ? 1 : c === 2 ? 4 : c === 3 ? 5 : -1;
        if (o > 0) m[i * V + o] = 0.5 * (m[(i - 1) * V + o] + m[(i + 1) * V + o]);
      }
    }
  }
  const off = new Float32Array(n);
  for (const [c, o] of [[0, 1], [2, 4], [3, 5]]) {
    for (let i = 0; i < n; i++) {
      let sum = 0, k = 0;
      for (let j = Math.max(0, i - OFFSET_SAMPLES); j <= Math.min(n - 1, i + OFFSET_SAMPLES); j++) {
        if (m[j * V + c] !== m[i * V + c] || !m[j * V + c]) continue;
        sum += m[j * V + o];
        k++;
      }
      const v = k ? sum / k : 0;
      if (o === 1) {
        // Faded in between OFFSET_MIN ± 0.2 m, so the line does not jump where it crosses that.
        const t = Math.min(1, Math.max(0, (Math.abs(v) - OFFSET_MIN + 0.2) / 0.4));
        off[i] = hw >= OFFSET_HALF_WIDTH ? v * t * t * (3 - 2 * t) : 0;
      } else {
        off[i] = k ? Math.min(v, hw - 0.15) : hw - 0.35;
      }
    }
    for (let i = 0; i < n; i++) m[i * V + o] = off[i];
  }
}

/** The profile values at arc length s (into out[0..MARK_VALUES-1]); -1 first when the road has none. */
export function marksAt(road: RoadLine, s: number, out: number[]): void {
  const m = road.marks;
  const V = MARK_VALUES;
  if (!m) {
    out.fill(0);
    out[0] = -1;
    return;
  }
  const n = m.length / V;
  const i = Math.min(n - 1, Math.max(0, Math.floor((s / road.length) * n)));
  for (let k = 0; k < V; k++) out[k] = m[i * V + k];
}
