/**
 * Terrain height queries in scene coordinates, using the finest tile currently in memory.
 * Near the vehicle that is always a base-level tile, i.e. the same data as the visible mesh
 * and the physics collider (see heightGrid.ts for the shared triangulation).
 */
import type { GeoReference } from '../geo/GeoReference.ts';
import { sampleGrid } from './heightGrid.ts';
import { tileKey, type TileIndex } from './manifest.ts';

export class HeightSampler {
  private readonly index: TileIndex;
  private readonly geo: GeoReference;
  private readonly lookup: (key: string) => Float32Array | undefined;
  private readonly lookupWater: (key: string) => Float32Array | undefined;
  /** Level of detail used by the last successful query (for the developer overlay). */
  lastLevel = -1;
  /** The drawn road surface's own height at scene (x, z) where it has one (NaN elsewhere): the
   *  ground there, above the terrain lowered under it (RoadNetwork.surfaceHeight). */
  surface: ((x: number, z: number) => number) | null = null;

  constructor(index: TileIndex, geo: GeoReference, lookup: (key: string) => Float32Array | undefined, lookupWater: (key: string) => Float32Array | undefined = () => undefined) {
    this.index = index;
    this.geo = geo;
    this.lookup = lookup;
    this.lookupWater = lookupWater;
  }

  /**
   * Height of the water surface (lakes, rivers, the sea near land) at scene (x, z), from the
   * same tile as heightAt; NaN where there is none or nothing is loaded. There is water where it
   * lies above heightAt.
   */
  waterAt(x: number, z: number): number {
    return this.sample(x, z, this.lookupWater) ?? NaN;
  }

  /**
   * Ground height (metres above sea level) at scene (x, z): the terrain, or a road surface with
   * its own height on it (`surface`); null if no data is loaded there. Open sea (no tile) is flat
   * at the manifest's fallback elevation.
   */
  heightAt(x: number, z: number): number | null {
    const h = this.terrainAt(x, z);
    if (h === null || this.lastLevel !== 0 || !this.surface) return h;
    const s = this.surface(x, z);
    return s === s ? s : h;
  }

  /** The terrain alone at scene (x, z), as heightAt without road surfaces (lowered under them). */
  terrainAt(x: number, z: number): number | null {
    const h = this.sample(x, z, this.lookup);
    if (h !== null) return h;
    const { grid } = this.index.manifest;
    const px = this.geo.projectedX(x);
    const py = this.geo.projectedY(z);
    const fi = (px - grid.originX) / grid.resolution;
    const fj = (grid.originY - py) / grid.resolution;
    if (fi < 0 || fj < 0 || fi > grid.cellsX || fj > grid.cellsY) return null;
    return this.index.groundAt(px, py) === 'sea' ? this.index.manifest.fallbackElevation : null;
  }

  /** A layer at scene (x, z) from the finest tile whose height layer is loaded. */
  private sample(x: number, z: number, layer: (key: string) => Float32Array | undefined): number | null {
    const { grid, tiling } = this.index.manifest;
    // Fractional base-level sample coordinates within the grid frame.
    const px = this.geo.projectedX(x);
    const py = this.geo.projectedY(z);
    const fi = (px - grid.originX) / grid.resolution;
    const fj = (grid.originY - py) / grid.resolution;
    if (fi < 0 || fj < 0 || fi > grid.cellsX || fj > grid.cellsY) return null;
    for (let level = 0; level < tiling.levels; level++) {
      const scale = 2 ** level;
      const span = tiling.tileCells * scale;
      const tx = Math.min(Math.floor(fi / span), grid.cellsX / span - 1);
      const ty = Math.min(Math.floor(fj / span), grid.cellsY / span - 1);
      const key = tileKey(level, tx, ty);
      if (!this.lookup(key)) continue;
      const a = layer(key);
      if (!a) return null;
      this.lastLevel = level;
      return sampleGrid(a, tiling.tileCells, tiling.apron, fi / scale - tx * tiling.tileCells, fj / scale - ty * tiling.tileCells);
    }
    return null;
  }
}
