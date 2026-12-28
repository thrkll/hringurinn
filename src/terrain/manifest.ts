/**
 * Terrain manifest (written by pipeline/demtiles/writer.py) and tile addressing helpers.
 * See docs/terrain-pipeline.md for the format.
 */

export interface TerrainManifest {
  format: 'hringurinn-terrain';
  version: number;
  name: string;
  title: string;
  crs: { code: string | null; name: string; proj4: string; verticalDatum: string };
  source: { dataset: string; attribution: string; license: string; licenseUrl: string; url: string; file: string };
  grid: {
    /** Projected coordinates of the north-west corner sample. */
    originX: number;
    originY: number;
    /** Base-level sample spacing in metres. */
    resolution: number;
    cellsX: number;
    cellsY: number;
    bounds: [number, number, number, number];
    boundsLonLat: [number, number, number, number];
  };
  tiling: {
    tileCells: number;
    apron: number;
    levels: number;
    /** Root tiles of the grid frame (the world's root tiles are listed in `roots`). */
    rootTilesX: number;
    rootTilesY: number;
    path: string;
    /** URL template of the per-root-tile manifests (RootManifest), loaded lazily. */
    rootPath: string;
    /** Layers stored in each tile file, in order (see decodeTile in heightGrid.ts). */
    layers: ('height' | 'material' | 'water')[];
  };
  encoding: {
    type: 'uint16';
    byteOrder: 'little';
    scale: number;
    offset: number;
    noData: number;
    compression: 'gzip';
    predictor: '2d';
  };
  elevation: { min: number; max: number };
  seaLevel: number;
  fallbackElevation: number;
  /** Land-cover source and the material names, indexed by the material ids in the tiles. */
  landcover: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    materials: string[];
  } | null;
  /** Lakes, rivers and the sea (pipeline/demtiles/water.py): the tiles' water layer holds the
   *  water surface; the beds under it are estimates, carved into the heights. */
  water?: {
    beds: string;
    shoreSlope: number;
    maxDepth: number;
    seaSlope: number;
    /** OSM's rivers and waterfalls, which bridge gaps in the land cover's water and mark falls. */
    sources?: { dataset: string; attribution: string; license: string; licenseUrl: string; url: string; downloaded: string }[];
  } | null;
  /** Road lines (pipeline/demtiles/roads.py): one file per root tile listed in `files`. */
  roads?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    downloaded: string;
    path: string;
    classes: { name: string; surface: string; width: number }[];
    /** Every source, the main one (also above) first; then e.g. OpenStreetMap streets. */
    sources?: { dataset: string; attribution: string; license: string; licenseUrl: string; url: string; downloaded: string }[];
    /** Bridge spans in the road files (pipeline/demtiles/bridges.py): Vegagerðin's register first, then OSM. */
    bridges?: {
      dataset: string;
      attribution: string;
      license: string;
      licenseUrl: string;
      url: string;
      downloaded: string;
      sources: { dataset: string; attribution: string; license: string; licenseUrl: string; url: string; downloaded: string }[];
      kinds: string[];
      materials: string[];
      count: number;
    };
  } | null;
  /** Building footprints (pipeline/build_buildings.py): one JSON file per root tile in `roots`. */
  /** OpenStreetMap shapes the ground was shaped with: buildings and woods taken out of the
   * elevation model (pipeline/demtiles/bareground.py). */
  bareGround?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    downloaded: string;
    /** Surveyed ground (pipeline/demtiles/lidarground.py) that replaced the bare ground where
     * licensed. `holdout_every` > 0: contours left out for scoring (pipeline/check_ground.py). */
    lidar?: {
      dataset: string;
      attribution: string;
      license: string;
      licenseUrl: string;
      url: string;
      intervalM: number;
      holdout_every: number;
      lines: number;
      heldOut: number;
    };
  } | null;
  buildings?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    downloaded: string;
    /** With {x} and {y}: the root tile. */
    path: string;
    /** Root tiles that have a file: [x, y, count]. */
    roots: [number, number, number][];
    /** Aerial photos that gave roof colours (pipeline/demtiles/imagery.py), if any. */
    imagery?: { dataset: string; attribution: string; license: string; licenseUrl: string; url: string }[];
    count: number;
  } | null;
  /** Surveyed trees: crowns on aerial photos and OSM natural=tree (pipeline/build_trees.py). */
  trees?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    imagery: { dataset: string; attribution: string; license: string; licenseUrl: string; url: string }[];
    downloaded: string;
    /** With {x} and {y}: the block (binary, see pipeline/build_trees.py). */
    path: string;
    /** Block and chunk size (m). */
    block: number;
    chunk: number;
    /** x, y, trees. */
    blocks: [number, number, number][];
    count: number;
  } | null;
  /** Named places and landmarks (pipeline/build_places.py). */
  /** Point features for street furniture (pipeline/build_features.py), one file per root tile. */
  features?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    downloaded: string;
    /** Path relative to the manifest, with {x} and {y} for the root tile. */
    path: string;
    /** Kind names, in the order of each file's point lists. */
    kinds: string[];
    /** Root tiles with a file and their feature counts: [x, y, count]. */
    roots: [number, number, number][];
    count: number;
  };
  /** Guard rails (pipeline/build_rails.py): Vegagerðin's register, one file per root tile. */
  /** Road surfaces as polygons (pipeline/build_surfaces.py), one file per root tile. */
  surfaces?: {
    /** Path relative to the manifest, with {x} and {y} for the base tile. */
    path: string;
    /** Base tile size (metres). */
    baseSize: number;
    surfaces: string[];
    sources: { dataset: string; attribution: string; license: string; url: string }[];
    /** Base tiles with a file: [x, y]. */
    tiles: [number, number][];
  } | null;
  /** Surveyed road markings (pipeline/build_markings.py), one file per root tile. */
  markings?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    downloaded: string;
    /** Path relative to the manifest, with {x} and {y} for the root tile. */
    path: string;
    /** Root tiles with a file and their line counts: [x, y, count]. */
    roots: [number, number, number][];
    count: number;
  } | null;
  rails?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    downloaded: string;
    /** Path relative to the manifest, with {x} and {y} for the root tile. */
    path: string;
    kinds: string[];
    /** Root tiles with a file and their rail counts: [x, y, count]. */
    roots: [number, number, number][];
    count: number;
  };
  /** Town ground areas (pipeline/build_ground.py): lawns, paved and gravel areas from OSM. */
  ground?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    downloaded: string;
    /** Path relative to the manifest, with {x} and {y} for the root tile. */
    path: string;
    classes: string[];
    /** Root tiles with a file and their area counts: [x, y, count]. */
    roots: [number, number, number][];
    count: number;
  };
  places?: {
    dataset: string;
    attribution: string;
    license: string;
    licenseUrl: string;
    url: string;
    downloaded: string;
    path: string;
    count: number;
  } | null;
  spawn: { x: number; y: number; elevation: number; headingDeg: number };
  /**
   * Root tiles of the world: [x, y, minHeight, maxHeight, filledFraction, hasRoadFile]. Root
   * tiles inside `grid.bounds` that are not listed are open sea.
   */
  roots: [number, number, number, number, number, number][];
}

/** Per-root-tile manifest (`tiling.rootPath`): every tile of the root tile, at every level. */
export interface RootManifest {
  x: number;
  y: number;
  /** Per level: [x, y, minHeight, maxHeight, filledFraction]. Missing tiles are open sea. */
  tiles: Record<string, [number, number, number, number, number][]>;
}

/**
 * What is known about the ground at a base-level tile position: a tile with data, open sea (no
 * tile: flat at the fallback elevation), not known yet (its root manifest is not loaded), or
 * outside the world.
 */
export type GroundState = 'tile' | 'sea' | 'unknown' | 'outside';

/** Static description of one tile of the pyramid (independent of whether it is loaded). */
export interface TileInfo {
  key: string;
  level: number;
  x: number;
  y: number;
  /** Sample spacing in metres at this level. */
  cellSize: number;
  /** Edge length in metres. */
  size: number;
  /** Projected coordinates of the tile's north-west corner. */
  west: number;
  north: number;
  minHeight: number;
  maxHeight: number;
  url: string;
}

export const tileKey = (level: number, x: number, y: number): string => `${level}/${x}/${y}`;

export async function loadManifest(baseUrl: string): Promise<TerrainManifest> {
  const res = await fetch(`${baseUrl}manifest.json`);
  if (!res.ok) throw new Error(`Could not load terrain manifest (${res.status}) from ${baseUrl}`);
  const m = (await res.json()) as TerrainManifest;
  if (m.format !== 'hringurinn-terrain' || (m.version !== 3 && m.version !== 4)) throw new Error(`Unsupported terrain format ${m.format} v${m.version}`);
  return m;
}

/**
 * Index of the world's tiles, keyed by "level/x/y". Root-level tiles come from the world
 * manifest; the finer tiles of a root tile are added when its root manifest has been loaded
 * (`addRoot`). Absent tiles of a loaded root tile are open sea.
 */
/** Distance (m) from grid point (gx, gz) to root tile (rx, ry) of `size` metres; 0 inside it. */
export function rootDistance(gx: number, gz: number, rx: number, ry: number, size: number): number {
  const ex = Math.max(rx * size - gx, 0, gx - (rx + 1) * size);
  const ez = Math.max(ry * size - gz, 0, gz - (ry + 1) * size);
  return Math.hypot(ex, ez);
}

export class TileIndex {
  readonly manifest: TerrainManifest;
  readonly baseUrl: string;
  /** Root-level tiles of the world. */
  readonly roots: TileInfo[] = [];
  private readonly tiles = new Map<string, TileInfo>();
  /** Root tiles by `rx * 65536 + ry`: whether the root manifest is loaded, and the road flag. */
  private readonly rootState = new Map<number, { loaded: boolean; roads: boolean }>();
  private railRoots: Set<number> | null = null;
  private markingRoots: Set<number> | null = null;
  private surfaceSet: Set<number> | null = null;

  constructor(manifest: TerrainManifest, baseUrl: string) {
    this.manifest = manifest;
    this.baseUrl = baseUrl;
    const top = this.rootLevel;
    for (const [x, y, minHeight, maxHeight, , roads] of manifest.roots) {
      this.rootState.set(x * 65536 + y, { loaded: false, roads: roads > 0 });
      this.roots.push(this.add(top, x, y, minHeight, maxHeight));
    }
  }

  private add(level: number, x: number, y: number, minHeight: number, maxHeight: number): TileInfo {
    const { grid, tiling } = this.manifest;
    const cellSize = grid.resolution * 2 ** level;
    const size = cellSize * tiling.tileCells;
    const key = tileKey(level, x, y);
    const path = tiling.path.replace('{z}', String(level)).replace('{x}', String(x)).replace('{y}', String(y));
    const info: TileInfo = {
      key,
      level,
      x,
      y,
      cellSize,
      size,
      west: grid.originX + x * size,
      north: grid.originY - y * size,
      minHeight,
      maxHeight,
      url: this.baseUrl + path,
    };
    this.tiles.set(key, info);
    return info;
  }

  get(level: number, x: number, y: number): TileInfo | undefined {
    return this.tiles.get(tileKey(level, x, y));
  }

  get rootLevel(): number {
    return this.manifest.tiling.levels - 1;
  }

  /** Root tile containing a tile. */
  rootOf(info: TileInfo): [number, number] {
    const shift = this.rootLevel - info.level;
    return [info.x >> shift, info.y >> shift];
  }

  /** Whether the root manifest of the root tile containing `info` is loaded. */
  rootLoaded(info: TileInfo): boolean {
    const [rx, ry] = this.rootOf(info);
    return this.rootState.get(rx * 65536 + ry)?.loaded ?? false;
  }

  /** URL of the manifest of root tile (rx, ry). */
  rootManifestUrl(rx: number, ry: number): string {
    return this.baseUrl + this.manifest.tiling.rootPath.replace('{x}', String(rx)).replace('{y}', String(ry));
  }

  /** Adds the tiles of a loaded root manifest. */
  addRoot(root: RootManifest): void {
    const state = this.rootState.get(root.x * 65536 + root.y);
    if (!state || state.loaded) return;
    for (const [levelStr, entries] of Object.entries(root.tiles)) {
      const level = Number(levelStr);
      if (level === this.rootLevel) continue;
      for (const [x, y, minHeight, maxHeight] of entries) this.add(level, x, y, minHeight, maxHeight);
    }
    state.loaded = true;
  }

  /** URL of the road file of the root tile containing `info`, or null if it has no roads. */
  roadFileUrl(info: TileInfo): string | null {
    const roads = this.manifest.roads;
    if (!roads) return null;
    const [rx, ry] = this.rootOf(info);
    if (!this.rootState.get(rx * 65536 + ry)?.roads) return null;
    return this.baseUrl + roads.path.replace('{x}', String(rx)).replace('{y}', String(ry));
  }

  /** The road-surface base tiles (pipeline/build_surfaces.py) in the grid box [x0, x1) × [z0, z1)
   *  (metres from the grid origin) that have a file: [tx, tz, url] each. */
  surfaceTiles(x0: number, z0: number, x1: number, z1: number): [number, number, string][] {
    const m = this.manifest.surfaces;
    if (!m) return [];
    this.surfaceSet ??= new Set(m.tiles.map(([x, y]) => x * 65536 + y));
    const out: [number, number, string][] = [];
    const b = m.baseSize;
    for (let tz = Math.floor(z0 / b); tz * b < z1; tz++) {
      for (let tx = Math.floor(x0 / b); tx * b < x1; tx++) {
        if (this.surfaceSet.has(tx * 65536 + tz)) out.push([tx, tz, this.baseUrl + m.path.replace('{x}', String(tx)).replace('{y}', String(tz))]);
      }
    }
    return out;
  }

  /** URL of the road-marking file of the root tile holding a tile, or null if it has none. */
  markingFileUrl(info: TileInfo): string | null {
    const m = this.manifest.markings;
    if (!m) return null;
    const [rx, ry] = this.rootOf(info);
    this.markingRoots ??= new Set(m.roots.map(([x, y]) => x * 65536 + y));
    if (!this.markingRoots.has(rx * 65536 + ry)) return null;
    return this.baseUrl + m.path.replace('{x}', String(rx)).replace('{y}', String(ry));
  }

  /** URL of the guard-rail file of root tile (rx, ry), or null if it has none. */
  railFileUrl(rx: number, ry: number): string | null {
    const rails = this.manifest.rails;
    if (!rails) return null;
    this.railRoots ??= new Set(rails.roots.map(([x, y]) => x * 65536 + y));
    if (!this.railRoots.has(rx * 65536 + ry)) return null;
    return this.baseUrl + rails.path.replace('{x}', String(rx)).replace('{y}', String(ry));
  }

  /** Base-level tile containing a projected point, if there is one with data. */
  baseTileAt(px: number, py: number): TileInfo | undefined {
    const { grid, tiling } = this.manifest;
    const size = grid.resolution * tiling.tileCells;
    const x = Math.floor((px - grid.originX) / size);
    const y = Math.floor((grid.originY - py) / size);
    return this.get(0, x, y);
  }

  /** What is known about the ground at a projected point (see GroundState). */
  groundAt(px: number, py: number): GroundState {
    const { grid, tiling } = this.manifest;
    const [minX, minY, maxX, maxY] = grid.bounds;
    if (px < minX || px > maxX || py < minY || py > maxY) return 'outside';
    if (this.baseTileAt(px, py)) return 'tile';
    const rootSize = grid.resolution * tiling.tileCells * 2 ** this.rootLevel;
    const rx = Math.floor((px - grid.originX) / rootSize);
    const ry = Math.floor((grid.originY - py) / rootSize);
    const state = this.rootState.get(rx * 65536 + ry);
    return !state || state.loaded ? 'sea' : 'unknown';
  }
}
