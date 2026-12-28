/**
 * Deterministic scatter of rocks and lava blocks (docs/GRAPHICS_PLAN.md, step 5b).
 *
 * The ground is divided into square chunks on the terrain grid (grid coordinates: metres east
 * and south of the manifest's grid origin, fixed for the region, unlike scene coordinates under
 * the floating origin). Every chunk holds one candidate per `cell`; an integer hash of the
 * candidate's cell decides, with the land cover, slope and roads at that point, whether a rock
 * stands there and its shape, size, rotation and moss. The same place therefore always gets the
 * same rocks, whatever the order in which tiles load, the quality setting or the origin.
 *
 * No Three.js or DOM APIs (the Node tests use this module).
 */

/** Floats per instance in a chunk's output array. */
export const ROCK_STRIDE = 11;
/** Offsets within an instance. */
export const R_GX = 0; // grid x (m, east)
export const R_GZ = 1; // grid z (m, south)
export const R_Y = 2; // centre height (m above sea level)
export const R_YAW = 3; // rotation about the vertical (rad)
export const R_SX = 4; // half extents (m) along the rock's own axes
export const R_SY = 5;
export const R_SZ = 6;
export const R_NX = 7; // ground normal x, z (the rock is tilted onto the slope)
export const R_NZ = 8;
export const R_KIND = 9; // shape: 0 boulder, 1 slab, 2 jagged block, 3 birch, 4 spruce
export const R_MOSS = 10; // rocks: 0..1 moss cover on top; trees: colour variation 0..1
/** Kinds from TREE_KIND on are trees (base at R_Y, upright, height R_SY). */
export const TREE_KIND = 3;

/** Per-material rule: rocks per m², size range (m, largest dimension), moss, shape weights. */
export interface RockRule {
  density: number;
  size: readonly [number, number];
  moss: number;
  /** Relative weights of boulder, slab, jagged. */
  kinds: readonly [number, number, number];
  /** Share of the rock's height below the ground (default: the config's `bury`). */
  bury?: number;
}

/**
 * Per-material tree rule: trees per m² near buildings (gardens, farms, summer houses) and away
 * from them (`wild`), height range (m), share of spruce (planted).
 */
export interface TreeRule {
  density: number;
  wild: number;
  height: readonly [number, number];
  spruce: number;
}

/** Surveyed trees (aerial photos, OSM; pipeline/build_trees.py): how they are drawn. */
export interface SurveyConfig {
  /** Tree height (m) per metre of crown radius, varied ±10%, clamped to `height`. */
  heightPerRadius: number;
  height: readonly [number, number];
  /** At most this many surveyed trees per chunk (the instance buffers are sized for it). */
  maxPerChunk: number;
}

/** Surveyed trees per scatter chunk (src/render/TreeSurvey.ts). */
export interface SurveyQueries {
  /** -1: not loaded yet; 0: no photo of the chunk; 1: the chunk is on a photo, so its surveyed
   *  trees replace the planted settlement trees (woodland keeps its own). */
  chunkState(cx: number, cz: number): number;
  /** The chunk's surveyed trees as [gx, gz, crown radius, …] (metres), or null. */
  chunkTrees(cx: number, cz: number): Float32Array | null;
}

export interface TreeConfig {
  cell: number;
  /** No trees above this altitude (m) or on ground steeper than slopeMax. */
  maxAltitude: number;
  slopeMax: number;
  cluster: number;
  roadMargin: number;
  /** Within this distance (m) of a building, the rule's `density` applies; elsewhere `wild`. */
  settlement: number;
  rules: Record<string, TreeRule>;
  survey: SurveyConfig;
}

export interface ScatterConfig {
  chunk: number;
  /** Candidate spacing (m); rounded so that a whole number of cells fills a chunk. */
  cell: number;
  /** Metres by which the land-cover lookup is jittered (ragged class edges instead of 10 m squares). */
  jitter: number;
  /** Ground steeper than this gradient counts as rock (scree); none above slopeMax. */
  slopeRock: number;
  slopeMax: number;
  /** Fraction of a rock's height below the ground. */
  bury: number;
  /** Size distribution exponent (> 1: mostly small rocks). */
  sizeSkew: number;
  /** Clustering: size (m) of the low-frequency density pattern, and its strength (0 = even). */
  cluster: number;
  clusterStrength: number;
  /** Extra clearance from the driven road width (m). */
  roadMargin: number;
  rules: Record<string, RockRule>;
  trees: TreeConfig;
}

/** What the scatter needs to know about the ground, in grid coordinates. */
export interface ScatterGround {
  /** Land-cover material name at (gx, gz), or null if not loaded. */
  material(gx: number, gz: number): string | null;
  /** Terrain height at (gx, gz), or null if the base level is not loaded there. */
  height(gx: number, gz: number): number | null;
  /** Whether (gx, gz) is on or within `margin` metres of a road. */
  onRoad(gx: number, gz: number, margin: number): boolean;
  /** Whether a building is within `radius` metres of (gx, gz) (none: no settlement trees). */
  nearBuilding?(gx: number, gz: number, radius: number): boolean;
  /** Surveyed trees, if the region has them. */
  survey?: SurveyQueries;
}

/** 32-bit integer hash of a cell and a salt (a small, well-mixed variant of PCG / xxHash). */
export function hash3(x: number, y: number, salt: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(salt | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca77);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae3d);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Hash as a float in [0, 1). */
export function rand(x: number, y: number, salt: number): number {
  return hash3(x, y, salt) / 4294967296;
}

/** Smooth value noise in [0, 1) on a lattice of spacing 1 (bilinear, smoothstep-eased). */
export function valueNoise(x: number, y: number, salt: number): number {
  const ix = Math.floor(x), iy = Math.floor(y);
  let fx = x - ix, fy = y - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = rand(ix, iy, salt), b = rand(ix + 1, iy, salt), c = rand(ix, iy + 1, salt), d = rand(ix + 1, iy + 1, salt);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

/**
 * Rocks and trees of chunk (cx, cz). Appends instances to `out` from index `count` (in instances) and
 * returns the new count, or -1 if the ground there is not fully loaded yet (call again later; a
 * partly loaded chunk would come out differently). `out` must have room for every candidate.
 */
export function scatterChunk(cx: number, cz: number, cfg: ScatterConfig, ground: ScatterGround, out: Float32Array, count = 0): number {
  const per = Math.round(cfg.chunk / cfg.cell);
  const cell = cfg.chunk / per; // exactly `per` cells per chunk
  const step = 1.5; // metres, for the slope
  for (let j = 0; j < per; j++) {
    for (let i = 0; i < per; i++) {
      const ix = cx * per + i;
      const iz = cz * per + j;
      // Candidate position: jittered within its cell.
      const gx = (ix + rand(ix, iz, 1)) * cell;
      const gz = (iz + rand(ix, iz, 2)) * cell;
      const name = ground.material(gx + (rand(ix, iz, 3) - 0.5) * 2 * cfg.jitter, gz + (rand(ix, iz, 4) - 0.5) * 2 * cfg.jitter);
      if (name === null) return -1;
      const h = ground.height(gx, gz);
      const hx0 = ground.height(gx - step, gz);
      const hx1 = ground.height(gx + step, gz);
      const hz0 = ground.height(gx, gz - step);
      const hz1 = ground.height(gx, gz + step);
      if (h === null || hx0 === null || hx1 === null || hz0 === null || hz1 === null) return -1;
      const dx = (hx1 - hx0) / (2 * step);
      const dz = (hz1 - hz0) / (2 * step);
      const slope = Math.sqrt(dx * dx + dz * dz);
      if (slope > cfg.slopeMax) continue;
      const rule = cfg.rules[slope > cfg.slopeRock ? 'rock' : name];
      if (!rule || rule.density <= 0) continue;
      // Clustered: a low-frequency pattern (mean ~1) scales the density.
      const v = valueNoise(gx / cfg.cluster, gz / cfg.cluster, 12);
      const cluster = 1 - cfg.clusterStrength + cfg.clusterStrength * 3 * v * v;
      if (rand(ix, iz, 5) >= rule.density * cluster * cell * cell) continue;
      const [smin, smax] = rule.size;
      const size = smin * (smax / smin) ** (rand(ix, iz, 6) ** cfg.sizeSkew);
      if (ground.onRoad(gx, gz, size / 2 + cfg.roadMargin)) continue;
      // Shape.
      const [wb, ws, wj] = rule.kinds;
      const pick = rand(ix, iz, 7) * (wb + ws + wj);
      const kind = pick < wb ? 0 : pick < wb + ws ? 1 : 2;
      const r = size / 2;
      const a = 0.7 + 0.5 * rand(ix, iz, 8); // footprint aspect
      const sy = r * (kind === 1 ? 0.35 + 0.15 * rand(ix, iz, 9) : kind === 2 ? 0.6 + 0.5 * rand(ix, iz, 9) : 0.55 + 0.3 * rand(ix, iz, 9));
      // Ground normal (unnormalised (-dx, 1, -dz)).
      const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
      const o = (count++) * ROCK_STRIDE;
      out[o + R_GX] = gx;
      out[o + R_GZ] = gz;
      out[o + R_Y] = h + sy * (1 - 2 * (rule.bury ?? cfg.bury));
      out[o + R_YAW] = rand(ix, iz, 10) * Math.PI * 2;
      out[o + R_SX] = r;
      out[o + R_SY] = sy;
      out[o + R_SZ] = r * a;
      out[o + R_NX] = -dx * inv;
      out[o + R_NZ] = -dz * inv;
      out[o + R_KIND] = kind;
      out[o + R_MOSS] = Math.min(1, Math.max(0, rule.moss + (rand(ix, iz, 11) - 0.5) * 0.4));
    }
  }
  return scatterTrees(cx, cz, cfg, ground, out, count);
}

/** The trees of chunk (cx, cz): a second pass on its own grid and salts (see scatterChunk). */
function scatterTrees(cx: number, cz: number, cfg: ScatterConfig, ground: ScatterGround, out: Float32Array, count: number): number {
  const t = cfg.trees;
  const per = Math.round(cfg.chunk / t.cell);
  const cell = cfg.chunk / per;
  const step = 1.5;
  let surveyed = false;
  if (ground.survey) {
    const state = ground.survey.chunkState(cx, cz);
    if (state < 0) return -1;
    surveyed = state > 0;
    const list = ground.survey.chunkTrees(cx, cz);
    if (list) {
      const s = t.survey;
      const n = Math.min(list.length / 3, s.maxPerChunk);
      for (let k = 0; k < n; k++) {
        const gx = list[3 * k], gz = list[3 * k + 1], r = list[3 * k + 2];
        const ix = Math.round(gx * 10), iz = Math.round(gz * 10);
        const name = ground.material(gx, gz);
        const h = ground.height(gx, gz);
        if (name === null || h === null) return -1;
        const rule = t.rules[name] ?? t.rules.urban;
        const height = Math.min(s.height[1], Math.max(s.height[0], r * s.heightPerRadius * (0.9 + 0.2 * rand(ix, iz, 121))));
        if (ground.onRoad(gx, gz, 0.5)) continue;
        const o = (count++) * ROCK_STRIDE;
        const w = Math.max(height * (0.85 + 0.3 * rand(ix, iz, 122)), 1.8 * r);
        out[o + R_GX] = gx;
        out[o + R_GZ] = gz;
        out[o + R_Y] = h - 0.03 * height;
        out[o + R_YAW] = rand(ix, iz, 123) * Math.PI * 2;
        out[o + R_SX] = w;
        out[o + R_SY] = height;
        out[o + R_SZ] = w;
        out[o + R_NX] = 0;
        out[o + R_NZ] = 0;
        out[o + R_KIND] = TREE_KIND + (rand(ix, iz, 124) < (rule?.spruce ?? 0.4) ? 1 : 0);
        out[o + R_MOSS] = rand(ix, iz, 125);
      }
    }
  }
  for (let j = 0; j < per; j++) {
    for (let i = 0; i < per; i++) {
      const ix = cx * per + i;
      const iz = cz * per + j;
      const gx = (ix + rand(ix, iz, 101)) * cell;
      const gz = (iz + rand(ix, iz, 102)) * cell;
      const name = ground.material(gx + (rand(ix, iz, 103) - 0.5) * cfg.jitter, gz + (rand(ix, iz, 104) - 0.5) * cfg.jitter);
      if (name === null) return -1;
      const rule = t.rules[name];
      if (!rule || (rule.density <= 0 && rule.wild <= 0)) continue;
      if (surveyed && name !== 'woodland') continue; // the photo's trees stand here instead
      const v = valueNoise(gx / t.cluster, gz / t.cluster, 112);
      // u < wild: a tree anywhere; wild <= u < density: only near a building.
      const u = rand(ix, iz, 105) / (3 * v * v * cell * cell);
      if (u >= rule.wild && (u >= rule.density || !ground.nearBuilding?.(gx, gz, t.settlement))) continue;
      const h = ground.height(gx, gz);
      const hx = ground.height(gx + step, gz);
      const hz = ground.height(gx, gz + step);
      if (h === null || hx === null || hz === null) return -1;
      if (h > t.maxAltitude || Math.hypot(hx - h, hz - h) / step > t.slopeMax) continue;
      const [hmin, hmax] = rule.height;
      const height = hmin + (hmax - hmin) * rand(ix, iz, 106) ** 1.5;
      if (ground.onRoad(gx, gz, height * 0.3 + t.roadMargin)) continue;
      const o = (count++) * ROCK_STRIDE;
      const w = height * (0.85 + 0.3 * rand(ix, iz, 107));
      out[o + R_GX] = gx;
      out[o + R_GZ] = gz;
      out[o + R_Y] = h - 0.03 * height; // base slightly below the ground on slopes
      out[o + R_YAW] = rand(ix, iz, 108) * Math.PI * 2;
      out[o + R_SX] = w;
      out[o + R_SY] = height;
      out[o + R_SZ] = w;
      out[o + R_NX] = 0;
      out[o + R_NZ] = 0;
      out[o + R_KIND] = TREE_KIND + (rand(ix, iz, 109) < rule.spruce ? 1 : 0);
      out[o + R_MOSS] = rand(ix, iz, 110);
    }
  }
  return count;
}

/** Candidates per chunk (the most instances scatterChunk can append). */
export function chunkCapacity(cfg: ScatterConfig): number {
  const per = Math.round(cfg.chunk / cfg.cell);
  const trees = Math.round(cfg.chunk / cfg.trees.cell);
  return per * per + trees * trees + cfg.trees.survey.maxPerChunk;
}
