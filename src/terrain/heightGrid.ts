/**
 * Pure functions on a decoded tile height grid. Shared by the tile worker, the main thread and
 * the Node tests, so they must not import Three.js or browser APIs.
 *
 * A tile grid holds (tileCells + 1 + 2·apron)² heights in metres, row-major from north to south.
 * Sample (i, j) of the tile proper (0 ≤ i, j ≤ tileCells) is at index (j + apron)·n + (i + apron).
 * In scene space i runs along +x (east) and j along +z (south).
 *
 * Triangulation: each cell is split along the diagonal from (i+1, j) to (i, j+1). This matches
 * Rapier's heightfield, so the rendered mesh, the physics collider and sampleHeight() describe
 * exactly the same surface.
 *
 * Tiles may also carry a material grid (land-cover ids, one byte per sample, same layout), which
 * colours the mesh through the palette in ColourParams, and a water layer: the height of the water
 * surface per sample (lakes, rivers and the sea, and a ring of samples beyond their shores), NaN
 * where there is none. There is water where the surface lies above the ground.
 */

export interface DecodeParams {
  scale: number;
  offset: number;
  noData: number;
  fallback: number;
}

export interface DecodedTile {
  heights: Float32Array;
  /** Material id per sample, or null if the region has no land cover. */
  materials: Uint8Array | null;
  /** Water surface height per sample (NaN: none), or null if the region has no water layer. */
  water: Float32Array | null;
}

/**
 * Decodes an (already decompressed) tile file of format v4: the low and high byte planes of the
 * 2D-predicted uint16 heights, optionally followed by one material byte per sample and then by the
 * low and high byte planes of the water surface (not predicted; noData where there is none). The
 * predictor stores each value minus (left + up − upleft), modulo 2^16 (pipeline/demtiles/writer.py).
 */
export function decodeTile(bytes: Uint8Array, n: number, p: DecodeParams): DecodedTile {
  const count = n * n;
  if (bytes.length !== 2 * count && bytes.length !== 3 * count && bytes.length !== 5 * count) throw new Error(`Unexpected tile size ${bytes.length}`);
  const q = new Uint16Array(count);
  const heights = new Float32Array(count);
  for (let j = 0, k = 0; j < n; j++) {
    for (let i = 0; i < n; i++, k++) {
      let pred = 0;
      if (j === 0) pred = i === 0 ? 0 : q[k - 1];
      else if (i === 0) pred = q[k - n];
      else pred = q[k - 1] + q[k - n] - q[k - n - 1];
      const v = (bytes[k] | (bytes[count + k] << 8)) + pred;
      q[k] = v & 0xffff;
      heights[k] = q[k] === p.noData ? p.fallback : p.offset + q[k] * p.scale;
    }
  }
  const materials = bytes.length >= 3 * count ? bytes.slice(2 * count, 3 * count) : null;
  let water: Float32Array | null = null;
  if (bytes.length === 5 * count) {
    water = new Float32Array(count);
    for (let k = 0, o = 3 * count; k < count; k++) {
      const w = bytes[o + k] | (bytes[o + count + k] << 8);
      water[k] = w === p.noData ? NaN : p.offset + w * p.scale;
    }
  }
  return { heights, materials, water };
}

/**
 * Height at fractional sample coordinates (u along i, v along j), 0 ≤ u, v ≤ tileCells,
 * interpolated on the same triangles as the mesh and the physics heightfield. Also samples the
 * water layer: NaN where a corner of the triangle has no water.
 */
export function sampleGrid(h: Float32Array, tileCells: number, apron: number, u: number, v: number): number {
  const n = tileCells + 1 + 2 * apron;
  let i = Math.floor(u);
  let j = Math.floor(v);
  if (i >= tileCells) i = tileCells - 1;
  if (j >= tileCells) j = tileCells - 1;
  if (i < 0) i = 0;
  if (j < 0) j = 0;
  const fx = u - i;
  const fz = v - j;
  const k = (j + apron) * n + (i + apron);
  const h00 = h[k];
  const h10 = h[k + 1];
  const h01 = h[k + n];
  const h11 = h[k + n + 1];
  if (fx + fz <= 1) return h00 + (h10 - h00) * fx + (h01 - h00) * fz;
  return h11 + (h01 - h11) * (1 - fx) + (h10 - h11) * (1 - fz);
}

/**
 * Index buffer shared by every tile mesh: the (tileCells+1)² surface grid followed by four
 * downward skirts (north, south, west, east edges), each tileCells+1 vertices.
 */
export function buildTileIndices(tileCells: number): Uint16Array | Uint32Array {
  const T = tileCells;
  const v = T + 1;
  const vertexCount = v * v + 4 * v;
  const indices = vertexCount > 65535 ? new Uint32Array(6 * T * T + 4 * 6 * T) : new Uint16Array(6 * T * T + 4 * 6 * T);
  let p = 0;
  for (let j = 0; j < T; j++) {
    for (let i = 0; i < T; i++) {
      const a = j * v + i; // (i, j)
      const b = a + 1; // (i+1, j)
      const c = a + v; // (i, j+1)
      const d = c + 1; // (i+1, j+1)
      indices[p++] = a; indices[p++] = c; indices[p++] = b; // prettier-ignore
      indices[p++] = b; indices[p++] = c; indices[p++] = d; // prettier-ignore
    }
  }
  const skirt = v * v;
  const north = (i: number) => i;
  const south = (i: number) => T * v + i;
  const west = (j: number) => j * v;
  const east = (j: number) => j * v + T;
  const edges: [(k: number) => number, number, boolean][] = [
    [north, skirt, false],
    [south, skirt + v, true],
    [west, skirt + 2 * v, true],
    [east, skirt + 3 * v, false],
  ];
  for (const [top, base, flip] of edges) {
    for (let k = 0; k < T; k++) {
      const a = top(k);
      const b = top(k + 1);
      const a2 = base + k;
      const b2 = base + k + 1;
      // Wind each skirt to face outwards from the tile.
      if (!flip) {
        indices[p++] = a; indices[p++] = b; indices[p++] = a2; // prettier-ignore
        indices[p++] = b; indices[p++] = b2; indices[p++] = a2; // prettier-ignore
      } else {
        indices[p++] = a; indices[p++] = a2; indices[p++] = b; // prettier-ignore
        indices[p++] = b; indices[p++] = a2; indices[p++] = b2; // prettier-ignore
      }
    }
  }
  return indices;
}

export interface MeshParams {
  tileCells: number;
  apron: number;
  cellSize: number;
  skirtDepth: number;
  /** Projected coordinates of the tile's north-west corner (for position-based colour variation). */
  originX: number;
  originY: number;
  colours: ColourParams;
}

export interface ColourParams {
  lowland: readonly number[];
  upland: readonly number[];
  highland: readonly number[];
  rock: readonly number[];
  shore: readonly number[];
  snow: readonly number[];
  uplandStart: number;
  highlandStart: number;
  snowStart: number;
  curvatureShading: number;
  /** Strength of the subtle brightness variation that breaks up uniform areas (0 = off). */
  variation: number;
  seaLevel: number;
  /**
   * Per material id, PALETTE_STRIDE numbers: base sRGB, alternate sRGB (mixed by large-scale
   * noise), and the weights of the four detail-texture channels. A negative first value means
   * "no land cover": use the elevation bands above and `defaultDetail`.
   */
  palette: readonly number[];
  /** Detail-texture channel weights where there is no land cover. */
  defaultDetail: readonly number[];
  /** Detail-texture channel weights on steep (rock-coloured) slopes. */
  rockDetail: readonly number[];
  /**
   * Ground under water (below the tile's water surface, or below sea level): its colour times
   * `shallow` fades towards `deep` by exp(-absorb × depth), and its detail with it; ground up to
   * `wetBand` metres above the water is darkened by up to `wet`.
   */
  underwater: { shallow: readonly number[]; deep: readonly number[]; absorb: number; wetBand: number; wet: number };
}

/** Numbers per material in ColourParams.palette: 3 base + 3 alternate colour + 4 detail weights. */
export const PALETTE_STRIDE = 10;

export interface TileMeshArrays {
  positions: Float32Array;
  normals: Int16Array;
  colours: Uint16Array;
  /** Weights of the four detail-texture channels per vertex (normalised bytes). */
  detail: Uint8Array;
  /** Extra ground drawn with the terrain (slopes from road surfaces down to it: surfaces.ts
   *  emitSkirts), with its own indices. */
  patch?: TerrainPatchArrays | null;
}

export interface TerrainPatchArrays {
  positions: Float32Array;
  normals: Int16Array;
  colours: Uint16Array;
  detail: Uint8Array;
  indices: Uint32Array;
}

/**
 * Ground triangles (tile metres) drawn with the terrain, their colours and detail weights
 * interpolated from the tile mesh's vertices (buildTileMesh) around them.
 */
export function terrainPatch(mesh: TileMeshArrays, tileCells: number, cellSize: number, pos: number[], nrm: number[], idx: number[]): TerrainPatchArrays | null {
  const count = pos.length / 3;
  if (count === 0 || idx.length === 0) return null;
  const v = tileCells + 1;
  const positions = new Float32Array(pos);
  const normals = new Int16Array(count * 3);
  const colours = new Uint16Array(count * 3);
  const detail = new Uint8Array(count * 4);
  const inv = 1 / cellSize;
  for (let k = 0; k < count; k++) {
    for (let c = 0; c < 3; c++) normals[k * 3 + c] = Math.round(Math.max(-1, Math.min(1, nrm[k * 3 + c])) * 32767);
    const u = Math.min(Math.max(pos[k * 3] * inv, 0), tileCells), w = Math.min(Math.max(pos[k * 3 + 2] * inv, 0), tileCells);
    const i = Math.min(Math.floor(u), tileCells - 1), j = Math.min(Math.floor(w), tileCells - 1);
    const fx = u - i, fz = w - j;
    const a = j * v + i, b = a + 1, c0 = a + v, d = c0 + 1;
    const wa = (1 - fx) * (1 - fz), wb = fx * (1 - fz), wc = (1 - fx) * fz, wd = fx * fz;
    for (let ch = 0; ch < 3; ch++) {
      colours[k * 3 + ch] = Math.round(wa * mesh.colours[a * 3 + ch] + wb * mesh.colours[b * 3 + ch] + wc * mesh.colours[c0 * 3 + ch] + wd * mesh.colours[d * 3 + ch]);
    }
    for (let ch = 0; ch < 4; ch++) {
      detail[k * 4 + ch] = Math.round(wa * mesh.detail[a * 4 + ch] + wb * mesh.detail[b * 4 + ch] + wc * mesh.detail[c0 * 4 + ch] + wd * mesh.detail[d * 4 + ch]);
    }
  }
  return { positions, normals, colours, detail, indices: new Uint32Array(idx) };
}

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** Deterministic hash of an integer lattice point → [0, 1). */
function hash2(ix: number, iy: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in [-1, 1] at real-world coordinates (so it matches across tiles). */
function valueNoise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  let fx = x - ix;
  let fy = y - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy) + (hash2(ix + 1, iy) - hash2(ix, iy)) * fx;
  const b = hash2(ix, iy + 1) + (hash2(ix + 1, iy + 1) - hash2(ix, iy + 1)) * fx;
  return (a + (b - a) * fy) * 2 - 1;
}

/** Noise wavelengths (metres); each fades out where it would alias at coarser levels. */
const VARIATION_SCALES = [45, 380];

/** Wavelengths (metres) of the noise that mixes each material's base and alternate colour. */
const MIX_SCALES = [260, 70];

/**
 * Land-cover colour (3 floats, sRGB) and detail weights (4 floats) per sample, blurred with a 3×3
 * [1 2 1]² tent so that material boundaries blend over about one cell. Each sample mixes its
 * material's base and alternate colour by noise; samples without a palette entry use `fallback`
 * (the elevation-band colour) and the default detail weights. Valid inside the apron ring.
 */
function materialLayers(
  h: Float32Array,
  materials: Uint8Array,
  n: number,
  p: MeshParams,
  fallback: (y: number, out: Float32Array, o: number) => void,
): Float32Array {
  const C = 7;
  const pal = p.colours.palette;
  const def = p.colours.defaultDetail;
  const cs = p.cellSize;
  const A = p.apron;
  const mixWeights = MIX_SCALES.map((w) => 0.3 * smooth(2.5 * cs, 5 * cs, w));
  const raw = new Float32Array(n * n * C);
  for (let b = 0, k = 0; b < n; b++) {
    const wy = p.originY - (b - A) * cs;
    for (let a = 0; a < n; a++, k++) {
      const m = materials[k] * PALETTE_STRIDE;
      const o = k * C;
      if (m >= pal.length || pal[m] < 0) {
        fallback(h[k], raw, o);
        for (let q = 0; q < 4; q++) raw[o + 3 + q] = def[q];
        continue;
      }
      const wx = p.originX + (a - A) * cs;
      let t = 0.5;
      for (let s = 0; s < MIX_SCALES.length; s++) {
        if (mixWeights[s] > 0) t += mixWeights[s] * valueNoise(wx / MIX_SCALES[s] + 17.3, wy / MIX_SCALES[s] - 5.1);
      }
      raw[o] = pal[m] + (pal[m + 3] - pal[m]) * t;
      raw[o + 1] = pal[m + 1] + (pal[m + 4] - pal[m + 1]) * t;
      raw[o + 2] = pal[m + 2] + (pal[m + 5] - pal[m + 2]) * t;
      for (let q = 0; q < 4; q++) raw[o + 3 + q] = pal[m + 6 + q];
    }
  }
  // Separable [1 2 1] blur: horizontal into `tmp`, then vertical back into `raw`.
  const tmp = new Float32Array(n * n * C);
  for (let b = 0; b < n; b++) {
    for (let a = 1; a < n - 1; a++) {
      const o = (b * n + a) * C;
      for (let ch = 0; ch < C; ch++) tmp[o + ch] = (raw[o - C + ch] + 2 * raw[o + ch] + raw[o + C + ch]) * 0.25;
    }
  }
  const row = n * C;
  for (let b = 1; b < n - 1; b++) {
    for (let a = 1; a < n - 1; a++) {
      const o = (b * n + a) * C;
      for (let ch = 0; ch < C; ch++) raw[o + ch] = (tmp[o - row + ch] + 2 * tmp[o + ch] + tmp[o + row + ch]) * 0.25;
    }
  }
  return raw;
}

/** sRGB → linear lookup (the 16-bit vertex colours are linear). */
const LINEAR_LUT = new Float32Array(4097);
for (let i = 0; i <= 4096; i++) LINEAR_LUT[i] = srgbToLinear(i / 4096);
const toLinear16 = (c: number) => Math.round(LINEAR_LUT[Math.round(Math.min(1, Math.max(0, c)) * 4096)] * 65535);

/**
 * Builds vertex positions (relative to the tile's north-west corner), normals and colours.
 * `materials` (optional) holds a land-cover id per sample, laid out like `h`.
 */
export function buildTileMesh(h: Float32Array, materials: Uint8Array | null, p: MeshParams, water: Float32Array | null = null): TileMeshArrays {
  const T = p.tileCells;
  const A = p.apron;
  const n = T + 1 + 2 * A;
  const v = T + 1;
  const count = v * v + 4 * v;
  const positions = new Float32Array(count * 3);
  const normals = new Int16Array(count * 3);
  const colours = new Uint16Array(count * 3);
  const detail = new Uint8Array(count * 4);
  const cs = p.cellSize;
  const c = p.colours;
  const rgb = [0, 0, 0];
  const band = new Float32Array(7);
  const variationWeights = VARIATION_SCALES.map((w) => c.variation * smooth(2.5 * cs, 5 * cs, w));
  // Elevation-band colour: the base colour without land cover (and for unknown cover).
  const bandColour = (y: number, out: Float32Array, o: number) => {
    const up = smooth(c.uplandStart - 80, c.uplandStart + 80, y);
    const high = smooth(c.highlandStart - 120, c.highlandStart + 120, y);
    for (let ch = 0; ch < 3; ch++) {
      const col = c.lowland[ch] + (c.upland[ch] - c.lowland[ch]) * up;
      out[o + ch] = col + (c.highland[ch] - col) * high;
    }
  };
  const cover = materials ? materialLayers(h, materials, n, p, bandColour) : null;
  const u = c.underwater;

  for (let j = 0; j < v; j++) {
    for (let i = 0; i < v; i++) {
      const k = (j + A) * n + (i + A);
      const y = h[k];
      const o = (j * v + i) * 3;
      positions[o] = i * cs;
      positions[o + 1] = y;
      positions[o + 2] = j * cs;
      // Central differences over the apron give identical normals on both sides of a tile edge.
      const dx = (h[k + 1] - h[k - 1]) / (2 * cs);
      const dz = (h[k + n] - h[k - n]) / (2 * cs);
      const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
      const nx = -dx * inv;
      const ny = inv;
      const nz = -dz * inv;
      normals[o] = Math.round(nx * 32767);
      normals[o + 1] = Math.round(ny * 32767);
      normals[o + 2] = Math.round(nz * 32767);

      // Land cover or elevation bands, then slope (rock), snow and a light shoreline tint.
      const rock = smooth(0.86, 0.68, ny);
      const snow = smooth(c.snowStart - 100, c.snowStart + 100, y) * smooth(0.6, 0.8, ny);
      const shore = smooth(c.seaLevel + 4, c.seaLevel + 0.5, y);
      // Change of slope across one sample (≈ curvature × spacing): > 0 in gullies, < 0 on ridges.
      const bend = (h[k + 1] + h[k - 1] + h[k + n] + h[k - n] - 4 * y) / cs;
      let shade = Math.min(1.12, Math.max(0.78, 1 - c.curvatureShading * bend));
      const wx = p.originX + i * cs;
      const wy = p.originY - j * cs;
      for (let s = 0; s < VARIATION_SCALES.length; s++) {
        if (variationWeights[s] > 0) shade *= 1 + variationWeights[s] * valueNoise(wx / VARIATION_SCALES[s], wy / VARIATION_SCALES[s]);
      }
      if (cover) {
        for (let ch = 0; ch < 7; ch++) band[ch] = cover[k * 7 + ch];
      } else {
        bandColour(y, band, 0);
        for (let q = 0; q < 4; q++) band[3 + q] = c.defaultDetail[q];
      }
      // Under water: the water column tints the bed; just above it the ground is wet.
      const surface = water && water[k] > c.seaLevel ? water[k] : c.seaLevel;
      const depth = surface - y;
      const clear = depth > 0 ? Math.exp(-u.absorb * depth) : 1;
      const wet = depth > -u.wetBand ? u.wet * Math.min(1, 1 + depth / u.wetBand) : 0;
      for (let ch = 0; ch < 3; ch++) {
        let col = band[ch];
        col += (c.shore[ch] - col) * shore;
        col += (c.rock[ch] - col) * rock;
        col += (c.snow[ch] - col) * snow;
        col *= shade * (1 - wet);
        if (depth > 0) col = u.deep[ch] + (col * u.shallow[ch] - u.deep[ch]) * clear;
        rgb[ch] = Math.min(1, col);
      }
      colours[o] = toLinear16(rgb[0]);
      colours[o + 1] = toLinear16(rgb[1]);
      colours[o + 2] = toLinear16(rgb[2]);
      // Detail weights follow the colour: rock pattern on steep slopes, little detail on snow.
      const d4 = (j * v + i) * 4;
      for (let q = 0; q < 4; q++) {
        const wgt = band[3 + q] + (c.rockDetail[q] - band[3 + q]) * rock;
        detail[d4 + q] = Math.round(Math.min(1, Math.max(0, wgt * (1 - 0.7 * snow) * clear)) * 255);
      }
    }
  }

  // Skirt vertices: copies of the edge vertices, lowered by skirtDepth.
  const edges = [
    (k: number) => k, // north: (k, 0)
    (k: number) => T * v + k, // south: (k, T)
    (k: number) => k * v, // west: (0, k)
    (k: number) => k * v + T, // east: (T, k)
  ];
  let s = v * v;
  for (const edge of edges) {
    for (let k = 0; k < v; k++, s++) {
      const src = edge(k) * 3;
      const dst = s * 3;
      positions[dst] = positions[src];
      positions[dst + 1] = positions[src + 1] - p.skirtDepth;
      positions[dst + 2] = positions[src + 2];
      normals[dst] = normals[src];
      normals[dst + 1] = normals[src + 1];
      normals[dst + 2] = normals[src + 2];
      colours[dst] = colours[src];
      colours[dst + 1] = colours[src + 1];
      colours[dst + 2] = colours[src + 2];
      for (let q = 0; q < 4; q++) detail[s * 4 + q] = detail[(src / 3) * 4 + q];
    }
  }
  return { positions, normals, colours, detail };
}

export interface WaterMeshParams {
  tileCells: number;
  apron: number;
  cellSize: number;
  /** River flow (m/s) = min(maxSpeed, speedPerSlope × slope of the water surface) + steepSpeed ×
   *  min(1, slope): lakes are still, rivers flow at up to maxSpeed, rapids and falls faster. */
  speedPerSlope: number;
  maxSpeed: number;
  steepSpeed: number;
  /** Mist rises from water at least this steep (see WaterMeshArrays.steep), in this many particles
   *  per sample (0: none). */
  mistSteep: number;
  mistParticles: number;
}

/** A tile's water surface: vertices relative to its north-west corner, like the tile mesh. */
export interface WaterMeshArrays {
  positions: Float32Array;
  /** Per vertex: water depth (m; negative where the surface lies under the bank), the flow
   *  velocity (m/s) along x and z, and the steepness: the largest drop of the surface to a
   *  neighbouring sample with water above the ground, per metre (rapids from a few per cent,
   *  falls from about 0.3). */
  flow: Float32Array;
  indices: Uint16Array | Uint32Array;
  /** Mist particles over falls (x, y, z, seed 0–1, strength 0–1 per particle), or null. */
  mist: Float32Array | null;
}

/**
 * The water surface of a tile from its water layer (see DecodedTile.water): a grid of the samples
 * that have water, with the cells whose four corners have water and at least one of them lies
 * above the ground (the rest is hidden under the banks). Null when the tile has no such cell.
 * Depths and flow on a tile edge come from the shared samples and the apron, so they agree with
 * the neighbouring tile's.
 */
export function buildWaterMesh(h: Float32Array, water: Float32Array, p: WaterMeshParams): WaterMeshArrays | null {
  const T = p.tileCells;
  const A = p.apron;
  const n = T + 1 + 2 * A;
  const v = T + 1;
  const cs = p.cellSize;
  const at = (i: number, j: number) => (j + A) * n + (i + A);
  const wet = (i: number, j: number) => water[at(i, j)] > h[at(i, j)];
  const drawn = new Uint8Array(T * T);
  let cells = 0;
  for (let j = 0; j < T; j++) {
    for (let i = 0; i < T; i++) {
      const a = water[at(i, j)], b = water[at(i + 1, j)], c = water[at(i, j + 1)], d = water[at(i + 1, j + 1)];
      if (a !== a || b !== b || c !== c || d !== d) continue; // NaN: no water
      if (!wet(i, j) && !wet(i + 1, j) && !wet(i, j + 1) && !wet(i + 1, j + 1)) continue;
      drawn[j * T + i] = 1;
      cells++;
    }
  }
  if (cells === 0) return null;
  const index = new Int32Array(v * v).fill(-1);
  let count = 0;
  for (let j = 0; j < T; j++) {
    for (let i = 0; i < T; i++) {
      if (!drawn[j * T + i]) continue;
      for (const [di, dj] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const q = (j + dj) * v + i + di;
        if (index[q] < 0) index[q] = count++;
      }
    }
  }
  const positions = new Float32Array(count * 3);
  const flow = new Float32Array(count * 4);
  const mist: number[] = [];
  const slopeAt = (k: number, step: number) => {
    const lo = water[k - step], hi = water[k + step];
    if (lo === lo && hi === hi) return (hi - lo) / (2 * cs);
    if (hi === hi) return (hi - water[k]) / cs;
    if (lo === lo) return (water[k] - lo) / cs;
    return 0;
  };
  for (let j = 0; j <= T; j++) {
    for (let i = 0; i <= T; i++) {
      const q = index[j * v + i];
      if (q < 0) continue;
      const k = at(i, j);
      positions[q * 3] = i * cs;
      positions[q * 3 + 1] = water[k];
      positions[q * 3 + 2] = j * cs;
      // Downhill along the water surface.
      const gx = slopeAt(k, 1), gz = slopeAt(k, n);
      const slope = Math.hypot(gx, gz);
      const speed = slope > 1e-4 ? (Math.min(p.maxSpeed, p.speedPerSlope * slope) + p.steepSpeed * Math.min(1, slope)) / slope : 0;
      // The steepest drop to a wet neighbour (not to the surface hidden under a bank); the
      // apron keeps it equal on shared tile edges.
      let steep = 0;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const w = water[k + dj * n + di];
          if (w > h[k + dj * n + di]) steep = Math.max(steep, Math.abs(w - water[k]) / (cs * (di !== 0 && dj !== 0 ? Math.SQRT2 : 1)));
        }
      }
      const depth = water[k] - h[k];
      flow[q * 4] = depth;
      flow[q * 4 + 1] = speed > 0 ? -gx * speed : 0;
      flow[q * 4 + 2] = speed > 0 ? -gz * speed : 0;
      flow[q * 4 + 3] = steep;
      // Mist over falls: from the samples of the tile proper (edge samples belong to one tile).
      if (p.mistParticles > 0 && steep >= p.mistSteep && depth > 0 && i < T && j < T) {
        const strength = Math.min(1, (steep - p.mistSteep) / p.mistSteep + 0.3);
        for (let m = 0; m < p.mistParticles; m++) {
          const seed = fract(Math.sin((i * 127.1 + j * 311.7 + m * 74.7) * 0.01) * 43758.5453);
          mist.push(i * cs, water[k], j * cs, seed, strength);
        }
      }
    }
  }
  const indices = count > 65535 ? new Uint32Array(cells * 6) : new Uint16Array(cells * 6);
  let o = 0;
  for (let j = 0; j < T; j++) {
    for (let i = 0; i < T; i++) {
      if (!drawn[j * T + i]) continue;
      // The same diagonal as the terrain, from (i+1, j) to (i, j+1).
      const a = index[j * v + i], b = index[j * v + i + 1], c = index[(j + 1) * v + i], d = index[(j + 1) * v + i + 1];
      indices[o++] = a; indices[o++] = c; indices[o++] = b; // prettier-ignore
      indices[o++] = b; indices[o++] = c; indices[o++] = d; // prettier-ignore
    }
  }
  return { positions, flow, indices, mist: mist.length ? new Float32Array(mist) : null };
}

function fract(x: number): number {
  return x - Math.floor(x);
}

/**
 * Heights of the tile proper (no apron) in Rapier's heightfield layout: column-major with rows
 * along z (j) and columns along x (i), i.e. index j + i·(tileCells+1).
 */
export function toRapierHeights(h: Float32Array, tileCells: number, apron: number): Float32Array {
  const n = tileCells + 1 + 2 * apron;
  const v = tileCells + 1;
  const out = new Float32Array(v * v);
  for (let i = 0; i < v; i++) {
    for (let j = 0; j < v; j++) out[j + i * v] = h[(j + apron) * n + (i + apron)];
  }
  return out;
}
