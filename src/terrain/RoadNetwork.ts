/**
 * Road lines around the vehicle for gameplay queries (which road am I on, how far from its
 * centreline). No Three.js or DOM APIs: also used by the Node tests.
 *
 * Road files (one per root tile, see roads.ts) are loaded lazily for root tiles near the vehicle
 * and dropped again when it is far away (config.overlays.keep): the segment index is then rebuilt
 * from the files that remain. A road crossing several root tiles appears in each
 * of their files; it is added once, by id. Segments go into a spatial hash of square cells, so a
 * query only looks at the segments near the point. Queries do not allocate: results are stored
 * in the instance fields.
 *
 * Positions are scene coordinates; `offsetX` / `offsetZ` convert them to the grid coordinates of
 * the road files (gridX = sceneX + offsetX, gridZ = sceneZ + offsetZ, see GeoReference).
 */
import { config } from '../config.ts';
import { rootDistance, type TileIndex } from './manifest.ts';
import { BridgeIndex } from './bridges.ts';
import { dropInside, parseRoadFile, type RoadClassInfo, type RoadFile } from './roads.ts';
import { latticeHeight, parseSurfaceTile, SurfaceIndex, surfaceKey, SURFACE_GRAVEL, SURFACE_OUTER, type RawSurfaceTile, type SurfaceFile } from './surfaces.ts';

export type RoadFileFetcher = (url: string) => Promise<RoadFile>;

/** Fetches a road file: gzip JSON served as binary (a server that already decoded it is fine too). */
export async function fetchRoadFile(url: string): Promise<RoadFile> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  let buf = new Uint8Array(await res.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    buf = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return parseRoadFile(JSON.parse(new TextDecoder().decode(buf)));
}

const cellKey = (cx: number, cz: number): number => (cx + 0x8000) * 0x10000 + (cz + 0x8000);

/** Road-surface tiles are loaded within this distance of the vehicle (metres). */
const SURFACE_RADIUS = 400;

/** Fetches a road-surface tile (surfaces.ts), gzip JSON like the road files. */
async function fetchSurfaceTile(url: string): Promise<RawSurfaceTile> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  let buf = new Uint8Array(await res.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    buf = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return JSON.parse(new TextDecoder().decode(buf)) as RawSurfaceTile;
}

export class RoadNetwork {
  readonly classes: RoadClassInfo[];
  /** Driven half width per class (metres). */
  readonly halfWidths: number[];
  readonly maxHalfWidth: number;
  /** Scene → grid coordinates. */
  offsetX: number;
  offsetZ: number;

  // ---- result of the last query ----
  found = false;
  roadId = -1;
  roadClass = -1;
  /** Road name, or '' if it has none. */
  roadName = '';
  /** Lateral distance of the point from the centreline (metres). */
  distance = Infinity;
  /** Result of onRoad() on surface polygons: the drawn surface there ('paved', 'gravel'), else ''. */
  roadSurface = '';
  /** Result of nearest(): closest centreline point (scene coordinates) and the road's heading there. */
  nearX = 0;
  nearZ = 0;
  /** Radians clockwise from north, along the segment's drawn direction. */
  nearHeading = 0;
  /** Bridge decks of the loaded roads (grid coordinates; see deckAt for scene coordinates). */
  readonly bridges = new BridgeIndex();

  private readonly index: TileIndex;
  private readonly fetchFile: RoadFileFetcher;
  private readonly cell: number;
  private readonly files = new Map<number, Promise<void> | null>(); // null = loaded
  /** Parsed files by root key, kept to rebuild the index when a far file is dropped. */
  private readonly parsed = new Map<number, RoadFile>();
  private readonly ids = new Set<number>();
  private readonly roadCls: number[] = [];
  private readonly roadNames: string[] = [];
  private readonly roadIds: number[] = [];
  /** Whether each road has bridge spans (queries then check the height). */
  private readonly roadSpans: boolean[] = [];
  // Segments: endpoints in grid coordinates and the road they belong to.
  private readonly ax: number[] = [];
  private readonly az: number[] = [];
  private readonly bx: number[] = [];
  private readonly bz: number[] = [];
  private readonly segRoad: number[] = [];
  private readonly hash = new Map<number, number[]>();
  /** Road-surface base tiles (surfaces.ts) near the vehicle, where the region has them: the
   *  driving surface's "on the road" test uses the drawn outlines there instead of the class
   *  widths. Requested ones by key (loaded or loading). */
  private readonly surfaceFile: SurfaceFile = { tiles: new Map() };
  private readonly surfaceRequested = new Set<number>();
  private surfaceIndex: SurfaceIndex | null = null;
  /** The 100 m cell of the last surface update: tiles are looked up again only when it changes. */
  private surfaceCell = -1;

  constructor(index: TileIndex, offsetX: number, offsetZ: number, fetchFile: RoadFileFetcher = fetchRoadFile, cellSize = config.surfaces.roadHashCell) {
    this.index = index;
    this.offsetX = offsetX;
    this.offsetZ = offsetZ;
    this.fetchFile = fetchFile;
    this.cell = cellSize;
    this.classes = index.manifest.roads?.classes ?? [];
    this.halfWidths = this.classes.map((c) => c.width / 2);
    this.maxHalfWidth = Math.max(0, ...this.halfWidths);
  }

  /** Loads the surface tiles within SURFACE_RADIUS of grid point (gx, gz); drops far ones. */
  private updateSurfaces(gx: number, gz: number): void {
    const m = this.index.manifest.surfaces;
    if (!m || !config.roads.surfaces) return;
    const cell = Math.floor(gx / 100) * 65536 + Math.floor(gz / 100);
    if (cell === this.surfaceCell) return;
    this.surfaceCell = cell;
    this.surfaceIndex ??= new SurfaceIndex(this.surfaceFile, m.baseSize);
    for (const [tx, tz, url] of this.index.surfaceTiles(gx - SURFACE_RADIUS, gz - SURFACE_RADIUS, gx + SURFACE_RADIUS, gz + SURFACE_RADIUS)) {
      const key = surfaceKey(tx, tz);
      if (this.surfaceRequested.has(key)) continue;
      this.surfaceRequested.add(key);
      fetchSurfaceTile(url).then(
        (raw) => {
          if (this.surfaceRequested.has(key)) this.surfaceFile.tiles.set(key, parseSurfaceTile(tx, tz, raw));
        },
        (err) => {
          console.warn(`Surface tile ${url} failed:`, err);
          this.surfaceRequested.delete(key);
        },
      );
    }
    const b = m.baseSize, keep = SURFACE_RADIUS + 2 * b;
    for (const key of this.surfaceRequested) {
      const tx = Math.floor(key / 65536), tz = key % 65536;
      if (Math.abs((tx + 0.5) * b - gx) <= keep && Math.abs((tz + 0.5) * b - gz) <= keep) continue;
      this.surfaceRequested.delete(key);
      this.surfaceFile.tiles.delete(key);
    }
  }

  /** The surface index where it covers grid point (x, z) (that tile loaded), or null. */
  private surfaceAt(gx: number, gz: number): SurfaceIndex | null {
    const idx = this.surfaceIndex;
    return idx && this.surfaceFile.tiles.size > 0 && idx.covers(gx, gz) ? idx : null;
  }

  /**
   * The height of the drawn road surface (paved, gravel, shoulder or sidewalk) at scene (x, z),
   * where it has its own (surfaces.ts SurfaceHeights; the terrain lies lower there), else NaN.
   */
  surfaceHeight(x: number, z: number): number {
    const gx = x + this.offsetX, gz = z + this.offsetZ;
    const idx = this.surfaceAt(gx, gz);
    if (!idx || !idx.at(gx, gz)) return NaN;
    const b = this.index.manifest.surfaces!.baseSize;
    const tx = Math.floor(gx / b), tz = Math.floor(gz / b);
    const tile = this.surfaceFile.tiles.get(surfaceKey(tx, tz));
    return tile?.heights ? latticeHeight(tile.heights, gx - tx * b, gz - tz * b) + config.roads.lift : NaN;
  }

  /** Number of distinct roads loaded. */
  get roadCount(): number {
    return this.roadIds.length;
  }

  /** Starts loading the road files of root tiles within `radius` metres of scene (x, z). */
  update(x: number, z: number, radius = config.surfaces.roadLoadRadius): void {
    const roads = this.index.manifest.roads;
    if (!roads) return;
    const { grid, tiling } = this.index.manifest;
    const level = this.index.rootLevel;
    const size = grid.resolution * tiling.tileCells * 2 ** level;
    const gx = x + this.offsetX;
    const gz = z + this.offsetZ;
    const x0 = Math.max(0, Math.floor((gx - radius) / size));
    const x1 = Math.min(tiling.rootTilesX - 1, Math.floor((gx + radius) / size));
    const z0 = Math.max(0, Math.floor((gz - radius) / size));
    const z1 = Math.min(tiling.rootTilesY - 1, Math.floor((gz + radius) / size));
    for (let ry = z0; ry <= z1; ry++) {
      for (let rx = x0; rx <= x1; rx++) {
        const key = rx * 0x10000 + ry;
        if (this.files.has(key)) continue;
        const info = this.index.get(level, rx, ry);
        const url = info ? this.index.roadFileUrl(info) : null;
        if (!url) {
          this.files.set(key, null);
          continue;
        }
        const pending = this.fetchFile(url).then(
          (file) => {
            if (this.files.get(key) !== pending) return; // dropped while loading
            this.addFile(file);
            this.parsed.set(key, file);
            this.files.set(key, null);
          },
          (err) => {
            console.warn(`Road file ${url} failed:`, err);
            this.files.delete(key); // retried with a later update
          },
        );
        this.files.set(key, pending);
      }
    }
    this.updateSurfaces(gx, gz);
    // Drop the files of root tiles far away and rebuild the index from the rest.
    let dropped = false;
    for (const [key, state] of this.files) {
      if (rootDistance(gx, gz, Math.floor(key / 0x10000), key % 0x10000, size) <= radius + config.overlays.keep) continue;
      if (state !== null) continue; // still loading: dropped once loaded, if still far
      this.files.delete(key);
      dropped = this.parsed.delete(key) || dropped;
    }
    if (dropped) {
      this.ids.clear();
      this.roadCls.length = this.roadNames.length = this.roadIds.length = this.roadSpans.length = 0;
      this.bridges.clear();
      this.ax.length = this.az.length = this.bx.length = this.bz.length = this.segRoad.length = 0;
      this.hash.clear();
      for (const file of this.parsed.values()) this.addFile(file);
    }
  }

  /** Root tiles whose road file is held (loaded or loading); for tests and the developer overlay. */
  get filesHeld(): number {
    return this.files.size;
  }

  /** Whether the road file covering scene (x, z) has loaded (true where the region has no roads). */
  loadedAt(x: number, z: number): boolean {
    if (!this.index.manifest.roads) return true;
    const { grid, tiling } = this.index.manifest;
    const size = grid.resolution * tiling.tileCells * 2 ** this.index.rootLevel;
    const rx = Math.min(tiling.rootTilesX - 1, Math.max(0, Math.floor((x + this.offsetX) / size)));
    const ry = Math.min(tiling.rootTilesY - 1, Math.max(0, Math.floor((z + this.offsetZ) / size)));
    return this.files.get(rx * 0x10000 + ry) === null;
  }

  /** Resolves when every road file requested so far has been loaded (or failed). */
  async idle(): Promise<void> {
    await Promise.all([...this.files.values()]);
  }

  /** Adds the roads of a parsed road file (roads already present, by id, are skipped), less the
   *  fragments the tile worker does not draw either (`dropInside`). */
  addFile(file: RoadFile): void {
    dropInside(file, this.halfWidths);
    const c = this.cell;
    const reach = c * Math.SQRT1_2; // cell centre to corner
    for (const road of file.roads) {
      if (this.ids.has(road.id)) continue;
      this.ids.add(road.id);
      const r = this.roadIds.length;
      this.roadIds.push(road.id);
      this.roadCls.push(road.cls);
      this.roadNames.push(road.name >= 0 ? (file.names[road.name] ?? '') : '');
      this.roadSpans.push(!!road.spans);
      for (let k = 0; k + 1 < road.xs.length; k++) {
        const ax = road.xs[k];
        const az = road.zs[k];
        const bx = road.xs[k + 1];
        const bz = road.zs[k + 1];
        const s = this.segRoad.length;
        this.ax.push(ax);
        this.az.push(az);
        this.bx.push(bx);
        this.bz.push(bz);
        this.segRoad.push(r);
        // Every cell the segment passes through (cells of its bounding box whose centre is
        // within half a cell diagonal of the segment).
        const cx0 = Math.floor(Math.min(ax, bx) / c);
        const cx1 = Math.floor(Math.max(ax, bx) / c);
        const cz0 = Math.floor(Math.min(az, bz) / c);
        const cz1 = Math.floor(Math.max(az, bz) / c);
        for (let cz = cz0; cz <= cz1; cz++) {
          for (let cx = cx0; cx <= cx1; cx++) {
            if (segmentDistance((cx + 0.5) * c, (cz + 0.5) * c, ax, az, bx, bz) > reach) continue;
            const key = cellKey(cx, cz);
            let list = this.hash.get(key);
            if (!list) this.hash.set(key, (list = []));
            list.push(s);
          }
        }
      }
    }
    for (const b of file.bridges) this.bridges.add(b);
  }

  /**
   * Deck height at scene (x, z) if it lies on a bridge deck (half width + margin; the deck nearest
   * refY where decks overlap; only road `roadId`'s with roadId ≥ 0), else NaN. See BridgeIndex.
   */
  deckAt(x: number, z: number, margin = 0, refY = Infinity, roadId = -1): number {
    return this.bridges.heightAt(x + this.offsetX, z + this.offsetZ, margin, refY, roadId);
  }

  /**
   * Calls `fn` for every loaded segment in the box around scene (x, z) (for the minimap), in grid
   * coordinates relative to that point, with the road's class. A segment spanning several hash
   * cells is reported once per cell.
   */
  forEachSegment(x: number, z: number, radius: number, fn: (ax: number, az: number, bx: number, bz: number, cls: number) => void): void {
    const gx = x + this.offsetX;
    const gz = z + this.offsetZ;
    const c = this.cell;
    for (let cz = Math.floor((gz - radius) / c); cz <= Math.floor((gz + radius) / c); cz++) {
      for (let cx = Math.floor((gx - radius) / c); cx <= Math.floor((gx + radius) / c); cx++) {
        const list = this.hash.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const s = list[k];
          fn(this.ax[s] - gx, this.az[s] - gz, this.bx[s] - gx, this.bz[s] - gz, this.roadCls[this.segRoad[s]]);
        }
      }
    }
  }

  /**
   * Finds the road nearest to scene (x, z) within `radius` metres of its centreline. Roads are
   * ranked by the distance beyond their driven half width, so a point on a wide road next to a
   * narrow one belongs to the road it is on. Returns `found`; details are in the result fields,
   * with the closest point of that road's centreline in nearX, nearZ. With a height `y`, a road
   * on a bridge deck more than 4 m above or below it (an overpass) does not count; nor does road
   * `excludeId`.
   */
  query(x: number, z: number, radius: number, y = NaN, excludeId = -1): boolean {
    const gx = x + this.offsetX;
    const gz = z + this.offsetZ;
    const c = this.cell;
    const cx0 = Math.floor((gx - radius) / c);
    const cx1 = Math.floor((gx + radius) / c);
    const cz0 = Math.floor((gz - radius) / c);
    const cz1 = Math.floor((gz + radius) / c);
    let best = -1;
    let bestSeg = -1;
    let bestScore = Infinity;
    let bestDist = Infinity;
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const list = this.hash.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const s = list[k];
          const d = segmentDistance(gx, gz, this.ax[s], this.az[s], this.bx[s], this.bz[s]);
          if (d > radius) continue;
          const r = this.segRoad[s];
          if (excludeId >= 0 && this.roadIds[r] === excludeId) continue;
          const score = d - this.halfWidths[this.roadCls[r]];
          if (score < bestScore && this.roadSpans[r] && y === y) {
            const deck = this.bridges.heightAt(gx, gz, 1, y, this.roadIds[r]);
            if (deck === deck && Math.abs(deck - y) > 4) continue;
          }
          if (score < bestScore) {
            bestScore = score;
            bestDist = d;
            best = r;
            bestSeg = s;
          }
        }
      }
    }
    this.found = best >= 0;
    this.roadId = best >= 0 ? this.roadIds[best] : -1;
    this.roadClass = best >= 0 ? this.roadCls[best] : -1;
    this.roadName = best >= 0 ? this.roadNames[best] : '';
    this.distance = bestDist;
    if (bestSeg >= 0) {
      const ax = this.ax[bestSeg], az = this.az[bestSeg];
      const dx = this.bx[bestSeg] - ax, dz = this.bz[bestSeg] - az;
      const len2 = dx * dx + dz * dz;
      const t = len2 > 0 ? Math.min(1, Math.max(0, ((gx - ax) * dx + (gz - az) * dz) / len2)) : 0;
      this.nearX = ax + dx * t - this.offsetX;
      this.nearZ = az + dz * t - this.offsetZ;
    }
    return this.found;
  }

  /**
   * Closest point on any loaded road centreline within `radius` of scene (x, z): fills nearX,
   * nearZ, nearHeading and the road fields. Returns false if there is none.
   */
  nearest(x: number, z: number, radius: number): boolean {
    const gx = x + this.offsetX;
    const gz = z + this.offsetZ;
    const c = this.cell;
    let best = -1;
    let bestDist = radius;
    for (let cz = Math.floor((gz - radius) / c); cz <= Math.floor((gz + radius) / c); cz++) {
      for (let cx = Math.floor((gx - radius) / c); cx <= Math.floor((gx + radius) / c); cx++) {
        const list = this.hash.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const d = segmentDistance(gx, gz, this.ax[list[k]], this.az[list[k]], this.bx[list[k]], this.bz[list[k]]);
          if (d < bestDist) {
            bestDist = d;
            best = list[k];
          }
        }
      }
    }
    if (best < 0) return false;
    const ax = this.ax[best], az = this.az[best];
    const dx = this.bx[best] - ax, dz = this.bz[best] - az;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 0 ? Math.min(1, Math.max(0, ((gx - ax) * dx + (gz - az) * dz) / len2)) : 0;
    this.nearX = ax + dx * t - this.offsetX;
    this.nearZ = az + dz * t - this.offsetZ;
    this.nearHeading = Math.atan2(dx, -dz);
    const r = this.segRoad[best];
    this.found = true;
    this.roadId = this.roadIds[r];
    this.roadClass = this.roadCls[r];
    this.roadName = this.roadNames[r];
    this.distance = bestDist;
    return true;
  }

  /**
   * Whether scene (x, z) lies on a road's driven surface (within `margin` of its edge); fills the
   * result fields. Where the region has surface polygons, their outlines (and the outer band's
   * distances, for the margin); on bridge decks and elsewhere the centreline and class width.
   */
  onRoad(x: number, z: number, margin: number, y = NaN): boolean {
    this.roadSurface = '';
    const surf = this.surfaceAt(x + this.offsetX, z + this.offsetZ);
    if (surf && !(y === y && this.roadSpans.length && Number.isFinite(this.bridges.heightAt(x + this.offsetX, z + this.offsetZ, 1, y)))) {
      const on = surf.at(x + this.offsetX, z + this.offsetZ) && (surf.surface !== SURFACE_OUTER || surf.d <= margin);
      if (on && surf.surface !== SURFACE_OUTER) this.roadSurface = surf.surface === SURFACE_GRAVEL ? 'gravel' : 'paved';
      if (on && this.query(x, z, this.maxHalfWidth + 30, y)) return true;
      if (on) {
        this.found = true; // a surveyed surface with no road line near (a car park)
        this.roadId = -1;
        this.roadClass = -1;
        this.roadName = '';
        return true;
      }
      this.found = false;
      this.roadId = -1;
      this.roadClass = -1;
      this.roadName = '';
      return false;
    }
    if (this.query(x, z, this.maxHalfWidth + margin, y) && this.distance <= this.halfWidths[this.roadClass] + margin) return true;
    this.found = false;
    this.roadId = -1;
    this.roadClass = -1;
    this.roadName = '';
    return false;
  }
}

/** Distance from (px, pz) to the segment (ax, az)–(bx, bz). */
function segmentDistance(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  let t = len2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = px - (ax + dx * t);
  const ez = pz - (az + dz * t);
  return Math.sqrt(ex * ex + ez * ez);
}
