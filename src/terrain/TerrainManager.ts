/**
 * Streams terrain tiles around a focus point and keeps the right meshes in the scene.
 *
 * Level of detail: a quadtree over the tile pyramid. Starting from the root tiles, a tile is
 * replaced by its four children while the focus point is closer than `splitFactor × tile size`.
 * Every tile has the same number of samples, so all tile meshes share one index buffer and
 * nearby terrain is drawn at 10 m resolution while distant terrain uses 20–160 m samples.
 * Cracks between neighbouring tiles of different levels are hidden by skirts.
 *
 * A tile is only swapped for its children (or vice versa) once the replacement meshes exist,
 * so streaming never opens holes. Meshes that are no longer displayed are disposed at once;
 * decoded heights (and land-cover materials) are kept in a bounded LRU cache for height queries
 * and colliders.
 *
 * Roads: tiles up to config.roads.maxLevel also get a ribbon mesh of the roads crossing them,
 * built in the worker from the same heights (roads.ts) and attached as a child of the tile mesh.
 */
import * as THREE from 'three';
import { config } from '../config.ts';
import type { GeoReference } from '../geo/GeoReference.ts';
import { buildTileIndices, type MeshParams, type TileMeshArrays, type WaterMeshArrays } from './heightGrid.ts';
import { HeightSampler } from './HeightSampler.ts';
import type { RootManifest, TileIndex, TileInfo } from './manifest.ts';
import type { RoadMeshArrays, RoadMeshParams } from './roads.ts';
import type { FurnitureArrays, FurnitureParams } from './furniture.ts';
import { TileLoader } from './TileLoader.ts';
import type { FurnitureRequest, SurfaceRequest, TileWorkerRequest } from './tileWorker.ts';

/** Base tiles whose drivable surfaces are kept for the physics (most recent). */
interface CachedTile {
  heights: Float32Array;
  materials: Uint8Array | null;
  water: Float32Array | null;
  /** Its drivable road surfaces (tileWorker surfaceCollider), once a mesh job has built them. */
  surface?: { positions: Float32Array; indices: Uint32Array };
  lastUsed: number;
}

interface TileMesh {
  mesh: THREE.Mesh;
  water: THREE.Mesh | null;
  mist: THREE.Points | null;
  roads: THREE.Mesh | null;
  /** Road surface polygons, lines and painted shapes (no surveyed-marking attributes). */
  shapes: THREE.Mesh | null;
  furniture: THREE.Mesh | null;
  gpuBytes: number;
}

export interface TerrainStats {
  cachedTiles: number;
  cachedBytes: number;
  meshes: number;
  gpuBytes: number;
  displayed: number;
  displayedPerLevel: number[];
  queued: number;
  loading: number;
  downloadedBytes: number;
  errors: number;
}

const PRIORITY_REQUIRED = -1e9; // collider tiles: always first

export class TerrainManager {
  readonly group = new THREE.Group();
  readonly sampler: HeightSampler;
  readonly index: TileIndex;
  private readonly geo: GeoReference;
  private readonly loader: TileLoader;
  private readonly material: THREE.Material;
  private readonly roadMaterial: THREE.Material | null;
  private readonly furnitureMaterial: THREE.Material | null;
  private readonly waterMaterial: THREE.Material | null;
  private readonly mistMaterial: THREE.Material | null;
  /** Tiles with mist over falls (for fallLoudness, without iterating the map). */
  private readonly mistTiles: TileMesh[] = [];
  /** Furniture parameters shared by every tile (the per-tile fields are filled in per request). */
  private readonly furnitureBase: FurnitureParams | null;
  /** Bridge drawing parameters (null: the region has no bridges). */
  private readonly bridgeBase: FurnitureRequest['bridges'];
  /** Retaining wall drawing parameters (null: the region has no roads). */
  private readonly wallBase: FurnitureRequest['walls'];
  /** Ribbon half width per road class (driven half width + soft edge). */
  private readonly roadHalfWidths: number[];
  private readonly roadClassMaxLevel: number[];
  private readonly sharedIndex: THREE.BufferAttribute;
  private readonly cache = new Map<string, CachedTile>();
  /** Material colours in the manifest's material order (see ColourParams.palette). */
  private readonly palette: number[];
  private readonly meshes = new Map<string, TileMesh>();
  private readonly uploads: { info: TileInfo; arrays: TileMeshArrays; water: WaterMeshArrays | null; roads: RoadMeshArrays | null; furniture: FurnitureArrays | null }[] = [];
  private displayed = new Map<string, TileInfo>();
  private wantedMeshes = new Set<string>();
  private wantedJobs = new Set<string>();
  private required = new Set<string>();
  private readonly focus = new THREE.Vector3();
  private frame = 0;
  private timer = 0;
  private dirty = true;
  private errors = 0;
  /** Failed tiles: time (ms) before which they are not retried, and the attempt count. */
  private readonly failures = new Map<string, { retryAt: number; attempts: number }>();
  /** Root manifests being fetched (by URL). */
  private readonly rootRequests = new Set<string>();
  renderDistance: number = config.render.renderDistance;

  constructor(
    index: TileIndex,
    geo: GeoReference,
    material: THREE.Material,
    roadMaterial: THREE.Material | null = null,
    furnitureMaterial: THREE.Material | null = null,
    waterMaterial: THREE.Material | null = null,
    mistMaterial: THREE.Material | null = null,
  ) {
    this.index = index;
    this.geo = geo;
    this.material = material;
    const m = index.manifest;
    this.waterMaterial = m.tiling.layers.includes('water') ? waterMaterial : null;
    this.mistMaterial = this.waterMaterial ? mistMaterial : null;
    this.roadMaterial = m.roads ? roadMaterial : null;
    const r = config.roads;
    this.roadHalfWidths = (m.roads?.classes ?? []).map(
      (c) => c.width / 2 + (r.sidewalk[c.name] ?? r.classShoulder[c.name] ?? r.shoulder[c.surface] ?? 0) + (r.softEdge[c.surface] ?? 0.5),
    );
    this.roadClassMaxLevel = (m.roads?.classes ?? []).map((c) => r.classMaxLevel[c.name] ?? Infinity);
    this.furnitureMaterial = m.roads ? furnitureMaterial : null;
    this.furnitureBase = this.furnitureMaterial ? furnitureParams(index) : null;
    this.bridgeBase = this.furnitureMaterial && m.roads?.bridges ? bridgeParams() : null;
    this.wallBase = this.furnitureMaterial ? { sink: config.walls.sink, colour: linearColour(config.walls.colour) } : null;
    this.loader = new TileLoader(config.terrain.workers, config.terrain.maxConcurrentLoads, m.tiling.tileCells + 1 + 2 * m.tiling.apron, {
      scale: m.encoding.scale,
      offset: m.encoding.offset,
      noData: m.encoding.noData,
      fallback: m.fallbackElevation,
    });
    this.sharedIndex = new THREE.BufferAttribute(buildTileIndices(m.tiling.tileCells), 1);
    this.palette = buildPalette(m.landcover?.materials ?? []);
    this.sampler = new HeightSampler(index, geo, (key) => this.heights(key), (key) => this.cache.get(key)?.water ?? undefined);
    this.group.name = 'terrain';
    geo.onShift((dx, dz) => this.shift(dx, dz));
  }

  /** Floating origin: every scene position moved by (-dx, -dz) (see GeoReference.shiftOrigin). */
  private shift(dx: number, dz: number): void {
    for (const tm of this.meshes.values()) {
      tm.mesh.position.x -= dx;
      tm.mesh.position.z -= dz;
      tm.mesh.updateMatrix();
    }
    this.focus.x -= dx;
    this.focus.z -= dz;
  }

  /** Decoded heights of a tile, if cached. */
  heights(key: string): Float32Array | undefined {
    const c = this.cache.get(key);
    if (c) c.lastUsed = this.frame;
    return c?.heights;
  }

  /**
   * How loud falls are at scene position (x, z), 0–1: each mist sample over a fall within
   * `config.water.roar.radius` adds its strength / (1 + (distance / roar.distance)²).
   */
  fallLoudness(x: number, z: number): number {
    const r = config.water.roar;
    const step = 5 * config.water.flow.mistParticles; // one entry per sample
    let sum = 0;
    for (let t = 0; t < this.mistTiles.length; t++) {
      const tm = this.mistTiles[t];
      const ox = tm.mesh.position.x, oz = tm.mesh.position.z;
      const size = tm.mesh.geometry.boundingBox!.max.x;
      const dx = Math.max(ox - x, 0, x - ox - size), dz = Math.max(oz - z, 0, z - oz - size);
      if (dx * dx + dz * dz > r.radius * r.radius) continue;
      const a = (tm.mist!.geometry.getAttribute('position') as THREE.InterleavedBufferAttribute).data.array as Float32Array;
      for (let k = 0; k < a.length; k += step) {
        const ex = ox + a[k] - x, ez = oz + a[k + 2] - z;
        sum += a[k + 4] / (1 + (ex * ex + ez * ez) / (r.distance * r.distance));
      }
    }
    return 1 - Math.exp(-sum * r.gain);
  }

  /** Water surface heights of a tile (NaN: none), if cached and the region has a water layer. */
  water(key: string): Float32Array | null | undefined {
    return this.cache.get(key)?.water;
  }

  /** Land-cover material ids of a tile, if cached and the region has land cover. */
  materials(key: string): Uint8Array | null | undefined {
    return this.cache.get(key)?.materials;
  }

  /** Base-level tiles (e.g. for physics colliders) that must be loaded with top priority. */
  setRequiredTiles(keys: Iterable<string>): void {
    const next = new Set(keys);
    if (next.size !== this.required.size || [...next].some((k) => !this.required.has(k))) {
      this.required = next;
      this.dirty = true;
    }
  }

  update(dt: number, focus: THREE.Vector3): void {
    this.frame++;
    this.timer += dt;
    this.uploadMeshes();
    // Re-select after moving 20 m (or on the timer / when new meshes arrive).
    if (this.focus.distanceToSquared(focus) > 400) this.dirty = true;
    if (this.dirty || this.timer >= config.terrain.lodUpdateInterval) {
      this.timer = 0;
      this.dirty = false;
      this.focus.copy(focus);
      this.selectTiles();
    }
    this.loader.pump();
  }

  stats(): TerrainStats {
    let cachedBytes = 0;
    for (const c of this.cache.values()) cachedBytes += c.heights.byteLength + (c.materials?.byteLength ?? 0) + (c.water?.byteLength ?? 0);
    let gpuBytes = this.sharedIndex.array.byteLength; // road meshes are included in each tile's figure
    for (const m of this.meshes.values()) gpuBytes += m.gpuBytes;
    const perLevel = new Array(this.index.manifest.tiling.levels).fill(0);
    for (const info of this.displayed.values()) perLevel[info.level]++;
    return {
      cachedTiles: this.cache.size,
      cachedBytes,
      meshes: this.meshes.size,
      gpuBytes,
      displayed: this.displayed.size,
      displayedPerLevel: perLevel,
      queued: this.loader.queued,
      loading: this.loader.running,
      downloadedBytes: this.loader.bytesDownloaded,
      errors: this.errors,
    };
  }

  // ---- selection -------------------------------------------------------------------------

  private selectTiles(): void {
    const out: TileInfo[] = [];
    this.wantedMeshes = new Set();
    this.wantedJobs = new Set();

    for (const key of this.required) {
      const [l, x, y] = key.split('/').map(Number);
      const info = this.index.get(l, x, y);
      if (!info) continue;
      this.wantData(info, PRIORITY_REQUIRED + this.distanceTo(info));
      // Its road surfaces come from a mesh job (drawn or not), and the physics waits for them.
      const c = this.cache.get(info.key);
      if (c && !c.surface && this.needsSurface(info)) this.wantMesh(info, PRIORITY_REQUIRED + this.distanceTo(info));
    }
    for (const info of this.index.roots) {
      // Root manifests are small: load them a little before the root tile comes into view.
      if (!this.index.rootLoaded(info) && this.distanceTo(info) < this.renderDistance + 2000) this.loadRoot(info);
      this.select(info, out);
    }
    this.loader.retain(this.wantedJobs);

    const next = new Map<string, TileInfo>();
    for (const info of out) {
      next.set(info.key, info);
      const tm = this.meshes.get(info.key);
      if (tm && !tm.mesh.parent) this.group.add(tm.mesh);
      if (tm?.furniture) {
        // Far away only the bridges and walls (the first indices) are drawn: posts and rails are sub-pixel.
        const near = this.distanceTo(info) < config.furniture.drawDistance;
        const g = tm.furniture.geometry;
        const bridgeIndices = (g.userData.bridgeIndices as number | undefined) ?? 0;
        g.setDrawRange(0, near ? Infinity : bridgeIndices);
        tm.furniture.visible = near || bridgeIndices > 0;
      }
    }
    for (const [key, tm] of this.meshes) {
      if (next.has(key)) continue;
      if (tm.mesh.parent) this.group.remove(tm.mesh);
      if (!this.wantedMeshes.has(key)) this.disposeMesh(key, tm);
    }
    this.displayed = next;
    this.evictHeights();
  }

  /** Adds the tiles to draw for `info`'s area to `out`. Returns false if the area has gaps. */
  private select(info: TileInfo, out: TileInfo[]): boolean {
    const d = this.distanceTo(info);
    if (d > this.renderDistance) return true; // beyond view distance: nothing to draw
    // Finer tiles are known once the root manifest is loaded; until then the tile is drawn as is.
    if (info.level > 0 && d < config.terrain.splitFactor * info.size && this.index.rootLoaded(info)) {
      this.wantData(info, this.priority(info, d));
      const mark = out.length;
      let covered = true;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const child = this.index.get(info.level - 1, info.x * 2 + dx, info.y * 2 + dy);
          if (child) covered = this.select(child, out) && covered;
        }
      }
      if (covered) return true;
      // Children still loading: keep drawing this tile if it is ready.
      if (this.meshes.has(info.key)) {
        out.length = mark;
        out.push(info);
        this.wantedMeshes.add(info.key);
        return true;
      }
      return false;
    }
    this.wantedMeshes.add(info.key);
    if (this.meshes.has(info.key)) {
      out.push(info);
      return true;
    }
    this.wantMesh(info, this.priority(info, d));
    // Not ready yet: keep any finer tiles that were covering this area.
    for (const shown of this.displayed.values()) {
      if (shown.level < info.level && shown.x >> (info.level - shown.level) === info.x && shown.y >> (info.level - shown.level) === info.y) {
        out.push(shown);
        this.wantedMeshes.add(shown.key);
      }
    }
    return false;
  }

  /** Coarse tiles first (they cover the most area), then by distance. */
  private priority(info: TileInfo, distance: number): number {
    return -info.level * 1e6 + distance;
  }

  /** Distance from the focus point to the tile's bounding box (metres). */
  private distanceTo(info: TileInfo): number {
    const x0 = this.geo.localX(info.west);
    const z0 = this.geo.localZ(info.north);
    const f = this.focus;
    const dx = Math.max(x0 - f.x, 0, f.x - (x0 + info.size));
    const dz = Math.max(z0 - f.z, 0, f.z - (z0 + info.size));
    const dy = Math.max(info.minHeight - f.y, 0, f.y - info.maxHeight);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  // ---- loading ---------------------------------------------------------------------------

  private loadRoot(info: TileInfo): void {
    const [rx, ry] = this.index.rootOf(info);
    const url = this.index.rootManifestUrl(rx, ry);
    if (this.rootRequests.has(url) || this.backingOff(url)) return;
    this.rootRequests.add(url);
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<RootManifest>;
      })
      .then((root) => {
        this.index.addRoot(root);
        this.failures.delete(url);
        this.dirty = true;
      })
      .catch((err) => this.fail(url, String(err)))
      .finally(() => this.rootRequests.delete(url));
  }

  private meshParams(info: TileInfo): MeshParams {
    const { tiling, seaLevel } = this.index.manifest;
    return {
      tileCells: tiling.tileCells,
      apron: tiling.apron,
      cellSize: info.cellSize,
      skirtDepth: config.terrain.skirtBase + config.terrain.skirtPerMetre * info.cellSize,
      originX: info.west,
      originY: info.north,
      colours: { ...config.colours, seaLevel, palette: this.palette, defaultDetail: config.detail.default, rockDetail: config.detail.rock },
    };
  }

  /** Height of road ribbons above the terrain of a tile with this sample spacing (metres). */
  roadLift(cellSize: number): number {
    const r = config.roads;
    return r.lift + r.liftPerCell * (cellSize - this.index.manifest.grid.resolution);
  }

  /** A base tile's surface file, whose own heights lower its terrain (tileWorker carve). */
  private carveRequest(info: TileInfo): TileWorkerRequest['carve'] {
    if (info.level !== 0 || !config.roads.surfaces || !this.index.manifest.surfaces) return null;
    const { grid, tiling } = this.index.manifest;
    const size = info.cellSize * tiling.tileCells;
    const x0 = info.west - grid.originX, z0 = grid.originY - info.north;
    const tx = Math.round(x0 / size), tz = Math.round(z0 / size);
    const own = this.index.surfaceTiles(x0 + 1, z0 + 1, x0 + size - 1, z0 + size - 1).find(([x, z]) => x === tx && z === tz);
    return own ? { url: own[2], tx, tz, tileCells: tiling.tileCells, apron: tiling.apron } : null;
  }

  /** Whether a base tile has road surfaces with their own heights to collide with (by key). */
  private readonly surfaceNeeded = new Map<string, boolean>();

  /** Whether the physics needs a base tile's drivable surfaces (it has a surface file). */
  private needsSurface(info: TileInfo): boolean {
    let need = this.surfaceNeeded.get(info.key);
    if (need === undefined) {
      need = this.carveRequest(info) !== null;
      this.surfaceNeeded.set(info.key, need);
    }
    return need;
  }

  /**
   * The drivable road surfaces of a base tile (tile metres) for its collider: null if it has
   * none, undefined until a mesh job has built them. The tile is kept while the physics needs it
   * (setRequiredTiles), and so are they.
   */
  surfaceCollider(info: TileInfo): { positions: Float32Array; indices: Uint32Array } | null | undefined {
    if (!this.needsSurface(info)) return null;
    return this.cache.get(info.key)?.surface;
  }

  /** The surface request of a tile (without its URL), once per region. */
  private surfaceBase: Omit<SurfaceRequest, 'tiles'> | null = null;

  private surfaceRequest(info: TileInfo): SurfaceRequest | null {
    if (!config.roads.surfaces || !this.index.manifest.surfaces || info.level > config.roads.surfacesMaxLevel) return null;
    const { grid } = this.index.manifest;
    const x0 = info.west - grid.originX, z0 = grid.originY - info.north;
    const size = info.cellSize * this.index.manifest.tiling.tileCells;
    const tiles = this.index.surfaceTiles(x0, z0, x0 + size, z0 + size);
    if (tiles.length === 0) return null;
    if (!this.surfaceBase) {
      const { grid, tiling } = this.index.manifest;
      const r = config.roads;
      const classes = this.index.manifest.roads?.classes ?? [];
      this.surfaceBase = {
        baseSize: tiling.tileCells * grid.resolution,
        classes: classes.map((c) => c.surface === 'paved' || c.surface === 'gravel'),
        style: classes.flatMap((c) => [
          r.sidewalk[c.name] ?? r.classShoulder[c.name] ?? r.shoulder[c.surface] ?? 0,
          r.sidewalk[c.name] ? 1 : 0,
          r.wear.crumbleClass[c.name] ?? r.wear.crumble[c.surface] ?? 0,
          r.texture.chipSeal.includes(c.name) ? 1 : 0,
        ]),
      };
    }
    return { tiles, ...this.surfaceBase };
  }

  private roadParams(info: TileInfo): { url: string; markingsUrl: string | null; paint: boolean; surfaces: SurfaceRequest | null; params: RoadMeshParams } | null {
    if (!this.roadMaterial || info.level > config.roads.maxLevel) return null;
    const url = this.index.roadFileUrl(info);
    if (!url) return null;
    const { grid, tiling } = this.index.manifest;
    const r = config.roads;
    const lift = this.roadLift(info.cellSize);
    return {
      url,
      markingsUrl: config.roads.surveyedMarkings ? this.index.markingFileUrl(info) : null,
      paint: config.roads.paintedMarkings && info.level === 0,
      surfaces: this.surfaceRequest(info),
      params: {
        tileCells: tiling.tileCells,
        apron: tiling.apron,
        cellSize: info.cellSize,
        offsetX: info.west - grid.originX,
        offsetZ: grid.originY - info.north,
        // Minor classes only on the finer levels (config.roads.classMaxLevel).
        halfWidths: this.roadHalfWidths.map((w, c) => (info.level > (this.roadClassMaxLevel[c] ?? Infinity) ? 0 : w)),
        lifts: this.roadHalfWidths.map(() => lift),
        spacing: Math.max(r.minSpacing, r.spacingPerCell * info.cellSize),
        drivenHalf: (this.index.manifest.roads?.classes ?? []).map((c) => c.width / 2),
        taper: r.taper,
        junctions:
          r.junctions.on && info.level <= r.junctions.maxLevel
            ? { ...r.junctions, skip: (this.index.manifest.roads?.classes ?? []).map((c) => c.surface === 'track') }
            : null,
      },
    };
  }

  private furnitureRequest(info: TileInfo): FurnitureRequest | null {
    const base = this.furnitureBase;
    if (!base || !this.index.roadFileUrl(info)) return null;
    const posts = info.level <= config.furniture.maxLevel;
    const bridges = this.bridgeBase && info.level <= config.roads.maxLevel ? { ...this.bridgeBase, detail: info.level === 0 } : null;
    const walls = info.level <= config.roads.maxLevel ? this.wallBase : null;
    if (!posts && !bridges && !walls) return null;
    const { grid } = this.index.manifest;
    const [rx, ry] = this.index.rootOf(info);
    return {
      posts,
      railsUrl: posts ? this.index.railFileUrl(rx, ry) : null,
      params: { ...base, cellSize: info.cellSize, offsetX: info.west - grid.originX, offsetZ: grid.originY - info.north },
      rails: { clearance: config.furniture.rails.clearance, maxPush: config.furniture.rails.maxPush, minPiece: config.furniture.rails.minPiece, medianHalf: config.furniture.rails.medianHalf, oneWay: (this.index.manifest.roads?.classes ?? []).map((c) => config.furniture.rails.oneWay.includes(c.name)) },
      bridges,
      walls,
    };
  }

  private wantData(info: TileInfo, priority: number): void {
    const cached = this.cache.get(info.key);
    if (cached) {
      cached.lastUsed = this.frame;
      return;
    }
    if (this.backingOff(info.key)) return;
    // A mesh job for the same tile also delivers its heights.
    if (this.wantedJobs.has('m:' + info.key)) return;
    const job = 'd:' + info.key;
    this.wantedJobs.add(job);
    this.loader.submit({
      key: job,
      priority,
      url: info.url,
      mesh: null,
      carve: this.carveRequest(info),
      onDone: (res) => this.store(info, res.heights!, res.materials ?? null, res.water ?? null),
      onError: (msg) => this.fail(info.key, msg),
    });
  }

  private wantMesh(info: TileInfo, priority: number): void {
    if (this.backingOff(info.key)) return;
    const job = 'm:' + info.key;
    this.wantedJobs.add(job);
    if (this.uploads.some((u) => u.info.key === info.key)) return;
    const cached = this.cache.get(info.key);
    if (cached) cached.lastUsed = this.frame;
    this.loader.submit({
      key: job,
      priority,
      url: cached ? undefined : info.url,
      heights: cached ? cached.heights.slice() : undefined,
      materials: cached?.materials ? cached.materials.slice() : undefined,
      water: cached?.water ? cached.water.slice() : undefined,
      mesh: this.meshParams(info),
      waterMesh: this.waterMaterial
        ? {
            tileCells: this.index.manifest.tiling.tileCells, apron: this.index.manifest.tiling.apron, cellSize: info.cellSize, ...config.water.flow,
            // Mist only on the finest level: it fades out before the next one takes over.
            mistParticles: this.mistMaterial && info.level === 0 ? config.water.flow.mistParticles : 0,
          }
        : null,
      roads: this.roadParams(info),
      furniture: this.furnitureRequest(info),
      carve: this.carveRequest(info),
      onDone: (res) => {
        if (!cached) this.store(info, res.heights!, res.materials ?? null, res.water ?? null);
        const c = this.cache.get(info.key);
        if (c && res.surfaceCollider) {
          c.surface = res.surfaceCollider;
          this.dirty = true;
        }
        if (res.mesh) this.uploads.push({ info, arrays: res.mesh, water: res.waterMesh ?? null, roads: res.roads ?? null, furniture: res.furniture ?? null });
      },
      onError: (msg) => this.fail(info.key, msg),
    });
  }

  private store(info: TileInfo, heights: Float32Array, materials: Uint8Array | null, water: Float32Array | null): void {
    this.failures.delete(info.key);
    if (!this.cache.has(info.key)) this.cache.set(info.key, { heights, materials, water, lastUsed: this.frame });
    this.dirty = true;
  }

  private fail(key: string, message: string): void {
    this.errors++;
    const attempts = (this.failures.get(key)?.attempts ?? 0) + 1;
    const delay = Math.min(60000, 1000 * 2 ** attempts); // exponential backoff, max 1 min
    this.failures.set(key, { retryAt: performance.now() + delay, attempts });
    console.warn(`Terrain ${key} failed (attempt ${attempts}, retry in ${delay / 1000} s): ${message}`);
  }

  private backingOff(key: string): boolean {
    const f = this.failures.get(key);
    return f !== undefined && performance.now() < f.retryAt;
  }

  private evictHeights(): void {
    const max = config.terrain.heightCacheTiles;
    if (this.cache.size <= max) return;
    const candidates = [...this.cache.entries()]
      .filter(([key]) => !this.required.has(key) && !this.displayed.has(key))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (let k = 0; k < candidates.length && this.cache.size > max; k++) this.cache.delete(candidates[k][0]);
  }

  // ---- meshes ----------------------------------------------------------------------------

  private uploadMeshes(): void {
    let budget = config.terrain.maxMeshUploadsPerFrame;
    while (budget > 0 && this.uploads.length > 0) {
      const { info, arrays, water, roads, furniture } = this.uploads.shift()!;
      if (this.meshes.has(info.key) || !this.wantedMeshes.has(info.key)) continue;
      const tm = this.createMesh(info, arrays, water, roads, furniture);
      this.meshes.set(info.key, tm);
      if (tm.mist) this.mistTiles.push(tm);
      this.dirty = true;
      budget--;
    }
  }

  private createMesh(info: TileInfo, a: TileMeshArrays, w: WaterMeshArrays | null, r: RoadMeshArrays | null, f: FurnitureArrays | null): TileMesh {
    const geometry = new THREE.BufferGeometry();
    geometry.setIndex(this.sharedIndex);
    // The CPU copies are released once uploaded to the GPU.
    const release = function (this: THREE.BufferAttribute) {
      (this as unknown as { array: null }).array = null;
    };
    geometry.setAttribute('position', new THREE.BufferAttribute(a.positions, 3).onUpload(release));
    geometry.setAttribute('normal', new THREE.BufferAttribute(a.normals, 3, true).onUpload(release));
    geometry.setAttribute('color', new THREE.BufferAttribute(a.colours, 3, true).onUpload(release));
    geometry.setAttribute('detail', new THREE.BufferAttribute(a.detail, 4, true).onUpload(release));
    const skirt = config.terrain.skirtBase + config.terrain.skirtPerMetre * info.cellSize;
    geometry.boundingBox = new THREE.Box3(new THREE.Vector3(0, info.minHeight - skirt, 0), new THREE.Vector3(info.size, info.maxHeight, info.size));
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = `tile ${info.key}`;
    mesh.position.set(this.geo.localX(info.west), 0, this.geo.localZ(info.north));
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.userData.level = info.level;
    let gpuBytes = a.positions.byteLength + a.normals.byteLength + a.colours.byteLength + a.detail.byteLength;
    if (a.patch) {
      // Slopes from road surfaces down to the terrain (surfaces.ts emitSkirts), with its look.
      const pa = a.patch;
      const g = new THREE.BufferGeometry();
      g.setIndex(new THREE.BufferAttribute(pa.indices, 1).onUpload(release));
      g.setAttribute('position', new THREE.BufferAttribute(pa.positions, 3).onUpload(release));
      g.setAttribute('normal', new THREE.BufferAttribute(pa.normals, 3, true).onUpload(release));
      g.setAttribute('color', new THREE.BufferAttribute(pa.colours, 3, true).onUpload(release));
      g.setAttribute('detail', new THREE.BufferAttribute(pa.detail, 4, true).onUpload(release));
      g.boundingBox = geometry.boundingBox;
      g.boundingSphere = geometry.boundingSphere;
      const patch = new THREE.Mesh(g, this.material);
      patch.name = `ground patch ${info.key}`;
      patch.matrixAutoUpdate = false;
      mesh.add(patch);
      gpuBytes += pa.positions.byteLength + pa.normals.byteLength + pa.colours.byteLength + pa.detail.byteLength + pa.indices.byteLength;
    }

    let water: THREE.Mesh | null = null;
    if (w && this.waterMaterial) {
      const g = new THREE.BufferGeometry();
      g.setIndex(new THREE.BufferAttribute(w.indices, 1).onUpload(release));
      g.setAttribute('position', new THREE.BufferAttribute(w.positions, 3).onUpload(release));
      g.setAttribute('flow', new THREE.BufferAttribute(w.flow, 4).onUpload(release));
      g.boundingBox = geometry.boundingBox;
      g.boundingSphere = geometry.boundingSphere;
      water = new THREE.Mesh(g, this.waterMaterial);
      water.name = `water ${info.key}`;
      water.matrixAutoUpdate = false; // identity: same frame as the tile mesh
      water.renderOrder = 2; // transparent: after the terrain, roads and the sea plane's stencil test
      mesh.add(water);
      gpuBytes += w.positions.byteLength + w.flow.byteLength + w.indices.byteLength;
    }
    let mist: THREE.Points | null = null;
    if (w?.mist && this.mistMaterial) {
      const g = new THREE.InterleavedBuffer(w.mist, 5);
      const pg = new THREE.BufferGeometry();
      pg.setAttribute('position', new THREE.InterleavedBufferAttribute(g, 3, 0));
      pg.setAttribute('aMist', new THREE.InterleavedBufferAttribute(g, 2, 3));
      pg.boundingBox = geometry.boundingBox;
      pg.boundingSphere = geometry.boundingSphere;
      mist = new THREE.Points(pg, this.mistMaterial);
      mist.name = `mist ${info.key}`;
      mist.matrixAutoUpdate = false;
      mist.renderOrder = 4; // after the water and the sea plane
      mesh.add(mist);
      gpuBytes += w.mist.byteLength;
    }

    let roads: THREE.Mesh | null = null;
    let shapes: THREE.Mesh | null = null;
    if (r && this.roadMaterial && r.indices.length > 0) {
      const g = new THREE.BufferGeometry();
      g.setIndex(new THREE.BufferAttribute(r.indices, 1).onUpload(release));
      g.setAttribute('position', new THREE.BufferAttribute(r.positions, 3).onUpload(release));
      g.setAttribute('normal', new THREE.BufferAttribute(r.normals, 3).onUpload(release));
      g.setAttribute('road', new THREE.BufferAttribute(r.road, 4).onUpload(release));
      g.setAttribute('join', new THREE.BufferAttribute(r.join, 4).onUpload(release));
      g.setAttribute('mark', new THREE.BufferAttribute(r.mark, 4).onUpload(release));
      g.setAttribute('mark2', new THREE.BufferAttribute(r.mark2, 4).onUpload(release));
      g.boundingBox = geometry.boundingBox;
      g.boundingSphere = geometry.boundingSphere;
      roads = new THREE.Mesh(g, this.roadMaterial);
      roads.name = `roads ${info.key}`;
      roads.matrixAutoUpdate = false; // identity: same frame as the tile mesh
      roads.renderOrder = 1; // after the terrain
      mesh.add(roads);
      gpuBytes += r.positions.byteLength + r.normals.byteLength + r.road.byteLength + r.join.byteLength + r.mark.byteLength + r.mark2.byteLength + r.indices.byteLength;
    }
    const rs = r?.shapes;
    if (rs && this.roadMaterial) {
      // Surface polygons, lines and painted shapes: no surveyed-marking attributes (the shader
      // reads the defaults, which these vertices do not use).
      const g = new THREE.BufferGeometry();
      g.setIndex(new THREE.BufferAttribute(rs.indices, 1).onUpload(release));
      g.setAttribute('position', new THREE.BufferAttribute(rs.positions, 3).onUpload(release));
      g.setAttribute('normal', new THREE.BufferAttribute(rs.normals, 3).onUpload(release));
      g.setAttribute('road', new THREE.BufferAttribute(rs.road, 4).onUpload(release));
      g.setAttribute('join', new THREE.BufferAttribute(rs.join, 4).onUpload(release));
      g.boundingBox = geometry.boundingBox;
      g.boundingSphere = geometry.boundingSphere;
      shapes = new THREE.Mesh(g, this.roadMaterial);
      shapes.name = `road surfaces ${info.key}`;
      shapes.matrixAutoUpdate = false;
      shapes.renderOrder = 1; // with the ribbons, after them (added later)
      mesh.add(shapes);
      gpuBytes += rs.positions.byteLength + rs.normals.byteLength + rs.road.byteLength + rs.join.byteLength + rs.indices.byteLength;
    }
    let furniture: THREE.Mesh | null = null;
    if (f && this.furnitureMaterial) {
      const g = new THREE.BufferGeometry();
      g.setIndex(new THREE.BufferAttribute(f.indices, 1).onUpload(release));
      g.setAttribute('position', new THREE.BufferAttribute(f.positions, 3).onUpload(release));
      g.setAttribute('normal', new THREE.BufferAttribute(f.normals, 3).onUpload(release));
      g.setAttribute('color', new THREE.BufferAttribute(f.colours, 3, true).onUpload(release));
      g.setAttribute('glow', new THREE.BufferAttribute(f.glow, 1, true).onUpload(release));
      g.userData.bridgeIndices = f.bridgeIndices ?? 0;
      const box = geometry.boundingBox.clone();
      box.max.y += f.bridgeIndices ? 40 : 2; // suspension towers and arches rise above the deck
      g.boundingBox = box;
      g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      furniture = new THREE.Mesh(g, this.furnitureMaterial);
      furniture.name = `furniture ${info.key}`;
      furniture.matrixAutoUpdate = false;
      if (this.furnitureMaterial.userData.beforeRender) furniture.onBeforeRender = this.furnitureMaterial.userData.beforeRender;
      mesh.add(furniture);
      gpuBytes += f.positions.byteLength + f.normals.byteLength + f.colours.byteLength + f.glow.byteLength + f.indices.byteLength;
    }
    return { mesh, water, mist, roads, shapes, furniture, gpuBytes };
  }

  private disposeMesh(key: string, tm: TileMesh): void {
    // Detach the shared index first: disposing a geometry would otherwise free it on the GPU.
    tm.mesh.geometry.setIndex(null);
    tm.mesh.geometry.dispose();
    for (const child of tm.mesh.children) if (child.name.startsWith('ground patch')) (child as THREE.Mesh).geometry.dispose();
    tm.water?.geometry.dispose();
    if (tm.mist) {
      tm.mist.geometry.dispose();
      const k = this.mistTiles.indexOf(tm);
      if (k >= 0) this.mistTiles.splice(k, 1);
    }
    tm.roads?.geometry.dispose();
    tm.shapes?.geometry.dispose();
    tm.furniture?.geometry.dispose();
    this.meshes.delete(key);
  }

  dispose(): void {
    for (const [key, tm] of this.meshes) this.disposeMesh(key, tm);
    this.loader.dispose();
  }
}

/** The tile-independent furniture parameters (config.furniture) for this manifest. */
function furnitureParams(index: TileIndex): FurnitureParams {
  const m = index.manifest;
  const f = config.furniture;
  const classes = m.roads?.classes ?? [];
  const linear = (c: readonly number[]) => {
    const col = new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
    return [col.r, col.g, col.b];
  };
  const materials = m.landcover?.materials ?? [];
  const k = f.colours;
  return {
    tileCells: m.tiling.tileCells,
    apron: m.tiling.apron,
    cellSize: m.grid.resolution,
    offsetX: 0,
    offsetZ: 0,
    drivenHalf: classes.map((c) => c.width / 2),
    postOffsets: classes.map((c) => (f.posts.classes.includes(c.name) ? c.width / 2 + (config.roads.shoulder[c.surface] ?? 0) + f.posts.beyondShoulder : 0)),
    postRightOnly: classes.map((c) => (f.posts.rightOnly.includes(c.name) ? 1 : 0)),
    postSpacing: f.posts.spacing,
    postSize: f.posts.size,
    postGap: f.posts.gap,
    postSkip: f.posts.skip.map((name) => materials.indexOf(name)).filter((i) => i >= 0),
    townMaterials: f.posts.town.map((name) => materials.indexOf(name)).filter((i) => i >= 0),
    townDistance: f.posts.townDistance,
    railStep: f.rails.step,
    colours: { post: linear(k.post), band: linear(k.band), reflector: linear(k.reflector), steel: linear(k.steel), cable: linear(k.cable), concrete: linear(k.concrete), railPost: linear(k.railPost) },
  };
}

function linearColour(c: readonly number[]): number[] {
  const col = new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
  return [col.r, col.g, col.b];
}

function bridgeParams(): NonNullable<FurnitureRequest['bridges']> {
  const linear = linearColour;
  const k = config.bridges.colours;
  return { detail: false, colours: { concrete: linear(k.concrete), deck: linear(config.roads.colours.paved), steel: linear(k.steel), railing: linear(k.railing), timber: linear(k.timber), cable: linear(k.cable) } };
}

/** Flattens the configured material colours and detail weights into the manifest's material order. */
function buildPalette(materials: string[]): number[] {
  const colours = config.materialColours as Record<string, readonly (readonly number[])[] | undefined>;
  const detail = config.detail.materials as Record<string, readonly number[] | undefined>;
  const out: number[] = [];
  for (const name of materials) {
    const c = colours[name];
    // No colour (e.g. "none"): the worker uses the elevation bands and the default detail.
    out.push(...(c ? [...c[0], ...c[1]] : [-1, 0, 0, 0, 0, 0]), ...(detail[name] ?? config.detail.default));
  }
  return out;
}
