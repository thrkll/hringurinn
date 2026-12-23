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
  /** Level of detail used by the last successful query (for the developer overlay). */
  lastLevel = -1;

  constructor(index: TileIndex, geo: GeoReference, lookup: (key: string) => Float32Array | undefined) {
    this.index = index;
    this.geo = geo;
    this.lookup = lookup;
  }

  /**
   * Terrain height (metres above sea level) at scene (x, z), or null if no data is loaded there.
   * Open sea (no tile) is flat at the manifest's fallback elevation.
   */
  heightAt(x: number, z: number): number | null {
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
      const h = this.lookup(tileKey(level, tx, ty));
      if (!h) continue;
      this.lastLevel = level;
      return sampleGrid(h, tiling.tileCells, tiling.apron, fi / scale - tx * tiling.tileCells, fj / scale - ty * tiling.tileCells);
    }
    return this.index.groundAt(px, py) === 'sea' ? this.index.manifest.fallbackElevation : null;
  }
}
