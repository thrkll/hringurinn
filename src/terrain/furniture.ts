/**
 * Road furniture on a terrain tile: edge posts (vegstikur) along rural roads and guard rails
 * (Vegagerðin's register, pipeline/build_rails.py). Built in the tile worker together with the
 * road ribbons, from the tile's own height grid, so it stands on the drawn surface. Pure: no
 * Three.js or DOM (the worker, the Node tests and RailColliders use it).
 *
 * Edge posts stand every `postSpacing` metres along a road (counted from its start, so tiles
 * agree), on both sides beyond the shoulder, and not inside junction zones, near line ends, in
 * towns (man-made land cover well away on both sides), on water, on another road, or where a
 * guard rail runs. Their reflectors
 * (the `glow` attribute) shine back at the headlights (FurnitureMaterial).
 *
 * Guard rails are the surveyed lines, densified and pushed out to the road's driven edge plus a
 * clearance where they would stand on the carriageway (placeRails); the side facing the road
 * gets the rail face, the other the posts.
 */
import { sampleGrid } from './heightGrid.ts';
import type { BridgeIndex } from './bridges.ts';
import { Builder, clipLine, type Samples } from './meshBuilder.ts';
import { deckLevel, sameLevel, type RoadLine } from './roads.ts';

/** Rail kinds (pipeline/rails/vegagerdin.json `kinds`). */
export const RAIL_KINDS = ['beam', 'wire', 'pipe', 'concrete'];

export interface RailLine {
  id: number;
  /** Index into RAIL_KINDS (-1: unknown, drawn as a beam). */
  kind: number;
  /** Between carriageways: both sides face a road. */
  median: boolean;
  xs: number[];
  zs: number[];
  cum: number[];
  length: number;
  /** Side the road is on: 1 left of the rail's direction, -1 right, 0 both (median). */
  face: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

export interface RailFile {
  rails: RailLine[];
}

/** Parses a rail file (decimetres from the grid origin) into metres. */
export function parseRailFile(raw: { kinds: string[]; rails: number[][] }): RailFile {
  const rails: RailLine[] = [];
  for (const r of raw.rails) {
    const xs: number[] = [];
    const zs: number[] = [];
    for (let k = 3; k + 1 < r.length; k += 2) {
      xs.push(r[k] / 10);
      zs.push(r[k + 1] / 10);
    }
    if (xs.length < 2) continue;
    const line: RailLine = { id: r[0], kind: RAIL_KINDS.indexOf(raw.kinds[r[1]]), median: r[2] === 1, xs, zs, cum: [], length: 0, face: r[2] === 1 ? 0 : 1, minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
    measure(line);
    rails.push(line);
  }
  return { rails };
}

function measure(r: RailLine): void {
  r.cum = [0];
  r.minX = r.maxX = r.xs[0];
  r.minZ = r.maxZ = r.zs[0];
  for (let k = 1; k < r.xs.length; k++) {
    r.cum.push(r.cum[k - 1] + Math.hypot(r.xs[k] - r.xs[k - 1], r.zs[k] - r.zs[k - 1]));
    r.minX = Math.min(r.minX, r.xs[k]);
    r.maxX = Math.max(r.maxX, r.xs[k]);
    r.minZ = Math.min(r.minZ, r.zs[k]);
    r.maxZ = Math.max(r.maxZ, r.zs[k]);
  }
  r.length = r.cum[r.cum.length - 1];
}

/**
 * The road a point belongs to: fills out = [x, z, driven half width, class] with the closest
 * centreline point of the road whose driven edge is nearest, and that road's class. Returns
 * false when there is none near.
 */
export type ClosestRoad = (x: number, z: number, out: number[]) => boolean;

/** Options for placeRails. */
export interface PlaceRailOptions {
  /** Gap kept between a rail and the driven edge of its road (metres). */
  clearance: number;
  /** Sample spacing (metres). */
  step?: number;
  /** A point this far or farther inside a driven edge is not pushed out but dropped (metres). */
  maxPush?: number;
  /** Pieces shorter than this are dropped (metres). */
  minPiece?: number;
  /** Roads at least this wide (driven half width, metres) are divided carriageways drawn as one
   *  line: a rail mostly deep inside one is its median barrier and goes on the centreline. */
  medianHalf?: number;
  /** True where (x, z) lies on the carriageway of a road other than the one whose centreline is
   *  nearest: median rails are cut there (a road joining or crossing a divided one). */
  onOther?: (x: number, z: number) => boolean;
  /** True under or on a bridge deck (within RAIL_DECK_MARGIN of it): such points are left alone
   *  (the deck has its own parapets, and the road over or under it is another level). */
  skip?: (x: number, z: number) => boolean;
  /** Per class index: one direction of travel (a carriageway of a divided road, a ramp). A median
   *  rail is never put on such a road's centreline: one mostly inside it is kept off it instead. */
  oneWay?: boolean[];
  /** Surveyed median rails stay where surveyed (only deck points are left out): the drawn road
   *  surfaces follow the same survey, so its median lies between their carriageways. */
  keepMedians?: boolean;
}

/** Rail points within this distance of a bridge deck's edge (metres) belong to the bridge: its
 *  parapet takes their place, in placement (left alone), drawing and physics alike. */
export const RAIL_DECK_MARGIN = 1.5;

/** A point this far inside a driven edge is on the carriageway (metres). */
const ON_CARRIAGEWAY = 0.3;
/** A surveyed median rail mostly this far inside its road's driven edge runs down the middle of
 *  a road drawn as one line, not between two carriageways (metres). */
const MEDIAN_INSIDE = 1;
/** How far beyond its road's driven edge a median point still goes on the centreline (metres):
 *  where the median widens (an interchange) and the survey strays past our edge. */
const MEDIAN_REACH = 2;

/** placeRails for a rail kept where surveyed: densified to `step`, split where it runs onto a
 *  bridge deck. */
function keepSurveyed(r: RailLine, skip: ((x: number, z: number) => boolean) | undefined, step: number, minPiece: number, placed: RailLine[]): void {
  const xs: number[] = [], zs: number[] = [], cum: number[] = [];
  for (let k = 0; k + 1 < r.xs.length; k++) {
    const m = Math.max(1, Math.ceil((r.cum[k + 1] - r.cum[k]) / step));
    for (let j = 0; j < m; j++) {
      xs.push(r.xs[k] + ((r.xs[k + 1] - r.xs[k]) * j) / m);
      zs.push(r.zs[k] + ((r.zs[k + 1] - r.zs[k]) * j) / m);
      cum.push(r.cum[k] + ((r.cum[k + 1] - r.cum[k]) * j) / m);
    }
  }
  xs.push(r.xs[r.xs.length - 1]);
  zs.push(r.zs[r.zs.length - 1]);
  cum.push(r.length);
  const n = xs.length;
  let piece = 0;
  for (let i = 0; i < n; ) {
    if (skip?.(xs[i], zs[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && !skip?.(xs[j + 1], zs[j + 1])) j++;
    if (j > i && cum[j] - cum[i] >= minPiece) {
      const line: RailLine = piece === 0 ? r : { ...r, id: r.id * 64 + piece };
      line.xs = xs.slice(i, j + 1);
      line.zs = zs.slice(i, j + 1);
      line.face = 0;
      measure(line);
      placed.push(line);
      piece++;
    }
    i = j + 1;
  }
  if (piece === 0) {
    r.xs = [];
    r.zs = [];
    measure(r);
  }
}

/**
 * Places surveyed guard rails beside the drawn roads. Densifies them to `step` metres, pushes
 * points that lie a little inside a road's driven half width + `clearance` out to that distance,
 * and drops points that lie deep inside a carriageway (more than `maxPush` to push out: the survey
 * and our road disagree there, typically a rail end at a junction, a ramp splitting off or a road
 * crossing), as well as points and segments that still end up on any carriageway (a push off one
 * road onto another, between a ramp and its main road). Rails are split where points are dropped;
 * the first piece keeps the rail object and its id, further pieces get ids `id * 64 + piece`.
 * A median rail on a road drawn as one line (most of it inside that road) goes on the road's
 * centreline, where the markings divide the directions: the survey's median is off our centreline
 * by up to several metres (a 2+1 road's barrier changes sides, the median widens at
 * interchanges), which put it in a lane. Its points near no part of that road are dropped. A
 * median rail between two carriageways, or mostly inside a one-way one (`oneWay`: our line is
 * off the real carriageway), is kept off the carriageways like any rail. A rail deep inside a road at least
 * `medianHalf` wide is taken for a median the survey does not mark. Sets each rail's face from
 * the side most of its points see the road on. With `keepMedians`, median rails stay as surveyed.
 * Returns the placed pieces. Coordinates as the roads'.
 */
export function placeRails(rails: RailLine[], closest: ClosestRoad, options: PlaceRailOptions | number, legacyStep?: number): RailLine[] {
  const o: PlaceRailOptions = typeof options === 'number' ? { clearance: options, step: legacyStep } : options;
  const step = o.step ?? 3, maxPush = o.maxPush ?? 2.5, minPiece = o.minPiece ?? 4, clearance = o.clearance;
  const out = [0, 0, 0, 0];
  const placed: RailLine[] = [];
  const onCarriageway = (x: number, z: number) =>
    !o.skip?.(x, z) && closest(x, z, out) && Math.hypot(x - out[0], z - out[1]) < out[2] - ON_CARRIAGEWAY;
  for (const r of rails) {
    if (o.keepMedians && r.median) {
      keepSurveyed(r, o.skip, step, minPiece, placed);
      continue;
    }
    const xs: number[] = [];
    const zs: number[] = [];
    for (let k = 0; k + 1 < r.xs.length; k++) {
      const n = Math.max(1, Math.ceil((r.cum[k + 1] - r.cum[k]) / step));
      for (let j = 0; j < n; j++) {
        xs.push(r.xs[k] + ((r.xs[k + 1] - r.xs[k]) * j) / n);
        zs.push(r.zs[k] + ((r.zs[k + 1] - r.zs[k]) * j) / n);
      }
    }
    xs.push(r.xs[r.xs.length - 1]);
    zs.push(r.zs[r.zs.length - 1]);
    const n = xs.length;
    let median = r.median;
    let snapped = false; // on a road's centreline
    const keep = new Uint8Array(n).fill(1);
    // A median barrier down the middle of a road drawn as one line: most points inside the road
    // (deep inside a wide one, for a rail the survey does not mark as a median). Its road is of
    // the class most of those points belong to (a road is split into several lines).
    if (median || o.medianHalf !== undefined) {
      const inside = new Map<number, number>();
      for (let i = 0; i < n; i++) {
        if (o.skip?.(xs[i], zs[i]) || !closest(xs[i], zs[i], out)) continue;
        const d = Math.hypot(xs[i] - out[0], zs[i] - out[1]);
        if (o.oneWay?.[out[3]]) continue;
        if (median ? d < out[2] - MEDIAN_INSIDE : out[2] >= o.medianHalf! && d < out[2] - maxPush) inside.set(out[3], (inside.get(out[3]) ?? 0) + 1);
      }
      let cls = -1, most = 0;
      for (const [c, count] of inside) if (count > most) [cls, most] = [c, count];
      if (most > n / 2) {
        median = true;
        snapped = true;
        // On bridge decks too: those parts are not drawn (the parapets are), but they end the
        // drawn rail at the deck where the rest of it runs.
        for (let i = 0; i < n; i++) {
          if (closest(xs[i], zs[i], out) && out[3] === cls && Math.hypot(xs[i] - out[0], zs[i] - out[1]) < out[2] + MEDIAN_REACH) {
            xs[i] = out[0];
            zs[i] = out[1];
          } else keep[i] = 0;
        }
      }
    }
    let votes = 0;
    for (let i = 0; i < n; i++) {
      if (o.skip?.(xs[i], zs[i]) || !closest(xs[i], zs[i], out)) continue;
      const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
      const tx = xs[b] - xs[a], tz = zs[b] - zs[a];
      const dx = xs[i] - out[0], dz = zs[i] - out[1];
      // Left normal of the rail = (tz, -tx); the road lies at -d from the point.
      votes += -dx * tz + dz * tx > 0 ? 1 : -1;
      const d = Math.hypot(dx, dz);
      // A median between carriageways leaves only their driven width: the gap is often narrow.
      const need = out[2] + (median ? 0 : clearance);
      if (snapped || d >= need) continue;
      if (need - d > maxPush) keep[i] = 0;
      else if (d > 0.05) {
        xs[i] = out[0] + (dx * need) / d;
        zs[i] = out[1] + (dz * need) / d;
      }
    }
    // Pushed off one road onto another, or crossing a carriageway between two samples: break there.
    const breakAfter = new Uint8Array(n);
    if (snapped && o.onOther) {
      for (let i = 0; i < n; i++) if (keep[i] && !o.skip?.(xs[i], zs[i]) && o.onOther(xs[i], zs[i])) keep[i] = 0;
    }
    if (!snapped) {
      for (let i = 0; i < n; i++) if (keep[i] && onCarriageway(xs[i], zs[i])) keep[i] = 0;
      for (let i = 0; i + 1 < n; i++) {
        if (keep[i] && keep[i + 1] && onCarriageway((xs[i] + xs[i + 1]) / 2, (zs[i] + zs[i + 1]) / 2)) breakAfter[i] = 1;
      }
    }
    const face = median ? 0 : votes >= 0 ? 1 : -1;
    let piece = 0;
    for (let i = 0; i < n; ) {
      if (!keep[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < n && keep[j + 1] && !breakAfter[j]) j++;
      // Points snapped onto a centreline can coincide (at its vertices): keep them 0.2 m apart.
      const px = [xs[i]], pz = [zs[i]];
      for (let k = i + 1; k <= j; k++) {
        const last = px.length - 1;
        if (Math.hypot(xs[k] - px[last], zs[k] - pz[last]) >= 0.2) {
          px.push(xs[k]);
          pz.push(zs[k]);
        } else if (k === j && last > 0) {
          px[last] = xs[k]; // the piece still ends at its last point
          pz[last] = zs[k];
        }
      }
      let len = 0;
      for (let k = 1; k < px.length; k++) len += Math.hypot(px[k] - px[k - 1], pz[k] - pz[k - 1]);
      if (px.length >= 2 && len >= minPiece) {
        const line: RailLine = piece === 0 ? r : { ...r, id: r.id * 64 + piece };
        line.xs = px;
        line.zs = pz;
        line.face = face;
        line.median = median;
        measure(line);
        placed.push(line);
        piece++;
      }
      i = j + 1;
    }
    if (piece === 0) {
      // Nothing left: keep the object consistent for callers that still hold it.
      r.xs = [];
      r.zs = [];
      measure(r);
    }
  }
  return placed;
}

/** Cell size of RoadIndex's fine hash (clearOf, metres). */
const FINE_CELL = 12;

/** Spatial index of road centreline segments, for the furniture's "which road is here" questions. */
export class RoadIndex {
  /** Result of closest(): the point on the road and how far beyond its driven edge (x, z) is. */
  px = 0;
  pz = 0;
  clear = Infinity;
  road = -1;
  private readonly hash = new Map<number, number[]>();
  private readonly roads: RoadLine[];
  private readonly half: number[];
  private readonly maxHalf: number;
  private fine: Map<number, number[]> | null = null;
  private readonly cell: number;

  constructor(roads: RoadLine[], drivenHalf: number[], cell = 32) {
    this.roads = roads;
    this.half = drivenHalf;
    this.maxHalf = Math.max(0, ...drivenHalf);
    this.cell = cell;
    for (let r = 0; r < roads.length; r++) {
      const road = roads[r];
      for (let k = 0; k + 1 < road.xs.length; k++) {
        const cx0 = Math.floor(Math.min(road.xs[k], road.xs[k + 1]) / cell), cx1 = Math.floor(Math.max(road.xs[k], road.xs[k + 1]) / cell);
        const cz0 = Math.floor(Math.min(road.zs[k], road.zs[k + 1]) / cell), cz1 = Math.floor(Math.max(road.zs[k], road.zs[k + 1]) / cell);
        for (let cz = cz0; cz <= cz1; cz++) {
          for (let cx = cx0; cx <= cx1; cx++) {
            const key = (cx + 0x8000) * 0x10000 + (cz + 0x8000);
            let list = this.hash.get(key);
            if (!list) this.hash.set(key, (list = []));
            list.push(r, k);
          }
        }
      }
    }
  }

  /** The road whose driven edge is nearest (x, z), within `radius` of its centreline, other
   *  than road `exclude`. Fills px, pz, clear and road. */
  closest(x: number, z: number, radius: number, exclude = -1): boolean {
    const c = this.cell;
    this.clear = Infinity;
    this.road = -1;
    for (let cz = Math.floor((z - radius) / c); cz <= Math.floor((z + radius) / c); cz++) {
      for (let cx = Math.floor((x - radius) / c); cx <= Math.floor((x + radius) / c); cx++) {
        const list = this.hash.get((cx + 0x8000) * 0x10000 + (cz + 0x8000));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          const r = list[i];
          if (r === exclude) continue;
          const road = this.roads[r], k = list[i + 1];
          const ax = road.xs[k], az = road.zs[k], dx = road.xs[k + 1] - ax, dz = road.zs[k + 1] - az;
          const l2 = dx * dx + dz * dz;
          const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
          const qx = ax + dx * t, qz = az + dz * t;
          const d = Math.hypot(x - qx, z - qz);
          if (d > radius) continue;
          const clear = d - (this.half[road.cls] ?? 3);
          if (clear < this.clear) {
            this.clear = clear;
            this.px = qx;
            this.pz = qz;
            this.road = r;
          }
        }
      }
    }
    return this.road >= 0;
  }

  /**
   * How far (x, z) lies beyond the driven edge of the nearest other drawn road (negative: inside
   * its carriageway), for the ribbons' overlap mask (roads.ts RoadOverlap). Leaves out `self`,
   * roads not drawn (`drawn[class]` ≤ 0), roads more minor than `maxClass` (a larger class index),
   * roads on another level (`level`: self's deck height there, NaN on the ground; a road on a
   * deck counts only for a point on a deck of about its height), and a road whose nearest point is an
   * end that meets one of self's ends (the same street split into ways, or a corner: findJunctions
   * handles those). With `interior`, also roads whose nearest point is one of their ends (a road
   * ending on self's centreline is a T, not an overlap of self's centre). 99 when none is near.
   */
  clearOf(x: number, z: number, self: RoadLine, drawn: number[], maxClass = Infinity, interior = false, level = NaN): number {
    // Only a carriageway that can reach (x, z) matters (the result is used where it is below ~1 m).
    const radius = this.maxHalf + 1;
    const c = FINE_CELL;
    const hash = this.fineHash();
    let best = 99;
    const sx0 = self.xs[0], sz0 = self.zs[0], sx1 = self.xs[self.xs.length - 1], sz1 = self.zs[self.zs.length - 1];
    for (let cz = Math.floor((z - radius) / c); cz <= Math.floor((z + radius) / c); cz++) {
      for (let cx = Math.floor((x - radius) / c); cx <= Math.floor((x + radius) / c); cx++) {
        const list = hash.get((cx + 0x8000) * 0x10000 + (cz + 0x8000));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          const road = this.roads[list[i]];
          if (road === self || !(drawn[road.cls] > 0) || road.cls > maxClass) continue;
          const k = list[i + 1];
          const ax = road.xs[k], az = road.zs[k], dx = road.xs[k + 1] - ax, dz = road.zs[k + 1] - az;
          const l2 = dx * dx + dz * dz;
          const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
          const qx = ax + dx * t, qz = az + dz * t;
          const clear = Math.hypot(x - qx, z - qz) - (this.half[road.cls] ?? 3);
          if (clear >= best) continue;
          const atEnd = (k === 0 && t === 0) || (k === road.xs.length - 2 && t === 1);
          if (atEnd && (interior || Math.hypot(qx - sx0, qz - sz0) < 1 || Math.hypot(qx - sx1, qz - sz1) < 1)) continue;
          if (road.spans || !Number.isNaN(level)) {
            if (!sameLevel(level, deckLevel(road, road.cum[k] + Math.sqrt(l2) * t, 1))) continue;
          }
          best = clear;
        }
      }
    }
    return best;
  }

  /** The segment hash in FINE_CELL cells, for clearOf (built on first use). */
  private fineHash(): Map<number, number[]> {
    if (this.fine) return this.fine;
    const hash = (this.fine = new Map<number, number[]>());
    const c = FINE_CELL;
    for (let r = 0; r < this.roads.length; r++) {
      const road = this.roads[r];
      for (let k = 0; k + 1 < road.xs.length; k++) {
        const cx0 = Math.floor(Math.min(road.xs[k], road.xs[k + 1]) / c), cx1 = Math.floor(Math.max(road.xs[k], road.xs[k + 1]) / c);
        const cz0 = Math.floor(Math.min(road.zs[k], road.zs[k + 1]) / c), cz1 = Math.floor(Math.max(road.zs[k], road.zs[k + 1]) / c);
        for (let cz = cz0; cz <= cz1; cz++) {
          for (let cx = cx0; cx <= cx1; cx++) {
            const key = (cx + 0x8000) * 0x10000 + (cz + 0x8000);
            let list = hash.get(key);
            if (!list) hash.set(key, (list = []));
            list.push(r, k);
          }
        }
      }
    }
    return hash;
  }

  /** As placeRails' onOther: (x, z) on the carriageway of a road other than its own (the one
   *  it lies deepest in). */
  onOtherRoad(radius = 20): (x: number, z: number) => boolean {
    return (x, z) => {
      if (!this.closest(x, z, radius)) return false;
      return this.closest(x, z, radius, this.road) && this.clear < -ON_CARRIAGEWAY;
    };
  }

  /** Signed distance (metres, negative inside) from a grid point to the edge of the drawn road
   *  surface there (surfaces.ts), NaN where unknown: the driven half widths become the real ones. */
  edge: ((x: number, z: number) => number) | null = null;

  /** The real half width of the road whose closest point is (cx, cz) towards (x, z): the class's
   *  where the surface is unknown there. */
  halfToward(x: number, z: number, cx: number, cz: number, cls: number): number {
    const hw = this.half[cls] ?? 3;
    const d = this.edge ? this.edge(x, z) : NaN;
    if (!Number.isFinite(d)) return hw;
    return Math.min(hw + 6, Math.max(0.5, Math.hypot(x - cx, z - cz) - d));
  }

  /** As a ClosestRoad for placeRails. */
  closestRoad(radius = 20): ClosestRoad {
    return (x, z, out) => {
      if (!this.closest(x, z, radius)) return false;
      out[0] = this.px;
      out[1] = this.pz;
      out[2] = this.halfToward(x, z, this.px, this.pz, this.roads[this.road].cls);
      out[3] = this.roads[this.road].cls;
      return true;
    };
  }
}

export interface FurnitureParams {
  tileCells: number;
  apron: number;
  cellSize: number;
  /** The tile's north-west corner relative to the grid origin (metres, x east, z south). */
  offsetX: number;
  offsetZ: number;
  /** Driven half width per road class (metres). */
  drivenHalf: number[];
  /** Edge-post distance from the centreline per road class (metres); 0: no posts. */
  postOffsets: number[];
  /** Per road class: 1 = posts only on the right of the direction of travel (one-way carriageways). */
  postRightOnly: number[];
  postSpacing: number;
  /** Post height above the ground, width across the road, depth along it, black band at the top. */
  postSize: [height: number, width: number, depth: number, band: number];
  /** Metres free of posts beyond a junction zone and at a line end. */
  postGap: number;
  /** Land-cover ids where no post stands (water, no data). */
  postSkip: number[];
  /** Land-cover ids of towns, and how far out on both sides (m) they mean a road is in town:
   *  the land cover marks road corridors themselves as man-made land, so the verge says little. */
  townMaterials: number[];
  townDistance: number;
  /** Rail sample spacing (metres). */
  railStep: number;
  /** Linear RGB colours. */
  colours: { post: number[]; band: number[]; reflector: number[]; steel: number[]; cable: number[]; concrete: number[]; railPost: number[] };
  /** The ground where it is not the terrain's (road surfaces with their own heights; tile metres).
   *  Set in the worker. */
  ground?: ((x: number, z: number) => number) | null;
}

export interface FurnitureArrays {
  positions: Float32Array;
  normals: Float32Array;
  /** Linear RGB, 0–255. */
  colours: Uint8Array;
  /** Reflector corners: 1–4 for (−, −), (+, −), (+, +), (−, +) across × up, across being
   *  up × normal; 0 elsewhere. The shader grows reflectors to a minimum size on screen. */
  glow: Uint8Array;
  indices: Uint16Array | Uint32Array;
  /** Indices of the bridges, which come first (the rest, edge posts and rails, can be left out far away). */
  bridgeIndices?: number;
}

/** Reflector corner codes (see FurnitureArrays.glow) for corners at −, +, +, − along the road's
 *  left normal and −, −, +, + up, on a face whose normal points along the road (f = 1) or back. */
const REFLECTOR_CORNERS = [
  [1, 2, 3, 4],
  [2, 1, 4, 3],
];

/**
 * Builds the furniture of one tile. `roads` are the root's road lines (with junctions from
 * findJunctions), `index` their RoadIndex, `rails` the root's placed rails (or null).
 */
export function buildFurniture(
  roads: RoadLine[],
  index: RoadIndex,
  rails: RailLine[] | null,
  h: Float32Array,
  materials: Uint8Array | null,
  p: FurnitureParams,
  decks: BridgeIndex | null = null,
): FurnitureArrays | null {
  const out = new Builder();
  furnitureInto(out, roads, index, rails, h, materials, p, decks);
  return finishArrays(out);
}

/** As buildFurniture, into a builder (the worker adds the bridges to the same mesh). Posts and
 *  rails leave out bridge decks (`decks`), whose parapets take their place. */
export function furnitureInto(
  out: Builder,
  roads: RoadLine[],
  index: RoadIndex,
  rails: RailLine[] | null,
  h: Float32Array,
  materials: Uint8Array | null,
  p: FurnitureParams,
  decks: BridgeIndex | null,
): void {
  const size = p.tileCells * p.cellSize;
  const inv = 1 / p.cellSize;
  const height = p.ground ?? ((x: number, z: number) => sampleGrid(h, p.tileCells, p.apron, x * inv, z * inv));
  const onDeck = (x: number, z: number) => decks !== null && decks.count > 0 && !Number.isNaN(decks.heightAt(x + p.offsetX, z + p.offsetZ, RAIL_DECK_MARGIN));

  // Rails first: posts keep clear of them.
  const railPts: number[] = []; // tile-local x, z of rail samples
  for (const r of rails ?? []) {
    if (r.maxX < p.offsetX - 5 || r.minX > p.offsetX + size + 5 || r.maxZ < p.offsetZ - 5 || r.minZ > p.offsetZ + size + 5) continue;
    for (const piece of clipRail(r, p, height)) {
      for (const part of splitWhere(piece, onDeck)) {
        for (let i = 0; i < part.x.length; i++) railPts.push(part.x[i], part.z[i]);
        emitRail(out, r, part, p);
      }
    }
  }
  emitPosts(out, roads, index, railPts, materials, height, p, onDeck);
}

/** The parts of a sampled line where `drop` is false at every sample. */
function splitWhere(q: Samples, drop: (x: number, z: number) => boolean): Samples[] {
  const parts: Samples[] = [];
  let cur: Samples | null = null;
  for (let i = 0; i < q.x.length; i++) {
    if (drop(q.x[i], q.z[i])) {
      cur = null;
      continue;
    }
    if (!cur) parts.push((cur = { x: [], z: [], y: [], s: [], tx: [], tz: [] }));
    cur.x.push(q.x[i]);
    cur.z.push(q.z[i]);
    cur.y.push(q.y[i]);
    cur.s.push(q.s[i]);
    cur.tx.push(q.tx[i]);
    cur.tz.push(q.tz[i]);
  }
  return parts.filter((r) => r.x.length >= 2);
}

/** The builder's lists as typed arrays (null when empty). */
export function finishArrays(out: Builder): FurnitureArrays | null {
  if (out.idx.length === 0) return null;
  const n = out.pos.length / 3;
  return {
    positions: new Float32Array(out.pos),
    normals: new Float32Array(out.nrm),
    colours: new Uint8Array(out.col),
    glow: new Uint8Array(out.glow),
    indices: n > 65535 ? new Uint32Array(out.idx) : new Uint16Array(out.idx),
  };
}

/** The rail's pieces inside the tile, sampled every railStep metres (and at its vertices). */
function clipRail(r: RailLine, p: FurnitureParams, height: (x: number, z: number) => number): Samples[] {
  return clipLine(r.xs, r.zs, r.cum, p.tileCells * p.cellSize, p.offsetX, p.offsetZ, p.railStep, (x, z) => height(x, z));
}

/**
 * A strip along the samples at `offset` metres towards side (sx = ±1 × left normal), from y0 to
 * y1 above the ground, facing that side tilted up by `tilt` (−1..1).
 */
function strip(out: Builder, q: Samples, side: number, offset: number, y0: number, y1: number, tilt: number, c: number[]): void {
  const nr = Math.sqrt(1 - tilt * tilt);
  let prevA = -1, prevB = -1;
  for (let i = 0; i < q.x.length; i++) {
    const lx = q.tz[i] * side, lz = -q.tx[i] * side; // towards the side
    const x = q.x[i] + lx * offset, z = q.z[i] + lz * offset;
    const a = out.vertex(x, q.y[i] + y0, z, lx * nr, tilt, lz * nr, c, 0);
    const b = out.vertex(x, q.y[i] + y1, z, lx * nr, tilt, lz * nr, c, 0);
    if (i > 0) out.quad(prevA, a, b, prevB);
    prevA = a;
    prevB = b;
  }
}

/** Posts every `spacing` metres along the rail (by its own arc length, so tiles agree). */
function railPosts(out: Builder, q: Samples, side: number, offset: number, spacing: number, half: number, top: number, c: number[]): void {
  for (let i = 0; i + 1 < q.x.length; i++) {
    const s0 = q.s[i], s1 = q.s[i + 1];
    for (let s = Math.ceil(s0 / spacing) * spacing; s < s1; s += spacing) {
      const t = (s - s0) / (s1 - s0);
      const lx = q.tz[i] * side, lz = -q.tx[i] * side;
      const x = q.x[i] + (q.x[i + 1] - q.x[i]) * t + lx * offset;
      const z = q.z[i] + (q.z[i + 1] - q.z[i]) * t + lz * offset;
      const y = q.y[i] + (q.y[i + 1] - q.y[i]) * t;
      out.box(x, z, y - 0.2, y + top, q.tx[i], q.tz[i], half, half, c, true);
    }
  }
}

/** W-beam rows from the top down: [top, bottom, tilt] (two bulges, each lit from above and below). */
const BEAM_ROWS = [
  [0.75, 0.675, 0.5],
  [0.675, 0.6, -0.5],
  [0.6, 0.525, 0.5],
  [0.525, 0.45, -0.5],
];
/** New Jersey concrete barrier profile: (across, height) from one foot to the other. */
const BARRIER = [-0.3, -0.1, -0.3, 0.08, -0.12, 0.3, -0.08, 0.82, 0.08, 0.82, 0.12, 0.3, 0.3, 0.08, 0.3, -0.1];

function emitRail(out: Builder, r: RailLine, q: Samples, p: FurnitureParams): void {
  const col = p.colours;
  // Sides that face a road: the road side (face = 1: left), or both on a median.
  const sides = r.face === 0 ? [1, -1] : [r.face];
  const back = r.face === 0 ? 0 : -r.face; // where the posts go
  switch (RAIL_KINDS[r.kind] ?? 'beam') {
    case 'wire':
      for (const y of [0.5, 0.6, 0.7, 0.8]) {
        strip(out, q, 1, 0, y - 0.012, y + 0.012, 0, col.cable);
        strip(out, q, -1, 0, y - 0.012, y + 0.012, 0, col.cable);
      }
      railPosts(out, q, 1, 0, 3, 0.03, 0.85, col.railPost);
      break;
    case 'pipe':
      for (const y of [0.5, 0.8]) {
        for (const side of [1, -1]) {
          strip(out, q, side, 0, y, y + 0.045, 0.6, col.steel);
          strip(out, q, side, 0, y - 0.045, y, -0.6, col.steel);
        }
      }
      railPosts(out, q, back || 1, back ? 0.08 : 0, 2, 0.04, 0.82, col.railPost);
      break;
    case 'concrete':
      for (let k = 0; k + 3 < BARRIER.length; k += 2) {
        const a0 = BARRIER[k], y0 = BARRIER[k + 1], a1 = BARRIER[k + 2], y1 = BARRIER[k + 3];
        // Outward normal of the profile edge (across, up).
        const ea = a1 - a0, ey = y1 - y0, el = Math.hypot(ea, ey);
        const na = ey / el, ny = -ea / el;
        concreteFace(out, q, a0, y0, a1, y1, na, ny, col.concrete);
      }
      break;
    default:
      for (const side of sides) {
        const off = r.face === 0 ? 0.1 : 0;
        for (const [top, bottom, tilt] of BEAM_ROWS) strip(out, q, side, off, bottom, top, tilt, col.steel);
        if (r.face !== 0) strip(out, q, -side, 0.03, 0.45, 0.75, 0, col.steel);
      }
      railPosts(out, q, back || 1, back ? 0.12 : 0, 2, 0.05, 0.72, col.railPost);
  }
}

function concreteFace(out: Builder, q: Samples, a0: number, y0: number, a1: number, y1: number, na: number, ny: number, c: number[]): void {
  let prevA = -1, prevB = -1;
  for (let i = 0; i < q.x.length; i++) {
    const lx = q.tz[i], lz = -q.tx[i];
    const a = out.vertex(q.x[i] + lx * a0, q.y[i] + y0, q.z[i] + lz * a0, lx * na, ny, lz * na, c, 0);
    const b = out.vertex(q.x[i] + lx * a1, q.y[i] + y1, q.z[i] + lz * a1, lx * na, ny, lz * na, c, 0);
    if (i > 0) out.quad(prevA, a, b, prevB);
    prevA = a;
    prevB = b;
  }
}

const LEFT = -1, RIGHT = 1, BOTH = 0;

function emitPosts(
  out: Builder,
  roads: RoadLine[],
  index: RoadIndex,
  railPts: number[],
  materials: Uint8Array | null,
  height: (x: number, z: number) => number,
  p: FurnitureParams,
  onDeck: (x: number, z: number) => boolean,
): void {
  const size = p.tileCells * p.cellSize;
  const n = p.tileCells + 1 + 2 * p.apron;
  const [ph, pw, pd, band] = p.postSize;
  const col = p.colours;
  const skip = new Set(p.postSkip);
  const town = new Set(p.townMaterials);
  // Land cover at tile-local (x, z), the nearest sample (clamped to the tile and its apron).
  const material = (x: number, z: number) => {
    if (!materials) return -1;
    const i = Math.min(n - 1, Math.max(0, Math.round(x / p.cellSize) + p.apron));
    const j = Math.min(n - 1, Math.max(0, Math.round(z / p.cellSize) + p.apron));
    return materials[j * n + i];
  };
  const margin = Math.max(...p.postOffsets) + 1;
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    const o = p.postOffsets[road.cls] ?? 0;
    if (!(o > 0)) continue;
    if (road.maxX < p.offsetX - margin || road.minX > p.offsetX + size + margin || road.maxZ < p.offsetZ - margin || road.minZ > p.offsetZ + size + margin) continue;
    const through = road.through ?? 0;
    for (let k = 0; k + 1 < road.xs.length; k++) {
      const s0 = road.cum[k], s1 = road.cum[k + 1];
      if (s1 - s0 < 1e-6) continue;
      const ax = road.xs[k] - p.offsetX, az = road.zs[k] - p.offsetZ;
      if (Math.max(ax, road.xs[k + 1] - p.offsetX) < -margin || Math.min(ax, road.xs[k + 1] - p.offsetX) > size + margin) continue;
      if (Math.max(az, road.zs[k + 1] - p.offsetZ) < -margin || Math.min(az, road.zs[k + 1] - p.offsetZ) > size + margin) continue;
      const tx = (road.xs[k + 1] - road.xs[k]) / (s1 - s0), tz = (road.zs[k + 1] - road.zs[k]) / (s1 - s0);
      for (let s = Math.ceil(s0 / p.postSpacing) * p.postSpacing; s < s1; s += p.postSpacing) {
        if ((!(through & 1) && s < p.postGap) || (!(through & 2) && s > road.length - p.postGap)) continue;
        const cx = ax + tx * (s - s0), cz = az + tz * (s - s0);
        const td = p.townDistance;
        if (town.has(material(cx + tz * td, cz - tx * td)) && town.has(material(cx - tz * td, cz + tx * td))) continue;
        for (const side of [1, -1]) {
          if (side > 0 && p.postRightOnly[road.cls]) continue;
          // side 1: left of the direction of travel, normal (tz, -tx). Where the drawn surface is
          // known, the same distance beyond its real edge.
          let off = o;
          if (index.edge) {
            const beyond = o - (p.drivenHalf[road.cls] ?? 0);
            for (let it = 0; it < 2; it++) {
              // The edge lies `off - d` from the centreline along this normal.
              const d = index.edge(cx + tz * off * side + p.offsetX, cz - tx * off * side + p.offsetZ);
              if (!Number.isFinite(d)) break;
              off = Math.min(o + 6, Math.max(0.5, off - d + beyond));
            }
          }
          const x = cx + tz * off * side, z = cz - tx * off * side;
          if (x < 0 || x >= size || z < 0 || z >= size) continue;
          if (inJunction(road, s, side > 0 ? LEFT : RIGHT, p.postGap)) continue;
          if (skip.has(material(x, z))) continue;
          if (index.closest(x + p.offsetX, z + p.offsetZ, 30, r) && index.clear < 1) continue; // on another road
          if (onDeck(x, z)) continue; // the bridge has parapets
          let nearRail = false;
          for (let i = 0; i < railPts.length && !nearRail; i += 2) nearRail = Math.abs(railPts[i] - x) < 4 && Math.abs(railPts[i + 1] - z) < 4;
          if (nearRail) continue;
          const y = height(x, z);
          // Broad side across the road, facing the traffic; reflectors on both faces of the band.
          out.box(x, z, y - 0.15, y + ph - band, tz, -tx, pw / 2, pd / 2, col.post, false);
          out.box(x, z, y + ph - band, y + ph, tz, -tx, pw / 2, pd / 2, col.band, true);
          for (const f of [1, -1]) {
            const fx = tx * f, fz = tz * f; // reflector normal along the road
            const cx2 = x + fx * (pd / 2 + 0.003), cz2 = z + fz * (pd / 2 + 0.003);
            const ex = tz * 0.025, ez = -tx * 0.025; // half width across the road
            const yc = y + ph - band / 2;
            out.face([cx2 - ex, yc - 0.06, cz2 - ez, cx2 + ex, yc - 0.06, cz2 + ez, cx2 + ex, yc + 0.06, cz2 + ez, cx2 - ex, yc + 0.06, cz2 - ez], fx, 0, fz, col.reflector, REFLECTOR_CORNERS[f > 0 ? 0 : 1]);
          }
        }
      }
    }
  }
}

/**
 * Whether arc length s on the road's side (LEFT or RIGHT) lies within `gap` of a junction zone, or
 * of a stretch inside a junction shape (RoadLine.cuts, set when the tile's roads were built).
 */
function inJunction(road: RoadLine, s: number, side: number, gap: number): boolean {
  const c = road.cuts;
  for (let k = 0; c && k < c.length; k += 3) {
    if (s > c[k] - gap && s < c[k + 1] + gap) return true;
  }
  const j = road.joins;
  if (!j) return false;
  for (let k = 0; k < j.length; k += 4) {
    if ((j[k + 2] === side || j[k + 2] === BOTH) && Math.abs(s - j[k]) < j[k + 1] + gap) return true;
  }
  return false;
}
