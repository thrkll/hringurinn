/// <reference lib="webworker" />
/**
 * Tile worker: fetches, decompresses and decodes tiles and builds mesh arrays off the main
 * thread. Results are returned as transferable typed arrays (no copying).
 */
import { buildTileMesh, buildWaterMesh, decodeTile, type DecodeParams, type MeshParams, type TileMeshArrays, type WaterMeshArrays, type WaterMeshParams } from './heightGrid.ts';
import { buildRoadMesh, dropInside, findJunctions, parseRoadFile, type RoadFile, type RoadMeshArrays, type RoadMeshOut, type RoadMeshParams } from './roads.ts';
import { BridgeIndex, emitBridges, type BridgeParams } from './bridges.ts';
import { finishArrays, furnitureInto, parseRailFile, placeRails, RAIL_DECK_MARGIN, RoadIndex, type FurnitureArrays, type PlaceRailOptions, type FurnitureParams, type RailFile } from './furniture.ts';
import { Builder } from './meshBuilder.ts';
import { buildJunctions, emitJunctions, junctionsDrawn, type Junction, type JunctionOptions } from './junctions.ts';
import { emitWalls, type WallParams } from './walls.ts';
import { markRoads, parseMarkingFile, type RawMarkingFile } from './markings.ts';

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
   *  surveyed markings of this file, if any. */
  roads?: { url: string; markingsUrl?: string | null; params: RoadMeshParams } | null;
  /** Also build edge posts and guard rails (with roads only); rails from this file, if any. */
  furniture?: FurnitureRequest | null;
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

/** Road files whose roads have their surveyed marking profiles (markings.ts), by marking file. */
const marked = new WeakMap<RoadFile, Promise<void>>();

function withMarkings(file: RoadFile, url: string, drivenHalf: number[]): Promise<void> {
  let done = marked.get(file);
  if (!done) {
    done = readTile(url).then((r) => markRoads(file.roads, parseMarkingFile(JSON.parse(new TextDecoder().decode(r.data)) as RawMarkingFile), drivenHalf));
    done.catch(() => marked.delete(file)); // retried with the next tile
    marked.set(file, done);
  }
  return done;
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
      const index = roadIndex(roads, drivenHalf);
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
    }
    const mesh = req.mesh ? buildTileMesh(heights, materials, req.mesh, water) : null;
    const waterMesh = mesh && water && req.waterMesh ? buildWaterMesh(heights, water, req.waterMesh) : null;
    let roads: RoadMeshArrays | null = null;
    let furniture: FurnitureArrays | null = null;
    if (mesh && req.roads) {
      const file = await roadFile(req.roads.url, req.roads.params.drivenHalf);
      const rp = req.roads.params;
      if (req.roads.markingsUrl) {
        try {
          await withMarkings(file, req.roads.markingsUrl, rp.drivenHalf);
        } catch {
          // no surveyed markings: the shader's own
        }
      }
      const ri = roadIndex(file, rp.drivenHalf);
      let shapes: { drawn: Uint8Array; emit: (out: RoadMeshOut) => void } | undefined;
      if (rp.junctions) {
        const js = junctions(file, rp.drivenHalf, rp.junctions);
        const drawn = junctionsDrawn(js, rp.halfWidths);
        shapes = { drawn, emit: (out) => emitJunctions(js, drawn, heights, rp, out) };
      }
      roads = buildRoadMesh(file.roads, heights, rp, (x, z, road, centre, level) => ri.clearOf(x, z, road, rp.halfWidths, centre ? road.cls : Infinity, centre, level), shapes);
      const f = req.furniture;
      if (f) {
        const out = new Builder();
        const index = roadIndex(file, f.params.drivenHalf);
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
          furnitureInto(out, file.roads, index, rails, heights, materials, f.params, deckIndex(file));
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
    if (roads) transfer.push(roads.positions.buffer, roads.normals.buffer, roads.road.buffer, roads.join.buffer, roads.mark.buffer, roads.mark2.buffer, roads.indices.buffer);
    if (furniture) transfer.push(furniture.positions.buffer, furniture.normals.buffer, furniture.colours.buffer, furniture.glow.buffer, furniture.indices.buffer);
    const msg: TileWorkerResponse = { id: req.id, heights, materials, water, mesh, waterMesh, roads, furniture, bytes };
    scope.postMessage(msg, transfer);
  } catch (err) {
    const msg: TileWorkerResponse = { id: req.id, error: err instanceof Error ? err.message : String(err) };
    scope.postMessage(msg);
  }
};
