/**
 * Prioritised tile job queue on a small pool of web workers.
 *
 * Jobs are keyed (one job per key at a time). The terrain manager re-submits the jobs it still
 * wants on every level-of-detail update with fresh priorities; queued jobs that were not
 * re-submitted are dropped, so the queue never fills up with tiles the player has driven past.
 */
import type { DecodeParams, MeshParams } from './heightGrid.ts';
import type { TileWorkerRequest, TileWorkerResponse } from './tileWorker.ts';

export interface TileJob {
  key: string;
  /** Lower runs first. */
  priority: number;
  url?: string;
  heights?: Float32Array;
  materials?: Uint8Array | null;
  water?: Float32Array | null;
  mesh: MeshParams | null;
  waterMesh?: TileWorkerRequest['waterMesh'];
  roads?: TileWorkerRequest['roads'];
  furniture?: TileWorkerRequest['furniture'];
  carve?: TileWorkerRequest['carve'];
  onDone: (res: TileWorkerResponse) => void;
  onError: (message: string) => void;
}

export class TileLoader {
  private readonly workers: Worker[] = [];
  private readonly busy: number[] = [];
  private readonly queue = new Map<string, TileJob>();
  private readonly inFlight = new Map<number, { job: TileJob; worker: number }>();
  private readonly inFlightKeys = new Set<string>();
  private readonly decode: DecodeParams;
  private readonly samples: number;
  private readonly maxInFlight: number;
  private nextId = 1;
  bytesDownloaded = 0;

  /** `samples`: samples per tile edge including the apron. */
  constructor(workerCount: number, maxInFlight: number, samples: number, decode: DecodeParams) {
    this.decode = decode;
    this.samples = samples;
    this.maxInFlight = maxInFlight;
    for (let w = 0; w < workerCount; w++) {
      const worker = new Worker(new URL('./tileWorker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e: MessageEvent<TileWorkerResponse>) => this.finish(e.data);
      this.workers.push(worker);
      this.busy.push(0);
    }
  }

  get queued(): number {
    return this.queue.size;
  }

  get running(): number {
    return this.inFlight.size;
  }

  isPending(key: string): boolean {
    return this.queue.has(key) || this.inFlightKeys.has(key);
  }

  /** Adds a job, or updates the priority of the queued job with the same key. */
  submit(job: TileJob): void {
    if (this.inFlightKeys.has(job.key)) return;
    const existing = this.queue.get(job.key);
    if (existing) existing.priority = Math.min(existing.priority, job.priority);
    else this.queue.set(job.key, job);
  }

  /** Drops queued (not running) jobs whose keys are not in `wanted`. */
  retain(wanted: Set<string>): void {
    for (const key of this.queue.keys()) if (!wanted.has(key)) this.queue.delete(key);
  }

  /** Starts queued jobs while there is capacity. Call once per frame. */
  pump(): void {
    while (this.inFlight.size < this.maxInFlight && this.queue.size > 0) {
      let best: TileJob | undefined;
      for (const job of this.queue.values()) if (!best || job.priority < best.priority) best = job;
      if (!best) return;
      this.queue.delete(best.key);
      let w = 0;
      for (let k = 1; k < this.workers.length; k++) if (this.busy[k] < this.busy[w]) w = k;
      const id = this.nextId++;
      this.busy[w]++;
      this.inFlight.set(id, { job: best, worker: w });
      this.inFlightKeys.add(best.key);
      const req: TileWorkerRequest = {
        id,
        url: best.url,
        heights: best.heights,
        materials: best.materials,
        water: best.water,
        samples: this.samples,
        decode: this.decode,
        mesh: best.mesh,
        waterMesh: best.waterMesh,
        roads: best.roads,
        furniture: best.furniture,
        carve: best.carve,
      };
      const transfer: Transferable[] = [];
      if (best.heights) transfer.push(best.heights.buffer);
      if (best.materials) transfer.push(best.materials.buffer);
      if (best.water) transfer.push(best.water.buffer);
      this.workers[w].postMessage(req, transfer);
    }
  }

  private finish(res: TileWorkerResponse): void {
    const entry = this.inFlight.get(res.id);
    if (!entry) return;
    this.inFlight.delete(res.id);
    this.inFlightKeys.delete(entry.job.key);
    this.busy[entry.worker]--;
    if (res.error) entry.job.onError(res.error);
    else {
      this.bytesDownloaded += res.bytes ?? 0;
      entry.job.onDone(res);
    }
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
  }
}
