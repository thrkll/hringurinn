/**
 * Performance monitoring: frame timing, main-thread CPU time, GPU time and Three.js render counts.
 */
import type * as THREE from 'three';

/** Name of the GPU, if the browser exposes it. */
export function gpuName(renderer: THREE.WebGLRenderer): string {
  const gl = renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
}

/**
 * GPU time per frame via EXT_disjoint_timer_query_webgl2, where the browser supports it.
 * Wrap renderer.render() in begin()/end(). Only one query is in flight at a time and results
 * are read a few frames later, so measuring never stalls the pipeline.
 */
export class GpuTimer {
  private readonly gl: WebGL2RenderingContext | null = null;
  private readonly ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null = null;
  private readonly query: WebGLQuery | null = null;
  private measuring = false;
  private pending = false;
  private sum = 0;
  private samples = 0;
  /** Average GPU milliseconds per measured frame, or null if unsupported / not yet known. */
  ms: number | null = null;

  constructor(renderer: THREE.WebGLRenderer) {
    const gl = renderer.getContext();
    if (!(gl instanceof WebGL2RenderingContext)) return;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if (!this.ext) return;
    this.gl = gl;
    this.query = gl.createQuery();
  }

  get supported(): boolean {
    return this.query !== null;
  }

  begin(): void {
    if (!this.gl || !this.ext || !this.query) return;
    this.poll(this.gl, this.query);
    if (this.pending) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, this.query);
    this.measuring = true;
  }

  end(): void {
    if (!this.measuring) return;
    this.gl!.endQuery(this.ext!.TIME_ELAPSED_EXT);
    this.measuring = false;
    this.pending = true;
  }

  private poll(gl: WebGL2RenderingContext, query: WebGLQuery): void {
    if (!this.pending || !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) return;
    this.pending = false;
    if (gl.getParameter(this.ext!.GPU_DISJOINT_EXT)) return; // timing invalidated
    this.sum += (gl.getQueryParameter(query, gl.QUERY_RESULT) as number) / 1e6;
    if (++this.samples >= 10) {
      this.ms = this.sum / this.samples;
      this.sum = 0;
      this.samples = 0;
    }
  }
}

/**
 * Frame timing statistics over a sliding window. Allocation-free per frame.
 * Rendering counts come from Three.js (renderer.info), read right after rendering.
 */
export class PerfMonitor {
  private readonly times = new Float32Array(120);
  private readonly cpuTimes = new Float32Array(120);
  private count = 0;
  private cursor = 0;
  private cpuStart = 0;
  /** Draw calls and triangles of the most recent frame. */
  drawCalls = 0;
  triangles = 0;

  /** Records one frame's duration (seconds). */
  frame(dt: number): void {
    this.times[this.cursor] = dt;
    this.cursor = (this.cursor + 1) % this.times.length;
    this.count = Math.min(this.count + 1, this.times.length);
  }

  /** Marks the start of the frame's main-thread work. */
  beginCpu(): void {
    this.cpuStart = performance.now();
  }

  /** Marks the end of the frame's main-thread work (JS time; GPU time is not included). */
  endCpu(): void {
    this.cpuTimes[(this.cursor + this.times.length - 1) % this.times.length] = performance.now() - this.cpuStart;
  }

  get cpuAverageMs(): number {
    let s = 0;
    for (let i = 0; i < this.count; i++) s += this.cpuTimes[i];
    return this.count ? s / this.count : 0;
  }

  get cpuWorstMs(): number {
    let m = 0;
    for (let i = 0; i < this.count; i++) m = Math.max(m, this.cpuTimes[i]);
    return m;
  }

  afterRender(renderer: THREE.WebGLRenderer): void {
    this.drawCalls = renderer.info.render.calls;
    this.triangles = renderer.info.render.triangles;
  }

  get averageMs(): number {
    let s = 0;
    for (let i = 0; i < this.count; i++) s += this.times[i];
    return this.count ? (s / this.count) * 1000 : 0;
  }

  get worstMs(): number {
    let m = 0;
    for (let i = 0; i < this.count; i++) m = Math.max(m, this.times[i]);
    return m * 1000;
  }

  get fps(): number {
    const ms = this.averageMs;
    return ms > 0 ? 1000 / ms : 0;
  }
}
