/**
 * Water depth under the car, for wading, stalling and respawning (task 8b).
 *
 * - The sea: sea level minus the ground height (the DEM has the sea floor or a fill below sea level).
 * - Lakes and rivers: the DEM gives their surface, not their bed, so the depth is estimated from the
 *   distance to the shore in the land-cover map: rings of samples around the point, and the first
 *   ring that reaches dry land sets the distance; depth = distance × shoreSlope, up to maxDepth.
 *   Narrow streams come out shallow (fordable by a high car), the middle of a lake deep.
 *
 * No Three.js or DOM APIs; no allocation per query.
 */
import { config } from '../config.ts';

type WaterConfig = typeof config.water;

export interface WaterGround {
  /** Land-cover material id at scene (x, z), -1 if not loaded. */
  materialAt(x: number, z: number): number;
}

export class WaterModel {
  /** Land-cover material id of open water (-1 if the region has none). */
  readonly waterMaterial: number;
  private readonly ground: WaterGround;
  private readonly heightAt: (x: number, z: number) => number | null;
  private readonly seaLevel: number;
  private readonly cfg: WaterConfig;
  /** The sea's part of the last depthAt (m): salt water, which a snorkel does not keep out. */
  lastSea = 0;

  constructor(
    ground: WaterGround,
    heightAt: (x: number, z: number) => number | null,
    seaLevel: number,
    materials: readonly string[],
    cfg: WaterConfig = config.water,
  ) {
    this.ground = ground;
    this.heightAt = heightAt;
    this.seaLevel = seaLevel;
    this.waterMaterial = materials.indexOf('water');
    this.cfg = cfg;
  }

  /** Estimated water depth (m) at scene (x, z); 0 on dry land or where nothing is loaded. */
  depthAt(x: number, z: number): number {
    const h = this.heightAt(x, z);
    const sea = h !== null && h < this.seaLevel ? this.seaLevel - h : 0;
    this.lastSea = sea;
    const w = this.waterMaterial;
    if (w < 0 || this.ground.materialAt(x, z) !== w) return sea;
    const cfg = this.cfg;
    const rings = cfg.shoreRings;
    const n = cfg.ringSamples;
    let inner = 0;
    for (let r = 0; r < rings.length; r++) {
      const radius = rings[r];
      for (let k = 0; k < n; k++) {
        const a = ((k + 0.5 * (r & 1)) / n) * 2 * Math.PI;
        const m = this.ground.materialAt(x + radius * Math.cos(a), z + radius * Math.sin(a));
        if (m >= 0 && m !== w) return Math.max(sea, Math.min(cfg.maxDepth, 0.5 * (inner + radius) * cfg.shoreSlope));
      }
      inner = radius;
    }
    return Math.max(sea, Math.min(cfg.maxDepth, inner * cfg.shoreSlope));
  }
}
