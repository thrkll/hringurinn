/**
 * Ambient bed: wind over open land. Band-passed noise whose brightness and level are swayed by
 * two slow, unrelated LFOs (gusts), a little stronger higher up. All nodes are made once.
 */
import { loopSource } from './VehicleSound.ts';
import type { LoopBuffer } from './buffers.ts';

export class Ambience {
  private readonly ctx: AudioContext;
  private readonly level: GainNode;

  constructor(ctx: AudioContext, out: AudioNode, white: LoopBuffer) {
    this.ctx = ctx;
    this.level = ctx.createGain();
    this.level.gain.value = 0;
    this.level.connect(out);
    // Gusts modulate this gain around 0.6 (±0.35).
    const gust = ctx.createGain();
    gust.gain.value = 0.6;
    gust.connect(this.level);
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 650;
    lowpass.Q.value = 2.5; // a soft whistle at the cutoff
    lowpass.connect(gust);
    const bandpass = ctx.createBiquadFilter();
    bandpass.type = 'bandpass';
    bandpass.frequency.value = 420;
    bandpass.Q.value = 0.35;
    bandpass.connect(lowpass);
    loopSource(ctx, white, 2.1).connect(bandpass);

    const lfo = (hz: number, depth: number, target: AudioParam) => {
      const o = ctx.createOscillator();
      o.frequency.value = hz;
      const d = ctx.createGain();
      d.gain.value = depth;
      o.connect(d).connect(target);
      o.start();
    };
    lfo(0.047, 280, lowpass.frequency);
    lfo(0.113, 120, lowpass.frequency);
    lfo(0.071, 0.25, gust.gain);
    lfo(0.163, 0.1, gust.gain);
  }

  /** Elevation of the listener (metres): the wind is a little stronger on high ground. */
  update(elevation: number): void {
    const high = Math.min(1, Math.max(0, elevation / 900));
    this.level.gain.setTargetAtTime(0.7 + 0.5 * high, this.ctx.currentTime, 1.5);
  }

  silence(): void {
    this.level.gain.setTargetAtTime(0, this.ctx.currentTime, 0.5);
  }
}
