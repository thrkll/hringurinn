/**
 * Relationship between scene coordinates and real-world coordinates.
 *
 * Scene space: 1 unit = 1 metre, +x = east, +y = up (metres above sea level, unchanged from the
 * DEM), +z = south. Scene positions are offsets from `origin`, a point in the terrain's projected
 * CRS (ISN2016 / Lambert 2016 for ÍslandsDEM). Keeping scene coordinates small preserves float32
 * precision on the GPU and in Rapier.
 *
 * Floating origin: `shiftOrigin` moves the origin and tells every listener (`onShift`) to move its
 * scene objects by the same amount, so scene coordinates stay within a few kilometres of the
 * origin anywhere in a large world.
 */
import proj4, { type Converter } from 'proj4';
import type { TerrainManifest } from '../terrain/manifest.ts';

export type ShiftListener = (dx: number, dz: number) => void;

export class GeoReference {
  /** Projected coordinates (metres) of the scene origin. Changed only by shiftOrigin(). */
  originX: number;
  originY: number;
  readonly crsName: string;
  private readonly converter: Converter;
  private readonly listeners: ShiftListener[] = [];

  /** The origin starts at the spawn point (rounded to the kilometre), or at `start` if given. */
  constructor(manifest: TerrainManifest, start?: { x: number; y: number }) {
    const p = start ?? manifest.spawn;
    this.originX = Math.round(p.x / 1000) * 1000;
    this.originY = Math.round(p.y / 1000) * 1000;
    this.crsName = manifest.crs.code ?? manifest.crs.name;
    this.converter = proj4(manifest.crs.proj4, 'EPSG:4326');
  }

  /** Projected easting → scene x. */
  localX(projX: number): number {
    return projX - this.originX;
  }

  /** Projected northing → scene z. */
  localZ(projY: number): number {
    return this.originY - projY;
  }

  projectedX(x: number): number {
    return this.originX + x;
  }

  projectedY(z: number): number {
    return this.originY - z;
  }

  /** Scene (x, z) → [longitude, latitude] in degrees (WGS84 / ETRS89-compatible). */
  toLonLat(x: number, z: number): [number, number] {
    const [lon, lat] = this.converter.forward([this.projectedX(x), this.projectedY(z)]);
    return [lon, lat];
  }

  /** [longitude, latitude] → scene (x, z). */
  fromLonLat(lon: number, lat: number): [number, number] {
    const [px, py] = this.converter.inverse([lon, lat]);
    return [this.localX(px), this.localZ(py)];
  }

  /** Registers a function that moves scene objects when the origin moves (see shiftOrigin). */
  onShift(listener: ShiftListener): void {
    this.listeners.push(listener);
  }

  /**
   * Re-centres when scene point (x, z) is more than `threshold` metres from the origin (on either
   * axis): the origin moves to (x, z) rounded to `step` metres. Returns true if it moved.
   */
  recentre(x: number, z: number, threshold: number, step: number): boolean {
    if (Math.abs(x) <= threshold && Math.abs(z) <= threshold) return false;
    this.shiftOrigin(Math.round(x / step) * step, Math.round(z / step) * step);
    return true;
  }

  /**
   * Moves the origin to scene point (dx, dz). Every scene position p becomes p − (dx, 0, dz):
   * listeners must move their objects (meshes, bodies, colliders, cameras, stored positions) by
   * that amount in the same frame. Use whole metres so tile positions stay exact.
   */
  shiftOrigin(dx: number, dz: number): void {
    if (dx === 0 && dz === 0) return;
    this.originX += dx;
    this.originY -= dz;
    for (const l of this.listeners) l(dx, dz);
  }
}
