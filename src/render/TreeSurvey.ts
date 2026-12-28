/**
 * Surveyed trees (pipeline/build_trees.py): crowns found on aerial photos and trees mapped in
 * OpenStreetMap, in small binary files per block, loaded near the camera and dropped behind it.
 * GroundScatter draws them through the scatter (src/terrain/scatter.ts, SurveyQueries): in
 * chunks a photo shows, they replace the planted settlement trees.
 */
import { config } from '../config.ts';
import { rootDistance, type TileIndex } from '../terrain/manifest.ts';
import type { SurveyQueries } from '../terrain/scatter.ts';
import { fetchBytes } from './TerrainMaterial.ts';

const blockKey = (bx: number, bz: number): number => (bx + 0x8000) * 0x10000 + (bz + 0x8000);

interface Block {
  /** A bit per chunk, row-major: the photos show it. */
  covered: Uint8Array;
  /** Per chunk (row-major): grid x, z and crown radius (m) of its trees, or null. */
  trees: (Float32Array | null)[];
}

export class TreeSurvey implements SurveyQueries {
  private readonly index: TileIndex;
  private readonly block: number;
  /** Chunks a block side. */
  private readonly n: number;
  /** Trees per block with a file. */
  private readonly withFile = new Map<number, number>();
  private readonly files = new Map<number, 'loading' | 'loaded'>();
  private readonly blocks = new Map<number, Block>();
  private baseUrl: string | null = null;
  private timer = 0;

  constructor(index: TileIndex) {
    this.index = index;
    const info = index.manifest.trees;
    this.block = info?.block ?? 1;
    this.n = Math.round(this.block / config.rocks.chunk);
    if (info && (info.chunk !== config.rocks.chunk || this.n * config.rocks.chunk !== this.block)) {
      console.warn(`Surveyed trees use ${info.chunk} m chunks, the scatter ${config.rocks.chunk} m: left out`);
      return;
    }
    for (const [bx, bz, count] of info?.blocks ?? []) this.withFile.set(blockKey(bx, bz), count);
  }

  start(baseUrl: string): void {
    this.baseUrl = baseUrl;
    const { grid, spawn } = this.index.manifest;
    this.requestNear(spawn.x - grid.originX, grid.originY - spawn.y);
  }

  /** Loads files near grid point (gx, gz) (the camera) and drops far ones, twice a second. */
  update(dt: number, gx: number, gz: number): void {
    this.timer -= dt;
    if (this.timer > 0) return;
    this.timer = 0.5;
    this.requestNear(gx, gz);
    const keep = config.rocks.trees.survey.loadRadius + config.overlays.keep;
    for (const [k, state] of this.files) {
      const bx = Math.floor(k / 0x10000) - 0x8000, bz = (k % 0x10000) - 0x8000;
      if (state === 'loading' || rootDistance(gx, gz, bx, bz, this.block) <= keep) continue;
      this.files.delete(k);
      this.blocks.delete(k);
    }
  }

  chunkState(cx: number, cz: number): number {
    const bx = Math.floor(cx / this.n), bz = Math.floor(cz / this.n);
    const k = blockKey(bx, bz);
    if (!this.withFile.has(k)) return 0;
    const block = this.blocks.get(k);
    if (!block) return this.files.get(k) === 'loaded' ? 0 : -1; // a failed file: none
    const i = (cz - bz * this.n) * this.n + (cx - bx * this.n);
    return (block.covered[i >> 3] >> (i & 7)) & 1;
  }

  chunkTrees(cx: number, cz: number): Float32Array | null {
    const bx = Math.floor(cx / this.n), bz = Math.floor(cz / this.n);
    const block = this.blocks.get(blockKey(bx, bz));
    return block ? block.trees[(cz - bz * this.n) * this.n + (cx - bx * this.n)] : null;
  }

  private requestNear(gx: number, gz: number): void {
    const info = this.index.manifest.trees;
    if (!info || this.baseUrl === null) return;
    const r = config.rocks.trees.survey.loadRadius;
    const size = this.block;
    for (let bz = Math.floor((gz - r) / size); bz <= Math.floor((gz + r) / size); bz++) {
      for (let bx = Math.floor((gx - r) / size); bx <= Math.floor((gx + r) / size); bx++) {
        const k = blockKey(bx, bz);
        const count = this.withFile.get(k);
        if (count === undefined || this.files.has(k) || rootDistance(gx, gz, bx, bz, size) > r) continue;
        this.files.set(k, 'loading');
        const n = this.n;
        const length = Math.ceil((n * n) / 8) + n * n * 2 + count * 3;
        const url = new URL(info.path.replace('{x}', String(bx)).replace('{y}', String(bz)), this.baseUrl).href;
        fetchBytes(url, length)
          .then((bytes) => {
            if (this.files.get(k) === 'loading') this.blocks.set(k, this.decode(bytes, bx, bz));
          })
          .catch((err) => console.warn(`Trees ${bx},${bz} unavailable`, err))
          .finally(() => {
            if (this.files.has(k)) this.files.set(k, 'loaded');
          });
      }
    }
  }

  /** Unpacks a block file (pipeline/build_trees.py) into grid coordinates per chunk. */
  private decode(bytes: Uint8Array, bx: number, bz: number): Block {
    const n = this.n, chunk = config.rocks.chunk;
    const bits = Math.ceil((n * n) / 8);
    const counts = new DataView(bytes.buffer, bytes.byteOffset + bits, n * n * 2);
    const trees: (Float32Array | null)[] = new Array(n * n).fill(null);
    let p = bits + n * n * 2;
    for (let i = 0; i < n * n; i++) {
      const count = counts.getUint16(i * 2, true);
      if (!count) continue;
      const x0 = (bx * n + (i % n)) * chunk, z0 = (bz * n + Math.floor(i / n)) * chunk;
      const t = new Float32Array(count * 3);
      for (let j = 0; j < count; j++, p += 3) {
        t[j * 3] = x0 + ((bytes[p] + 0.5) / 256) * chunk;
        t[j * 3 + 1] = z0 + ((bytes[p + 1] + 0.5) / 256) * chunk;
        t[j * 3 + 2] = bytes[p + 2] / 10;
      }
      trees[i] = t;
    }
    return { covered: bytes.subarray(0, bits), trees };
  }
}
