/**
 * Car radio. Station 0 is the built-in generative station (AmbientStation, loaded with a dynamic
 * import when first tuned); further stations come from config.audio.radio.stations and play
 * through one <audio> element routed into Web Audio (MediaElementSource), so they share the radio
 * volume and mute. R cycles off → station 1 → … → last → off; Shift+R turns the radio off.
 */
import { config } from '../config.ts';
import type { AmbientStation } from './AmbientStation.ts';

export type RadioStation = (typeof config.audio.radio.stations)[number];

export class Radio {
  /** Index of the station playing (0 = built-in), or -1 when off. */
  station = -1;
  private readonly ctx: AudioContext;
  private readonly out: AudioNode;
  private readonly notify: (text: string) => void;
  private ambient: AmbientStation | null = null;
  private element: HTMLAudioElement | null = null;

  constructor(ctx: AudioContext, out: AudioNode, notify: (text: string) => void) {
    this.ctx = ctx;
    this.out = out;
    this.notify = notify;
  }

  get stationCount(): number {
    return 1 + config.audio.radio.stations.length;
  }

  name(i: number): string {
    return i === 0 ? config.audio.radio.ambientName : config.audio.radio.stations[i - 1].name;
  }

  /** Off → first station; otherwise the next station, and off after the last. */
  next(): void {
    this.tune(this.station + 1 < this.stationCount ? this.station + 1 : -1);
  }

  off(): void {
    if (this.station >= 0) this.tune(-1);
  }

  private tune(i: number): void {
    this.stopCurrent();
    this.station = i;
    if (i < 0) {
      this.notify('Radio off');
      return;
    }
    this.notify(`Radio: ${this.name(i)}`);
    if (i === 0) {
      import('./AmbientStation.ts')
        .then((m) => {
          if (this.station === 0 && !this.ambient) this.ambient = new m.AmbientStation(this.ctx, this.out);
        })
        .catch((err) => this.fail(err));
    } else this.playStream(config.audio.radio.stations[i - 1]);
  }

  private stopCurrent(): void {
    this.ambient?.stop();
    this.ambient = null;
    const el = this.element;
    if (el && el.getAttribute('src')) {
      el.pause();
      el.removeAttribute('src');
      el.load(); // closes the connection
    }
  }

  private playStream(s: RadioStation): void {
    if (!this.element) {
      const el = new Audio();
      el.crossOrigin = 'anonymous'; // without CORS the stream would be silent in Web Audio
      el.preload = 'none';
      el.addEventListener('error', () => {
        if (el.getAttribute('src')) this.notify(`Radio: ${this.name(this.station)} is not available`);
      });
      this.ctx.createMediaElementSource(el).connect(this.out);
      this.element = el;
    }
    const el = this.element;
    if (s.type === 'hls' && !el.canPlayType('application/vnd.apple.mpegurl')) {
      this.notify(`Radio: ${s.name} (HLS) is not supported in this browser yet`);
      return;
    }
    el.src = s.url;
    el.play().catch((err) => this.fail(err));
  }

  private fail(err: unknown): void {
    if (err instanceof DOMException && err.name === 'AbortError') return; // tuned away while starting
    console.warn('Radio:', err);
    if (this.station >= 0) this.notify(`Radio: ${this.name(this.station)} could not play`);
  }
}
