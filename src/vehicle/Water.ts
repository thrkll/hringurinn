/**
 * Water depth under the car, for wading, stalling and respawning.
 *
 * The terrain tiles carry the water surface (pipeline/demtiles/water.py): lakes and rivers at the
 * DEM's surface height over estimated beds carved into the ground, and the sea at sea level. The
 * depth is the surface minus the ground, so it is the water the car is drawn and driving in.
 * Where no surface is loaded, the sea still counts: sea level minus the ground.
 *
 * No Three.js or DOM APIs; no allocation per query.
 */

export class WaterModel {
  private readonly heightAt: (x: number, z: number) => number | null;
  private readonly surfaceAt: (x: number, z: number) => number;
  private readonly seaLevel: number;
  /** The sea's part of the last depthAt (m): salt water, which a snorkel does not keep out. */
  lastSea = 0;

  /** `surfaceAt` gives the water surface at scene (x, z), NaN where there is none. */
  constructor(heightAt: (x: number, z: number) => number | null, surfaceAt: (x: number, z: number) => number, seaLevel: number) {
    this.heightAt = heightAt;
    this.surfaceAt = surfaceAt;
    this.seaLevel = seaLevel;
  }

  /** Water depth (m) at scene (x, z); 0 on dry land or where nothing is loaded. */
  depthAt(x: number, z: number): number {
    const h = this.heightAt(x, z);
    if (h === null) return (this.lastSea = 0);
    const sea = h < this.seaLevel ? this.seaLevel - h : 0;
    this.lastSea = sea;
    const s = this.surfaceAt(x, z);
    return s > h ? Math.max(sea, s - h) : sea;
  }
}
