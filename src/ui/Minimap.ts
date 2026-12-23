/**
 * A small north-up map around the car (M toggles it): land cover with hill shading from the
 * loaded terrain, the roads, the landmarks (filled once discovered) and the car. Redrawn a few
 * times a second on a 2D canvas, never in the render loop's hot path; the background is
 * re-sampled only after the car has moved.
 */
import { config } from '../config.ts';
import type { RoadNetwork } from '../terrain/RoadNetwork.ts';
import type { PlaceGuide } from './PlaceGuide.ts';

export class Minimap {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly bg: HTMLCanvasElement;
  private readonly bgCtx: CanvasRenderingContext2D;
  private readonly image: ImageData;
  private readonly heights: Float32Array;
  private readonly materialRgb: Uint8Array;
  private readonly materialAt: (x: number, z: number) => number;
  private readonly heightAt: (x: number, z: number) => number | null;
  private readonly roads: RoadNetwork | null;
  private readonly places: PlaceGuide;
  private readonly roadWidth: number[];
  private timer = 0;
  private bgX = Infinity;
  private bgZ = Infinity;
  private bgAge = 0;
  private visible = true;
  // Scale for the segment callback (pixels per metre, canvas centre).
  private scale = 1;
  private half = 0;
  private readonly drawSegment = (ax: number, az: number, bx: number, bz: number, cls: number): void => {
    const c = this.ctx;
    const s = this.scale;
    const h = this.half;
    c.lineWidth = this.roadWidth[cls] ?? 1;
    c.beginPath();
    c.moveTo(h + ax * s, h + az * s);
    c.lineTo(h + bx * s, h + bz * s);
    c.stroke();
  };

  constructor(
    materials: readonly string[],
    materialAt: (x: number, z: number) => number,
    heightAt: (x: number, z: number) => number | null,
    roads: RoadNetwork | null,
    places: PlaceGuide,
  ) {
    const cfg = config.minimap;
    this.canvas = document.getElementById('minimap') as HTMLCanvasElement;
    const px = Math.round(cfg.sizePx * Math.min(2, window.devicePixelRatio || 1));
    this.canvas.width = this.canvas.height = px;
    this.ctx = this.canvas.getContext('2d')!;
    const n = cfg.samples;
    this.bg = document.createElement('canvas');
    this.bg.width = this.bg.height = n;
    this.bgCtx = this.bg.getContext('2d')!;
    this.image = this.bgCtx.createImageData(n, n);
    this.heights = new Float32Array((n + 2) * (n + 2));
    this.materialRgb = new Uint8Array((materials.length + 1) * 3);
    const colours = config.materialColours as Record<string, number[][]>;
    materials.forEach((m, i) => {
      const c = colours[m]?.[0] ?? cfg.landColour;
      for (let k = 0; k < 3; k++) this.materialRgb[i * 3 + k] = Math.round(Math.pow(c[k], 1 / 1.15) * 255);
    });
    this.materialAt = materialAt;
    this.heightAt = heightAt;
    this.roads = roads;
    this.places = places;
    this.roadWidth = (roads?.halfWidths ?? []).map((w) => Math.max(1.2, Math.min(3.5, w * 0.35)) * (px / cfg.sizePx));
  }

  setVisible(on: boolean): void {
    this.visible = on;
    this.canvas.classList.toggle('hidden', !on);
  }

  get shown(): boolean {
    return this.visible;
  }

  /**
   * Car at scene (x, z) with heading (radians clockwise from north); `gx/gz` the same point in
   * grid metres (for the places).
   */
  update(dt: number, x: number, z: number, heading: number, gx: number, gz: number): void {
    if (!this.visible || (this.timer -= dt) > 0) return;
    const cfg = config.minimap;
    this.timer = cfg.interval;
    this.bgAge += cfg.interval;
    const size = this.canvas.width;
    const radius = cfg.radius;
    if (Math.hypot(x - this.bgX, z - this.bgZ) > cfg.resampleDistance || this.bgAge > cfg.resampleSeconds) this.sampleBackground(x, z);
    const c = this.ctx;
    this.scale = size / (2 * radius);
    this.half = size / 2;
    // Background (sampled around bgX/bgZ, shifted by the car's movement since).
    const s = this.scale;
    c.imageSmoothingEnabled = true;
    c.drawImage(this.bg, this.half - (x - this.bgX + radius) * s, this.half - (z - this.bgZ + radius) * s, size, size);
    // Roads.
    c.strokeStyle = cfg.roadColour;
    c.lineCap = 'round';
    this.roads?.forEachSegment(x, z, radius, this.drawSegment);
    // Landmarks.
    const p = this.places.set;
    if (p) {
      const r = 2.6 * (size / cfg.sizePx);
      c.lineWidth = 1.5 * (size / cfg.sizePx);
      for (let i = 0; i < p.count; i++) {
        if (!p.kinds[p.kind[i]].discover) continue;
        const px = this.half + (p.x[i] - gx) * s;
        const pz = this.half + (p.z[i] - gz) * s;
        if (px < -r || pz < -r || px > size + r || pz > size + r) continue;
        c.beginPath();
        c.arc(px, pz, r, 0, Math.PI * 2);
        if (this.places.isFound(i)) {
          c.fillStyle = cfg.foundColour;
          c.fill();
        } else {
          c.strokeStyle = cfg.placeColour;
          c.stroke();
        }
      }
    }
    // The car: an arrow at the centre.
    const a = 6 * (size / cfg.sizePx);
    c.save();
    c.translate(this.half, this.half);
    c.rotate(heading);
    c.beginPath();
    c.moveTo(0, -a * 1.4);
    c.lineTo(a, a);
    c.lineTo(0, a * 0.45);
    c.lineTo(-a, a);
    c.closePath();
    c.fillStyle = cfg.carColour;
    c.strokeStyle = 'rgba(0,0,0,0.6)';
    c.lineWidth = 1;
    c.fill();
    c.stroke();
    c.restore();
  }

  /** Land cover and hill shading on a samples × samples grid around scene (x, z). */
  private sampleBackground(x: number, z: number): void {
    const cfg = config.minimap;
    const n = cfg.samples;
    const step = (2 * cfg.radius) / n;
    const h = this.heights;
    const w = n + 2;
    for (let j = 0; j < w; j++) {
      for (let i = 0; i < w; i++) {
        h[j * w + i] = this.heightAt(x - cfg.radius + (i - 0.5) * step, z - cfg.radius + (j - 0.5) * step) ?? NaN;
      }
    }
    const d = this.image.data;
    const rgb = this.materialRgb;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const sx = x - cfg.radius + (i + 0.5) * step;
        const sz = z - cfg.radius + (j + 0.5) * step;
        const m = this.materialAt(sx, sz);
        const o = (j * n + i) * 4;
        // Light from the north-west: slope towards it brightens.
        const k = (j + 1) * w + i + 1;
        const dx = h[k + 1] - h[k - 1];
        const dz = h[k + w] - h[k - w];
        const shade = Number.isNaN(dx + dz) ? 1 : Math.max(0.55, Math.min(1.35, 1 + (-dx - dz) * cfg.shading / step));
        if (m < 0) {
          d[o] = d[o + 1] = d[o + 2] = 70 * shade;
        } else {
          d[o] = rgb[m * 3] * shade;
          d[o + 1] = rgb[m * 3 + 1] * shade;
          d[o + 2] = rgb[m * 3 + 2] * shade;
        }
        d[o + 3] = 255;
      }
    }
    this.bgCtx.putImageData(this.image, 0, 0);
    this.bgX = x;
    this.bgZ = z;
    this.bgAge = 0;
  }

  /** Floating origin: the sampled background is in scene coordinates. */
  shift(dx: number, dz: number): void {
    this.bgX -= dx;
    this.bgZ -= dz;
  }
}
