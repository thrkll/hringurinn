/**
 * Car radio. Station 0 is the built-in generative station (AmbientStation, loaded with a dynamic
 * import when first tuned); further stations come from config.audio.radio.stations and play
 * through one <audio> element routed into Web Audio (MediaElementSource), so they share the radio
 * volume and mute. HLS streams use the browser's own HLS support or hls.js (a dynamic import,
 * loaded only when an HLS station is tuned). A station that fails or does not start within
 * config.audio.radio.startTimeout seconds is reported as unavailable; the radio stays usable.
 * R cycles off → station 1 → … → last → off; Shift+R turns the radio off.
 */
import type Hls from 'hls.js';
import { config } from '../config.ts';
import { tr } from '../ui/i18n.ts';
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
  private hls: Hls | null = null;
  private startTimer = 0;
  /** Increases with every tune, so late callbacks of an older station are ignored. */
  private generation = 0;
  /** Generation whose failure has been reported (one message per tune). */
  private reported = -1;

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
      this.notify(tr('Radio off', 'Slökkt á útvarpi'));
      return;
    }
    this.notify(`${tr('Radio', 'Útvarp')}: ${this.name(i)}`);
    if (i === 0) {
      import('./AmbientStation.ts')
        .then((m) => {
          if (this.station === 0 && !this.ambient) this.ambient = new m.AmbientStation(this.ctx, this.out);
        })
        .catch((err) => this.fail(err));
    } else this.playStream(config.audio.radio.stations[i - 1]);
  }

  private stopCurrent(): void {
    this.generation++;
    clearTimeout(this.startTimer);
    this.hls?.destroy();
    this.hls = null;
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
        if (el.getAttribute('src')) this.unavailable();
      });
      this.ctx.createMediaElementSource(el).connect(this.out);
      this.element = el;
    }
    const el = this.element;
    const gen = this.generation;
    // Offline or blocked streams: say so once instead of waiting silently.
    this.startTimer = window.setTimeout(() => {
      if (gen === this.generation && el.paused) this.unavailable();
    }, config.audio.radio.startTimeout * 1000);
    if (s.type === 'hls' && !el.canPlayType('application/vnd.apple.mpegurl')) {
      import('hls.js')
        .then(({ default: HlsClass }) => {
          if (gen !== this.generation) return;
          if (!HlsClass.isSupported()) {
            this.notify(tr(`Radio: ${s.name} cannot play in this browser`, `Útvarp: ekki hægt að spila ${s.name} í þessum vafra`));
            return;
          }
          const hls = new HlsClass({ enableWorker: true, lowLatencyMode: false, backBufferLength: 30 });
          hls.on(HlsClass.Events.ERROR, (_e, data) => {
            if (!data.fatal || gen !== this.generation) return;
            this.unavailable();
            hls.destroy();
            if (this.hls === hls) this.hls = null;
          });
          hls.loadSource(s.url);
          hls.attachMedia(el);
          this.hls = hls;
          el.play().catch((err) => this.fail(err));
        })
        .catch((err) => this.fail(err));
      return;
    }
    el.src = s.url;
    el.play().catch((err) => this.fail(err));
  }

  private fail(err: unknown): void {
    if (err instanceof DOMException && err.name === 'AbortError') return; // tuned away while starting
    console.warn('Radio:', err);
    this.unavailable();
  }

  /** Says once per tune that the station is not playing (offline, blocked, unsupported). */
  private unavailable(): void {
    if (this.station <= 0 || this.reported === this.generation) return;
    this.reported = this.generation;
    this.notify(tr(`Radio: ${this.name(this.station)} is not available right now`, `Útvarp: ${this.name(this.station)} er ekki í boði núna`));
  }
}
