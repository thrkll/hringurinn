/**
 * Driving surface at a point: the road's surface on a road's driven width, otherwise the land
 * cover under it (nearest sample of the cached level-0 material grid). Each surface has a grip
 * multiplier and an extra rolling resistance (config.surfaces). No Three.js or DOM APIs; queries
 * do not allocate (results are surface indices into the `keys`, `grip` and `resist` tables).
 */
import { config } from '../config.ts';
import { tileKey, type TileIndex } from '../terrain/manifest.ts';
import type { RoadNetwork } from '../terrain/RoadNetwork.ts';

type SurfaceConfig = typeof config.surfaces;

export class SurfaceModel {
  /** Surface names by index; 0 is the default surface ('default'). */
  readonly keys: string[] = ['default'];
  readonly grip: Float32Array;
  readonly resist: Float32Array;
  readonly roads: RoadNetwork | null;
  /** Scene → grid coordinates (as in RoadNetwork). */
  offsetX: number;
  offsetZ: number;

  // ---- result of the last sample() ----
  onRoad = false;
  /** Road name ('' if unnamed or off-road). */
  roadName = '';
  roadClass = -1;
  /** Land-cover material id under the point (-1 if not loaded). */
  material = -1;

  private readonly index: TileIndex;
  private readonly lookup: (key: string) => Uint8Array | null | undefined;
  private readonly margin: number;
  private readonly classSurface: Int32Array;
  private readonly materialSurface: Int32Array;
  private readonly hasMaterials: boolean;
  // Last level-0 tile used, so that tile keys are not rebuilt for every query.
  private tileX = -1;
  private tileY = -1;
  private tileMaterials: Uint8Array | null = null;

  constructor(
    index: TileIndex,
    offsetX: number,
    offsetZ: number,
    roads: RoadNetwork | null,
    materials: (key: string) => Uint8Array | null | undefined,
    cfg: SurfaceConfig = config.surfaces,
  ) {
    this.index = index;
    this.offsetX = offsetX;
    this.offsetZ = offsetZ;
    this.roads = roads;
    this.lookup = materials;
    this.margin = cfg.roadMargin;
    const m = index.manifest;
    const surface = (name: string): number => {
      const i = this.keys.indexOf(name);
      if (i >= 0) return i;
      if (!cfg.table[name]) return 0;
      this.keys.push(name);
      return this.keys.length - 1;
    };
    this.classSurface = Int32Array.from(m.roads?.classes ?? [], (c) => surface(c.surface));
    this.hasMaterials = !!m.landcover && m.tiling.layers.includes('material');
    this.materialSurface = Int32Array.from(m.landcover?.materials ?? [], surface);
    this.grip = Float32Array.from(this.keys, (k) => (cfg.table[k] ?? cfg.default).grip);
    this.resist = Float32Array.from(this.keys, (k) => (cfg.table[k] ?? cfg.default).resist);
  }

  /** Surface index at scene (x, z) (at height y: a road on a bridge far above or below does not
   *  count); also fills the result fields. */
  sample(x: number, z: number, y = NaN): number {
    const roads = this.roads;
    this.material = this.materialAt(x, z);
    if (roads && roads.onRoad(x, z, this.margin, y)) {
      this.onRoad = true;
      this.roadName = roads.roadName;
      this.roadClass = roads.roadClass;
      // The drawn surface where there are surface polygons, else the road class's.
      const drawn = roads.roadSurface ? this.keys.indexOf(roads.roadSurface) : -1;
      return drawn >= 0 ? drawn : (this.classSurface[roads.roadClass] ?? 0);
    }
    this.onRoad = false;
    this.roadName = '';
    this.roadClass = -1;
    return this.material >= 0 ? (this.materialSurface[this.material] ?? 0) : 0;
  }

  /** Land-cover material id of the level-0 sample nearest to scene (x, z), or -1 if not loaded. */
  materialAt(x: number, z: number): number {
    if (!this.hasMaterials) return -1;
    const { grid, tiling } = this.index.manifest;
    const fi = (x + this.offsetX) / grid.resolution;
    const fj = (z + this.offsetZ) / grid.resolution;
    if (fi < 0 || fj < 0 || fi > grid.cellsX || fj > grid.cellsY) return -1;
    const T = tiling.tileCells;
    const tx = Math.min(Math.floor(fi / T), grid.cellsX / T - 1);
    const ty = Math.min(Math.floor(fj / T), grid.cellsY / T - 1);
    if (tx !== this.tileX || ty !== this.tileY || !this.tileMaterials) {
      // Only builds a key when the tile changes or its data has not arrived yet.
      this.tileX = tx;
      this.tileY = ty;
      this.tileMaterials = this.lookup(tileKey(0, tx, ty)) ?? null;
      if (!this.tileMaterials) return -1;
    }
    const n = T + 1 + 2 * tiling.apron;
    const i = Math.round(fi - tx * T) + tiling.apron;
    const j = Math.round(fj - ty * T) + tiling.apron;
    return this.tileMaterials[j * n + i];
  }
}
