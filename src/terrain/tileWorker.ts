/// <reference lib="webworker" />
/**
 * Tile worker: fetches, decompresses and decodes tiles and builds mesh arrays off the main
 * thread. Results are returned as transferable typed arrays (no copying).
 */
import { buildTileMesh, buildWaterMesh, decodeTile, sampleGrid, terrainPatch, type DecodeParams, type MeshParams, type TileMeshArrays, type WaterMeshArrays, type WaterMeshParams } from './heightGrid.ts';
import { buildRoadMesh, dropInside, findJunctions, parseRoadFile, type RoadFile, type RoadMeshArrays, type RoadMeshOut, type RoadMeshParams } from './roads.ts';
import { BridgeIndex, emitBridges, type BridgeParams } from './bridges.ts';
import { finishArrays, furnitureInto, parseRailFile, placeRails, RAIL_DECK_MARGIN, RoadIndex, type FurnitureArrays, type PlaceRailOptions, type FurnitureParams, type RailFile } from './furniture.ts';
import { Builder } from './meshBuilder.ts';
import { buildJunctions, emitJunctions, junctionsDrawn, type Junction, type JunctionOptions } from './junctions.ts';
import { emitWalls, type WallParams } from './walls.ts';
import { emitMarkingAreas, markRoads, parseMarkingFile, type MarkingArea, type MarkingFile, type RawMarkingFile } from './markings.ts';
import { carveTerrain, emitSurfaces, parseSurfaceTile, STYLE_VALUES, SURFACE_OUTER, SurfaceIndex, surfaceGround, surfaceKey, type RawSurfaceTile, type SkirtOut, type SurfaceFile, type SurfaceTile } from './surfaces.ts';

export interface TileWorkerRequest {
  id: number;
  /** Fetch and decode this URL, or ... */
  url?: string;
  /** ... use these already decoded layers (copies; they are transferred back). */
  heights?: Float32Array;
  materials?: Uint8Array | null;
  water?: Float32Array | null;
  /** Samples per tile edge, including the apron. */
  samples: number;
  decode: DecodeParams;
  /** Build mesh arrays as well (null = data only), and the water surface's where there is water. */
  mesh: MeshParams | null;
  waterMesh?: WaterMeshParams | null;
  /** Also build the road ribbons on this tile from this road file (with a mesh only), with the
   *  surveyed markings of this file, if any, and their painted shapes when `paint` is set. */
  roads?: { url: string; markingsUrl?: string | null; paint?: boolean; surfaces?: SurfaceRequest | null; params: RoadMeshParams } | null;
  /** Also build edge posts and guard rails (with roads only); rails from this file, if any. */
  furniture?: FurnitureRequest | null;
  /** A base tile's surface file: its terrain samples are lowered under the drawn surfaces
   *  (surfaces.ts carveTerrain), for data and mesh alike. */
  carve?: { url: string; tx: number; tz: number; tileCells: number; apron: number } | null;
}

export interface TileWorkerResponse {
  id: number;
  heights?: Float32Array;
  materials?: Uint8Array | null;
  water?: Float32Array | null;
  mesh?: TileMeshArrays | null;
  waterMesh?: WaterMeshArrays | null;
  roads?: RoadMeshArrays | null;
  furniture?: FurnitureArrays | null;
  /** The drivable road surfaces and the slopes at their edges (tile metres) for a triangle-mesh
   *  collider; on mesh jobs of
   *  tiles with surface files (`carve`) always, empty where none has its own heights. */
  surfaceCollider?: { positions: Float32Array; indices: Uint32Array } | null;
  /** Bytes downloaded (0 when the data was supplied). */
  bytes?: number;
  error?: string;
}

const scope = self as unknown as DedicatedWorkerGlobalScope;

/** Tiles are gzip files served as plain binary; a server that already decoded them is fine too. */
async function readTile(url: string): Promise<{ data: Uint8Array; bytes: number }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) return { data: buf, bytes: buf.length };
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return { data: new Uint8Array(await new Response(stream).arrayBuffer()), bytes: buf.length };
}

/** Parsed road files, shared by every tile of their root tile; the most recently used few are kept. */
const roadFiles = new Map<string, Promise<RoadFile>>();
const ROAD_FILES_KEPT = 9;

function roadFile(url: string, drivenHalf: number[]): Promise<RoadFile> {
  let file = roadFiles.get(url);
  if (file) {
    roadFiles.delete(url); // most recently used last
    roadFiles.set(url, file);
  } else {
    if (roadFiles.size >= ROAD_FILES_KEPT) roadFiles.delete(roadFiles.keys().next().value!);
    file = readTile(url).then((r) => {
      const f = parseRoadFile(JSON.parse(new TextDecoder().decode(r.data)));
      dropInside(f, drivenHalf);
      const meets: number[] = [];
      findJunctions(f.roads, drivenHalf, 32, meets);
      meetsOf.set(f, meets);
      return f;
    });
    file.catch(() => roadFiles.delete(url)); // retried with the next tile
    roadFiles.set(url, file);
  }
  return file;
}

/** Meeting points of each road file's roads (findJunctions), and its junction shapes once built. */
const meetsOf = new WeakMap<RoadFile, number[]>();
const junctionsOf = new WeakMap<RoadFile, Junction[]>();

function junctions(file: RoadFile, drivenHalf: number[], options: JunctionOptions): Junction[] {
  let js = junctionsOf.get(file);
  if (!js) junctionsOf.set(file, (js = buildJunctions(file.roads, meetsOf.get(file) ?? [], drivenHalf, options)));
  return js;
}

/** Road surfaces as polygons (surfaces.ts) instead of the ribbons of the classes they cover. */
export interface SurfaceRequest {
  /** The base tiles under the tile that have surfaces: [tx, tz, url] each. */
  tiles: [number, number, string][];
  /** Base tile size (metres): the polygons are stored per base tile. */
  baseSize: number;
  /** Per class: drawn as surfaces (ribbons only on bridge decks). */
  classes: boolean[];
  /** Per class, STYLE_VALUES each (surfaces.ts SurfaceStyle): shoulder width, sidewalk, fraying, chip seal. */
  style: number[];
}

/** Parsed surface tiles, by URL; the most recently used ones are kept. */
const surfaceTiles = new Map<string, Promise<SurfaceTile>>();
const SURFACE_TILES_KEPT = 24; // a dense tile with its triangles and grid holds 10–20 MB

function surfaceTile(tx: number, tz: number, url: string): Promise<SurfaceTile> {
  let tile = surfaceTiles.get(url);
  if (tile) {
    surfaceTiles.delete(url);
    surfaceTiles.set(url, tile);
  } else {
    if (surfaceTiles.size >= SURFACE_TILES_KEPT) surfaceTiles.delete(surfaceTiles.keys().next().value!);
    tile = readTile(url).then((r) => parseSurfaceTile(tx, tz, JSON.parse(new TextDecoder().decode(r.data)) as RawSurfaceTile));
    tile.catch(() => surfaceTiles.delete(url));
    surfaceTiles.set(url, tile);
  }
  return tile;
}

/** The surface tiles of a request, together (null if any fails: the ribbons). */
async function surfaceFile(req: SurfaceRequest): Promise<SurfaceFile | null> {
  try {
    const tiles = await Promise.all(req.tiles.map(([tx, tz, url]) => surfaceTile(tx, tz, url)));
    return { tiles: new Map(tiles.map((t) => [surfaceKey(t.tx, t.tz), t])) };
  } catch {
    return null;
  }
}

/** Signed distance to the drawn surface's edge (furniture placement against the real edges). */
function surfaceEdge(file: SurfaceFile, baseSize: number): (x: number, z: number) => number {
  const idx = new SurfaceIndex(file, baseSize);
  return (x, z) => (idx.at(x, z) ? idx.d : NaN);
}

/** Surface styles are looked up once per square this size (metres) ... */
const STYLE_CELL = 2.5;
/** ... from the roads within this distance (metres; beyond the widest surveyed edge). */
const STYLE_REACH = 25;

/** Painted shapes lie this much above the ribbons (metres). */
const PAINT_LIFT = 0.01;

/** Road furniture and bridges for a tile (TerrainManager.furnitureRequest). */
export interface FurnitureRequest {
  /** Edge posts and guard rails (the base level only). */
  posts: boolean;
  railsUrl: string | null;
  params: FurnitureParams;
  /** Guard rail placement (furniture.ts placeRails). */
  rails: Omit<PlaceRailOptions, 'skip'>;
  /** Bridge drawing, or null (the region has none). Tile fields come from `params`. */
  bridges: Omit<BridgeParams, 'tileCells' | 'apron' | 'cellSize' | 'offsetX' | 'offsetZ'> | null;
  /** Retaining walls (walls.ts), drawn with the bridges, or null. Tile fields come from `params`. */
  walls: Omit<WallParams, 'tileCells' | 'apron' | 'cellSize' | 'offsetX' | 'offsetZ'> | null;
}

/** Deck index per road file. */
const deckIndexes = new WeakMap<RoadFile, BridgeIndex>();

function deckIndex(file: RoadFile): BridgeIndex {
  let index = deckIndexes.get(file);
  if (!index) deckIndexes.set(file, (index = new BridgeIndex(file.bridges)));
  return index;
}

/** Segment index per road file, for the furniture. */
const roadIndexes = new WeakMap<RoadFile, RoadIndex>();

function roadIndex(file: RoadFile, drivenHalf: number[]): RoadIndex {
  let index = roadIndexes.get(file);
  if (!index) roadIndexes.set(file, (index = new RoadIndex(file.roads, drivenHalf)));
  return index;
}

/** The surveyed markings of each road file, once its roads have their marking profiles (markings.ts). */
const marked = new WeakMap<RoadFile, Promise<MarkingFile>>();

function withMarkings(file: RoadFile, url: string, drivenHalf: number[]): Promise<MarkingFile> {
  let done = marked.get(file);
  if (!done) {
    done = readTile(url).then((r) => {
      const m = parseMarkingFile(JSON.parse(new TextDecoder().decode(r.data)) as RawMarkingFile);
      markRoads(file.roads, m, drivenHalf);
      return m;
    });
    done.catch(() => marked.delete(file)); // retried with the next tile
    marked.set(file, done);
  }
  return done;
}

/** Painted shapes left out: on a bridge deck (drawn with the deck's own markings), or reaching
 *  more than PAINT_REACH metres beyond the driven edge of every road (a carriageway wider than
 *  ours, or a road we do not have): paint on the verge looks worse than none. */
const PAINT_REACH = 1;

function offRoad(a: MarkingArea, decks: BridgeIndex, ri: RoadIndex): boolean {
  if (Number.isFinite(decks.heightAt(0.5 * (a.minX + a.maxX), 0.5 * (a.minZ + a.maxZ), 1))) return true;
  for (let i = 0; i < a.xz.length; i += 2) {
    if (!ri.closest(a.xz[i], a.xz[i + 1], 25) || ri.clear > PAINT_REACH) return true;
  }
  return false;
}

/** Painted shapes reaching this far beyond a surface polygon's edge are left out (metres). */
const PAINT_SURFACE_REACH = 0.3;

/** offRoad against the drawn surface polygons, where they cover a vertex (the ribbons elsewhere). */
function offSurface(a: MarkingArea, decks: BridgeIndex, ri: RoadIndex, idx: SurfaceIndex): boolean {
  if (Number.isFinite(decks.heightAt(0.5 * (a.minX + a.maxX), 0.5 * (a.minZ + a.maxZ), 1))) return true;
  for (let i = 0; i < a.xz.length; i += 2) {
    const x = a.xz[i], z = a.xz[i + 1];
    if (idx.covers(x, z)) {
      if (!idx.at(x, z) || (idx.surface === SURFACE_OUTER && idx.d > PAINT_SURFACE_REACH)) return true;
    } else if (!ri.closest(x, z, 25) || ri.clear > PAINT_REACH) return true;
  }
  return false;
}

/** Guard rails per root, placed beside that root's roads; kept as long as the road file. */
const railFiles = new Map<string, Promise<RailFile>>();

function railFile(url: string, roads: RoadFile, drivenHalf: number[], options: Omit<PlaceRailOptions, 'skip'>): Promise<RailFile> {
  let file = railFiles.get(url);
  if (!file) {
    if (railFiles.size >= ROAD_FILES_KEPT) railFiles.delete(railFiles.keys().next().value!);
    file = readTile(url).then((r) => {
      const f = parseRailFile(JSON.parse(new TextDecoder().decode(r.data)));
      const decks = deckIndex(roads);
      // Its own index: the shared one's surface edge is set per tile (placement must not depend
      // on which tile came first, and matches RailColliders, which uses class widths too).
      const index = new RoadIndex(roads.roads, drivenHalf);
      f.rails = placeRails(f.rails, index.closestRoad(), {
        ...options,
        onOther: index.onOtherRoad(),
        skip: (x, z) => Number.isFinite(decks.heightAt(x, z, RAIL_DECK_MARGIN)),
      });
      return f;
    });
    file.catch(() => railFiles.delete(url));
    railFiles.set(url, file);
  }
  return file;
}

scope.onmessage = async (event: MessageEvent<TileWorkerRequest>) => {
  const req = event.data;
  try {
    let heights = req.heights;
    let materials = req.materials ?? null;
    let water = req.water ?? null;
    let bytes = 0;
    if (!heights) {
      const tile = await readTile(req.url!);
      bytes = tile.bytes;
      ({ heights, materials, water } = decodeTile(tile.data, req.samples, req.decode));
      // Surfaces with their own heights lower the terrain under them (surfaces.ts carveTerrain),
      // for the mesh, the physics and the height sampler alike: once, as decoded (heights handed
      // back to be meshed again already are).
      const cv = req.carve;
      if (cv) {
        try {
          const own = await surfaceTile(cv.tx, cv.tz, cv.url);
          if (own.heights) carveTerrain(heights, cv.tileCells, cv.apron, own.heights);
        } catch {
          // no surface file: the terrain as it is
        }
      }
    }
    const sr = req.roads?.surfaces ?? null;
    const surfaces = sr ? await surfaceFile(sr) : null;
    const mesh = req.mesh ? buildTileMesh(heights, materials, req.mesh, water) : null;
    const waterMesh = mesh && water && req.waterMesh ? buildWaterMesh(heights, water, req.waterMesh) : null;
    let roads: RoadMeshArrays | null = null;
    let furniture: FurnitureArrays | null = null;
    let surfaceCollider: { positions: Float32Array; indices: Uint32Array } | null = null;
    if (mesh && req.roads) {
      const file = await roadFile(req.roads.url, req.roads.params.drivenHalf);
      const rp = req.roads.params;
      let markings: MarkingFile | null = null;
      if (req.roads.markingsUrl) {
        try {
          markings = await withMarkings(file, req.roads.markingsUrl, rp.drivenHalf);
        } catch {
          // no surveyed markings: the shader's own
        }
      }
      const ri = roadIndex(file, rp.drivenHalf);
      let shapes: { drawn: Uint8Array; emit: (out: RoadMeshOut) => void; separate?: boolean } | undefined;
      let skirts: SkirtOut | undefined;
      let polyEnd: number[] | undefined;
      const paint = req.roads.paint && markings && markings.areas.length > 0 ? markings : null;
      if (surfaces && sr) {
        // Surfaces replace the junction shapes and the ribbons of their classes (but on decks).
        const surf = surfaces;
        rp.junctions = null;
        rp.surfaced = sr.classes;
        // Their own heights on base-level tiles only, whose terrain is lowered under them
        // (req.carve); coarser tiles draw them on their terrain.
        rp.ground = null;
        if (req.carve && [...surf.tiles.values()].some((t) => t.heights)) {
          const inv = 1 / rp.cellSize;
          const h = heights;
          rp.ground = surfaceGround(surf, sr.baseSize, rp.offsetX, rp.offsetZ, (x, z) => sampleGrid(h, rp.tileCells, rp.apron, x * inv, z * inv));
        }
        const decks = deckIndex(file);
        const lift = rp.lifts[0] ?? 0.03;
        const roads = file.roads;
        // The style of the road a point lies on: of the widest one where several roads' driven
        // widths cover it (at a junction the main road's surface runs through). Looked up once
        // per STYLE_CELL square (each vertex of the surfaces asks).
        const styleClass = new Map<number, number>();
        const style = (x: number, z: number, out: number[]) => {
          out.length = STYLE_VALUES;
          const key = Math.round(x / STYLE_CELL) * 1048576 + Math.round(z / STYLE_CELL);
          let cls = styleClass.get(key);
          if (cls === undefined) {
            cls = -1;
            if (ri.closest(x, z, STYLE_REACH)) {
              cls = roads[ri.road].cls;
              if (ri.clear < 0 && ri.closest(x, z, STYLE_REACH, ri.road) && ri.clear < 0 && (rp.drivenHalf[roads[ri.road].cls] ?? 0) > (rp.drivenHalf[cls] ?? 0)) {
                cls = roads[ri.road].cls;
              }
            }
            styleClass.set(key, cls);
          }
          if (cls < 0) {
            out.fill(0);
            return;
          }
          for (let k = 0; k < STYLE_VALUES; k++) out[k] = sr.style[cls * STYLE_VALUES + k] ?? 0;
        };
        const sidx = new SurfaceIndex(surf, sr.baseSize);
        skirts = { pos: [], nrm: [], idx: [] };
        polyEnd = [];
        shapes = {
          drawn: new Uint8Array(0),
          separate: true,
          emit: (out) => {
            emitSurfaces(surf, sr.baseSize, heights, rp, out, lift, style, lift + PAINT_LIFT, skirts, polyEnd);
            if (paint) emitMarkingAreas(paint, heights, rp, out, lift + PAINT_LIFT, (a) => offSurface(a, decks, ri, sidx));
            // City-surveyed shapes, from the base tile holding their centre where it is at hand.
            const b = sr.baseSize;
            for (const [key, tile] of surf.tiles) {
              if (!tile.paint.length) continue;
              emitMarkingAreas({ areas: tile.paint }, heights, rp, out, lift + PAINT_LIFT, (a) => {
                const owner = surfaceKey(Math.floor((a.minX + a.maxX) / (2 * b)), Math.floor((a.minZ + a.maxZ) / (2 * b)));
                return (owner !== key && surf.tiles.has(owner)) || offSurface(a, decks, ri, sidx);
              });
            }
          },
        };
      } else if (rp.junctions || paint) {
        const js = rp.junctions ? junctions(file, rp.drivenHalf, rp.junctions) : [];
        const drawn = junctionsDrawn(js, rp.halfWidths);
        const decks = deckIndex(file);
        shapes = {
          drawn,
          emit: (out) => {
            emitJunctions(js, drawn, heights, rp, out);
            // Painted shapes last: drawn over ribbons and junctions (the material is blended).
            if (paint) emitMarkingAreas(paint, heights, rp, out, (rp.lifts[0] ?? 0.03) + PAINT_LIFT, (a) => offRoad(a, decks, ri));
          },
        };
      }
      roads = buildRoadMesh(file.roads, heights, rp, (x, z, road, centre, level) => ri.clearOf(x, z, road, rp.halfWidths, centre ? road.cls : Infinity, centre, level), shapes);
      if (skirts) mesh.patch = terrainPatch(mesh, rp.tileCells, rp.cellSize, skirts.pos, skirts.nrm, skirts.idx);
      const rsh = roads?.shapes;
      if (rsh && polyEnd && polyEnd[0] > 0) {
        // The surfaces and the slopes down from their exposed edges (drawn with the terrain).
        const nv = rsh.positions.length / 3, ns = skirts ? skirts.idx.length : 0;
        const positions = new Float32Array(rsh.positions.length + (skirts ? skirts.pos.length : 0));
        positions.set(rsh.positions);
        if (skirts) positions.set(skirts.pos, rsh.positions.length);
        const indices = new Uint32Array(polyEnd[0] + ns);
        indices.set(rsh.indices.subarray(0, polyEnd[0]));
        for (let k = 0; k < ns; k++) indices[polyEnd[0] + k] = skirts!.idx[k] + nv;
        surfaceCollider = { positions, indices };
      }
      const f = req.furniture;
      if (f) {
        const out = new Builder();
        const index = roadIndex(file, f.params.drivenHalf);
        index.edge = surfaces && sr ? surfaceEdge(surfaces, sr.baseSize) : null;
        // Bridges and walls first: far away only they are drawn (TerrainManager sets the draw range).
        if (f.bridges && file.bridges.length > 0) {
          const p = f.params;
          emitBridges(out, file.bridges, heights, { ...f.bridges, tileCells: p.tileCells, apron: p.apron, cellSize: p.cellSize, offsetX: p.offsetX, offsetZ: p.offsetZ }, {
            onRoad: (x, z, road) => index.closest(x, z, 30, file.roads.indexOf(road)) && index.clear < 1.5,
          });
        }
        if (f.walls && file.walls.length > 0) {
          const p = f.params;
          emitWalls(out, file.walls, heights, { ...f.walls, tileCells: p.tileCells, apron: p.apron, cellSize: p.cellSize, offsetX: p.offsetX, offsetZ: p.offsetZ });
        }
        const bridgeIndices = out.idx.length;
        if (f.posts) {
          const rails = f.railsUrl ? (await railFile(f.railsUrl, file, f.params.drivenHalf, f.rails)).rails : null;
          furnitureInto(out, file.roads, index, rails, heights, materials, rp.ground ? { ...f.params, ground: rp.ground } : f.params, deckIndex(file));
        }
        furniture = finishArrays(out);
        if (furniture) furniture.bridgeIndices = bridgeIndices;
      }
    }
    const transfer: Transferable[] = [heights.buffer];
    if (materials) transfer.push(materials.buffer);
    if (water) transfer.push(water.buffer);
    if (waterMesh) transfer.push(waterMesh.positions.buffer, waterMesh.flow.buffer, waterMesh.indices.buffer);
    if (waterMesh?.mist) transfer.push(waterMesh.mist.buffer);
    if (mesh) transfer.push(mesh.positions.buffer, mesh.normals.buffer, mesh.colours.buffer, mesh.detail.buffer);
    const mp = mesh?.patch;
    if (mp) transfer.push(mp.positions.buffer, mp.normals.buffer, mp.colours.buffer, mp.detail.buffer, mp.indices.buffer);
    if (roads) transfer.push(roads.positions.buffer, roads.normals.buffer, roads.road.buffer, roads.join.buffer, roads.mark.buffer, roads.mark2.buffer, roads.indices.buffer);
    const rs = roads?.shapes;
    if (rs) transfer.push(rs.positions.buffer, rs.normals.buffer, rs.road.buffer, rs.join.buffer, rs.indices.buffer);
    if (furniture) transfer.push(furniture.positions.buffer, furniture.normals.buffer, furniture.colours.buffer, furniture.glow.buffer, furniture.indices.buffer);
    if (mesh && req.carve && !surfaceCollider) surfaceCollider = { positions: new Float32Array(0), indices: new Uint32Array(0) };
    if (surfaceCollider) transfer.push(surfaceCollider.positions.buffer, surfaceCollider.indices.buffer);
    const msg: TileWorkerResponse = { id: req.id, heights, materials, water, mesh, waterMesh, roads, furniture, surfaceCollider, bytes };
    scope.postMessage(msg, transfer);
  } catch (err) {
    const msg: TileWorkerResponse = { id: req.id, error: err instanceof Error ? err.message : String(err) };
    scope.postMessage(msg);
  }
};
